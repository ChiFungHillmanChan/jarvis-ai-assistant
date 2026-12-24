//! The dates the user's own words name, counted here and not by the model.
//!
//! Measured on 2026-12-24 on the production chat model (Qwen3 32B): given
//! only the current time, it booked 26 of 54 plain requests on the right day
//! ("聽日" and "後日" among the wrong ones). With the user's date words already
//! resolved in the system prompt it booked 54 of 54.
//!
//! Every line is a true calendar fact about the phrase it repeats: one date
//! where the phrase can mean only that date, both where it can mean two, and
//! no line rather than a guess.

use chrono::{Datelike, Month, NaiveDate, TimeDelta, Weekday};
use regex::{Captures, Regex};
use std::cmp::Reverse;
use std::collections::HashSet;
use std::sync::LazyLock;

tokio::task_local! {
    /// Set around a turn the user typed or spoke: how many of their newest
    /// messages they wrote today, and the date today was on this Mac when
    /// the turn began. "Tomorrow" in a message of yesterday's is today, and
    /// a turn still running after midnight counts from the day it was asked
    /// on. Not set, no dates are added: the router also sends prompts the
    /// app wrote (a briefing, a scheduled job, a search summary), and the
    /// date words in those are not the user's.
    pub(crate) static TYPED_TODAY: (usize, NaiveDate);
}

/// The newest messages read, the characters read of each, and the most
/// phrases listed.
const MESSAGES: usize = 3;
const CHARACTERS: usize = 2_000;
const PHRASES: usize = 10;

/// How the messages begin that chat puts in front of the conversation under
/// the user's role (`commands::chat`). The user did not write them.
const PUT_IN_BY_THE_APP: [&str; 2] = ["[CONTEXT]", "[OBSIDIAN NOTES]"];

/// The lines for the date words in the newest messages the user typed, under
/// a header that says how to use them. None when there are none. Only the
/// newest `typed_today` were written today (`TYPED_TODAY`); no other is read.
pub(crate) fn resolved_block(messages: &[(String, String)], typed_today: usize, today: NaiveDate) -> Option<String> {
    let mut block = format!(
        "Dates for the words in the user's messages, counted by JARVIS from today ({}). Use these dates as given instead of working them out again. If a line gives two dates and the conversation does not settle which one is meant, ask the user before creating or changing anything. If a word is quoted from an email or a document written on another day, count from that day instead.",
        today.format("%Y-%m-%d, %A")
    );
    let mut listed = HashSet::new();
    let typed = |(role, text): &&(String, String)| role == "user" && !PUT_IN_BY_THE_APP.iter().any(|start| text.starts_with(start));
    let newest = messages.iter().rev().filter(typed).take(typed_today.min(MESSAGES));
    for (phrase, says) in newest.flat_map(|(_, text)| phrases(text, today)) {
        if listed.len() < PHRASES && listed.insert(phrase.to_ascii_lowercase()) {
            block.push_str(&format!("\n{phrase}{says}"));
        }
    }
    (!listed.is_empty()).then_some(block)
}

/// The phrases of one message in the order they appear: each as the user
/// typed it, and what its line says after it.
fn phrases(text: &str, today: NaiveDate) -> Vec<(String, String)> {
    let typed: Vec<char> = text.chars().take(CHARACTERS).collect();
    // One character for one, so a place in `text` is the same place in `typed`.
    let text: String = typed.iter().copied().map(normalised).collect();
    let hits = hits(&text, today);
    // The weekday of "1月5日（星期二）" is settled by the date beside it.
    let beside = |a: &Hit, b: &Hit| {
        matches!((a.kind, b.kind), (Kind::Weekday, Kind::Date) | (Kind::Date, Kind::Weekday))
            && text[a.end..b.start].chars().all(|c| ",，(（".contains(c) || (c.is_whitespace() && c != '\n'))
    };
    let mut said = Vec::new();
    for (i, hit) in hits.iter().enumerate() {
        let settled = hit.kind == Kind::Weekday && ((i > 0 && beside(&hits[i - 1], hit)) || hits.get(i + 1).is_some_and(|next| beside(hit, next)));
        if let (Some(says), false) = (&hit.says, settled) {
            let start = text[..hit.start].chars().count();
            let length = text[hit.start..hit.end].chars().count();
            let phrase: String = typed[start..start + length].iter().collect();
            said.push((phrase.split_whitespace().collect::<Vec<_>>().join(" "), says.clone()));
        }
    }
    said
}

/// Simplified characters, full-width digits, capitals and the curly
/// apostrophe as the patterns write them, one character for one character.
fn normalised(c: char) -> char {
    match c {
        '后' => '後',
        '这' => '這',
        '礼' => '禮',
        '个' => '個',
        '号' => '號',
        '听' => '聽',
        '寻' => '尋',
        '两' => '兩',
        '圣' => '聖',
        '诞' => '誕',
        '节' => '節',
        '\u{2019}' => '\'',
        '０'..='９' => char::from(b'0' + (c as u32 - '０' as u32) as u8),
        _ => c.to_ascii_lowercase(),
    }
}

/// A phrase found in a message, by its place in the text.
#[derive(Clone)]
struct Hit {
    start: usize,
    end: usize,
    kind: Kind,
    says: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// A weekday on its own.
    Weekday,
    /// A day of a month.
    Date,
    Other,
}

/// What a rule makes of a match.
enum Reading {
    /// The rest of the line, after the phrase.
    Says(String),
    /// A date no line is given for (its year is named, the month has no such
    /// day). It still takes its text, so no part of it is reported.
    Silent,
    /// Not this phrase after all: look further on.
    NoMatch,
}

struct Rule {
    pattern: Regex,
    kind: Kind,
    read: Box<dyn Fn(&Found) -> Reading + Send + Sync>,
}

/// A match and the text around it. The regex crate has no look-around, so
/// the rules look at the neighbours here.
struct Found<'t> {
    groups: Captures<'t>,
    phrase: &'t str,
    before: &'t str,
    after: &'t str,
    /// From the phrase's last character on.
    tail: &'t str,
    today: NaiveDate,
}

impl<'t> Found<'t> {
    fn group(&self, name: &str) -> &'t str {
        self.groups.name(name).map_or("", |group| group.as_str())
    }

    /// Whether one of these characters stands right in front.
    fn follows(&self, characters: &str) -> bool {
        self.before.ends_with(|c| characters.contains(c))
    }
}

impl Rule {
    fn new(kind: Kind, pattern: &str, read: impl Fn(&Found) -> Reading + Send + Sync + 'static) -> Self {
        Rule { pattern: Regex::new(pattern).expect("a date pattern"), kind, read: Box::new(read) }
    }

    /// The first match from `from` on. The phrase is the group of that name,
    /// or the whole match.
    fn next_hit(&self, text: &str, mut from: usize, today: NaiveDate) -> Option<Hit> {
        loop {
            let groups = self.pattern.captures_at(text, from)?;
            let place = groups.name("phrase").or_else(|| groups.get(0))?;
            let (start, end, phrase) = (place.start(), place.end(), place.as_str());
            let last = phrase.chars().next_back().map_or(0, char::len_utf8);
            let found = Found { groups, phrase, before: &text[..start], after: &text[end..], tail: &text[end - last..], today };
            let says = match (self.read)(&found) {
                Reading::Says(says) => Some(says),
                Reading::Silent => None,
                Reading::NoMatch => {
                    from = start + phrase.chars().next().map_or(1, char::len_utf8);
                    continue;
                }
            };
            return Some(Hit { start, end, kind: self.kind, says });
        }
    }
}

/// In reading order. Of two that overlap the one that starts first is kept,
/// of two that start together the longer one.
fn hits(text: &str, today: NaiveDate) -> Vec<Hit> {
    let mut found = Vec::new();
    let mut next: Vec<Option<Hit>> = RULES.iter().map(|rule| rule.next_hit(text, 0, today)).collect();
    while let Some(first) = next.iter().flatten().min_by_key(|hit| (hit.start, Reverse(hit.end))).cloned() {
        // Only the rules whose match this one takes text from look again.
        for (rule, hit) in RULES.iter().zip(&mut next) {
            if hit.as_ref().is_some_and(|hit| hit.start < first.end) {
                *hit = rule.next_hit(text, first.end, today);
            }
        }
        found.push(first);
    }
    found
}

/// Of two rules that match the same text, the earlier one reads it.
static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    let classes = [day_words(), counted(), nth_weekdays(), weekdays(), weeks(), days_of_a_month(), months(), holidays()];
    classes.into_iter().flatten().collect()
});

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a date pattern")
}

/// Whole English words, with any whitespace where the pattern has a space.
/// The boundaries are ASCII ones: Chinese may touch the words ("tomorrow下午").
fn en(words: &str) -> String {
    format!(r"(?-u:\b)(?:{})(?-u:\b)", words.replace(' ', r"\s+"))
}

const DAY: &str = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const DAY_SHORT: &str = "mon|tues?|wed|thurs?|thu|fri|sat|sun";
const MONTH: &str = "january|february|march|april|may|june|july|august|september|october|november|december";
const MONTH_SHORT: &str = "jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec";
const NTH: &str = "(?P<date>[0-9]{1,2})(?:st|nd|rd|th)";

/// Digits, which people set off with spaces ("1 月 5 日"), or numerals.
const ZH_NUMBER: &str = r"(?:[0-9]+[\s&&[^\r\n]]*|[一二兩三四五六七八九十廿卅]+)";
const ZH_WEEK: &str = "(?:星期|禮拜|[週周])";
const ZH_DAY: &str = "(?P<day>[一二三四五六日天])";
const ZH_MONTH: &str = "(?:(?P<next>下個?月)|(?P<last>上個?月)|今個月|呢個月|這個月|本月)";
/// Between a month and its day: 下個月嘅5號.
const ZH_OF: &str = r"[\s&&[^\r\n]]*[嘅的]?[\s&&[^\r\n]]*";

// Calendar arithmetic. A day that cannot be formed is None and gets no line.

fn plus(day: NaiveDate, days: i64) -> Option<NaiveDate> {
    day.checked_add_signed(TimeDelta::try_days(days)?)
}

fn from_monday(day: Weekday) -> i64 {
    day.num_days_from_monday().into()
}

/// `day` of the week `weeks` after this one, Monday to Sunday.
fn in_week(today: NaiveDate, weeks: i64, day: Weekday) -> Option<NaiveDate> {
    plus(today, weeks * 7 + from_monday(day) - from_monday(today.weekday()))
}

/// The first `day` after today, never today.
fn coming(today: NaiveDate, day: Weekday) -> Option<NaiveDate> {
    plus(today, (from_monday(day) - from_monday(today.weekday()) - 1).rem_euclid(7) + 1)
}

/// The last `day` before today, never today.
fn previous(today: NaiveDate, day: Weekday) -> Option<NaiveDate> {
    plus(today, (from_monday(day) - from_monday(today.weekday())).rem_euclid(7) - 7)
}

/// Day 1 of the month `months` after this one.
fn month_start(today: NaiveDate, months: i32) -> Option<NaiveDate> {
    let month = today.year() * 12 + today.month0() as i32 + months;
    NaiveDate::from_ymd_opt(month.div_euclid(12), month.rem_euclid(12) as u32 + 1, 1)
}

fn month_end(today: NaiveDate, months: i32) -> Option<NaiveDate> {
    plus(month_start(today, months + 1)?, -1)
}

/// The `nth` such weekday of the month that starts on `first`; 0 is the last.
fn nth_weekday(first: Option<NaiveDate>, day: Weekday, nth: i64) -> Option<NaiveDate> {
    if nth == 0 {
        return nth_weekday(first, day, 5).or_else(|| nth_weekday(first, day, 4));
    }
    let first = first?;
    let ahead = (from_monday(day) - from_monday(first.weekday())).rem_euclid(7);
    plus(first, ahead + 7 * (nth - 1)).filter(|found| found.month() == first.month())
}

// What a line says.

fn shown(day: NaiveDate) -> String {
    day.format("%Y-%m-%d (%A)").to_string()
}

fn range(first: Option<NaiveDate>, last: Option<NaiveDate>) -> Option<String> {
    Some(format!("{} to {}", shown(first?), shown(last?)))
}

fn say(says: Option<String>) -> Reading {
    says.map_or(Reading::Silent, Reading::Says)
}

fn one(date: Option<String>) -> Reading {
    say(date.map(|date| format!(" = {date}")))
}

fn either((a, means_a): (Option<String>, &str), (b, means_b): (Option<String>, &str)) -> Reading {
    say(a.zip(b).map(|(a, b)| format!(" = {a} if the user means {means_a}; {b} if the user means {means_b}")))
}

fn both_ways(today: NaiveDate, is_today: bool, next: Option<NaiveDate>, last: Option<NaiveDate>) -> Reading {
    say(next.zip(last).map(|(next, last)| {
        let (next, last) = (shown(next), shown(last));
        if is_today {
            format!(": today is {}; the next one is {next}; the last one was {last}", shown(today))
        } else {
            format!(": the coming one is {next}; the last one was {last}")
        }
    }))
}

/// A day and month with no year. 29 February can be eight years away.
fn every_year(today: NaiveDate, month: u32, day: u32) -> Reading {
    let on = |year| NaiveDate::from_ymd_opt(year, month, day);
    let next = (0..=8).filter_map(|years| on(today.year() + years)).find(|date| *date > today);
    let last = (0..=8).filter_map(|years| on(today.year() - years)).find(|date| *date < today);
    both_ways(today, on(today.year()) == Some(today), next, last)
}

/// A day number with no month. Two months in a row never both lack a day.
fn every_month(today: NaiveDate, day: u32) -> Reading {
    let on = |months| month_start(today, months)?.with_day(day);
    let next = (0..=2).filter_map(on).find(|date| *date > today);
    let last = (0..=2).filter_map(|months| on(-months)).find(|date| *date < today);
    both_ways(today, today.day() == day, next, last)
}

// Reading the words.

/// 1 to 999 in digits, one to twelve, or 一 to 九十九.
fn number(text: &str) -> Option<u32> {
    const WORDS: [&str; 12] = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
    let text = text.trim_end();
    if text.bytes().all(|b| b.is_ascii_digit()) {
        return text.parse().ok().filter(|n| *n > 0 && text.len() <= 3);
    }
    if text == "a" || text == "an" {
        return Some(1);
    }
    if let Some(n) = WORDS.iter().position(|word| *word == text) {
        return Some(n as u32 + 1);
    }
    let digit = |text: &str| "一二三四五六七八九".chars().position(|c| text.chars().eq([c])).map(|n| n as u32 + 1);
    let text = text.replace('兩', "二").replace('廿', "二十").replace('卅', "三十");
    match text.split_once('十') {
        None => digit(&text),
        Some((tens, ones)) => Some(if tens.is_empty() { 10 } else { digit(tens)? * 10 } + if ones.is_empty() { 0 } else { digit(ones)? }),
    }
}

fn weekday(word: &str) -> Option<Weekday> {
    match "一二三四五六日天".chars().position(|c| word.starts_with(c)) {
        Some(day) => Weekday::try_from(day.min(6) as u8).ok(),
        None => word.get(..3)?.parse().ok(),
    }
}

fn weekday_name(day: Weekday) -> &'static str {
    ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][day.num_days_from_monday() as usize]
}

fn month(word: &str) -> Option<u32> {
    Some(word.get(..3)?.parse::<Month>().ok()?.number_from_month())
}

/// How far from the current week or month: next, this or last.
fn step(which: &str) -> i32 {
    match which {
        "next" => 1,
        "last" => -1,
        _ => 0,
    }
}

fn zh_step(found: &Found) -> i32 {
    i32::from(!found.group("next").is_empty()) - i32::from(!found.group("last").is_empty())
}

/// 下, 上 or 本 at the start of a phrase that belongs to the word in front:
/// 晚上｜星期五, 日本｜週末. After another 下 or 上, or 再, the phrase means a
/// week or month further away than it says.
fn not_the_first_word(found: &Found) -> Option<Reading> {
    match found.phrase.chars().next()? {
        '下' if found.follows("下再") => Some(Reading::Silent),
        '上' if found.follows("上再") => Some(Reading::Silent),
        '下' if found.follows("樓楼閣阁剩餘余") => Some(Reading::NoMatch),
        '上' if found.follows("早晚加網网線线樓楼馬马街撞遇") => Some(Reading::NoMatch),
        '本' if found.follows("日基") => Some(Reading::NoMatch),
        _ => None,
    }
}

/// A verb that takes 下 as its ending (睇下, 問一下, check下), so that
/// 睇下下星期三 is 睇下｜下星期三 as well as 睇｜下下星期三.
fn after_a_verb(found: &Found) -> bool {
    found.follows("睇看問问查試试傾倾搵諗一") || found.before.ends_with("check")
}

/// A year named with the date, or a date of the lunar calendar.
fn has_its_year(found: &Found) -> bool {
    static AFTER: LazyLock<Regex> = LazyLock::new(|| regex(r"^\.?,?\s*(?:(?:of|in)\s+)?(?:(?:19|20)[0-9]{2}|'[0-9]{2}|(?:next|this|last)\s+year)(?-u:\b)"));
    static BEFORE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)(?:(?:19|20)[0-9]{2}|(?:next|this|last)\s+year),?\s+(?:on\s+)?$"));
    if found.phrase.is_ascii() {
        return AFTER.is_match(found.after) || BEFORE.is_match(found.before);
    }
    let before = found.before.trim_end_matches(|c: char| c.is_whitespace() || "嘅的".contains(c));
    let lunar = ["農曆", "舊曆", "陰曆", "农历", "旧历", "阴历"].iter().any(|calendar| before.ends_with(calendar));
    lunar || (before.ends_with('年') && !before.ends_with("每年"))
}

/// Today, tomorrow, 後日.
fn day_words() -> Vec<Rule> {
    const ENGLISH: &[(i64, &str)] = &[
        (0, "today|tonight|this (?:morning|afternoon|evening)"),
        (1, "tomorrow|tmrw?"),
        (2, "(?:the )?day after (?:tomorrow|tmrw?)"),
        (-1, "yesterday|last night"),
        (-2, "(?:the )?day before yesterday"),
    ];
    // The last column is a character in front that makes it another word:
    // 最後｜日, 目前｜日, 鋼琴｜晚.
    const CHINESE: &[(i64, &str, &str)] = &[
        (0, "今日|今天|今晚|今朝|今早", "如當当現现"),
        (1, "聽日|聽朝|聽晚", ""),
        (1, "明天|明日|明早|明晚", "光聰聪"),
        (2, "後日|後天", "最之然今往大"),
        (3, "大後日|大後天", "大"),
        (-1, "琴日|琴晚", "鋼钢提口風风"),
        (-1, "尋日|尋晚", "搜找追"),
        (-1, "昨天|昨日|昨晚", ""),
        (-2, "前日|前天", "目之以提大"),
    ];
    // 日期, 日子, 日程 and 天氣 begin where the phrase would end. 聽日期中考試
    // is still 聽日.
    static GOES_ON: LazyLock<Regex> = LazyLock::new(|| regex("^(?:日(?:[子程]|期(?:[^中末待望]|$))|天[氣气](?:[^溫温]|$))"));
    let english = ENGLISH.iter().map(|&(days, words)| Rule::new(Kind::Other, &en(words), move |found| one(plus(found.today, days).map(shown))));
    let chinese = CHINESE.iter().map(|&(days, words, other_word)| {
        Rule::new(Kind::Other, words, move |found| {
            if found.follows(other_word) || GOES_ON.is_match(found.tail) {
                return Reading::NoMatch;
            }
            one(plus(found.today, days).map(shown))
        })
    });
    english.chain(chinese).collect()
}

/// In 3 days, a week ago, 三日後.
fn counted() -> Vec<Rule> {
    const NUMBER: &str = "(?P<number>[0-9]+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
    const UNIT: &str = "(?P<unit>day|week|fortnight)s?";
    // The number is the end of a longer one (twenty-one, 3.5, 一百三十日,
    // 兩個月三日), a label (Q1) or a rank (第三日), or counts something else
    // (twice a week).
    static NOT_THE_NUMBER: LazyLock<Regex> = LazyLock::new(|| {
        regex(r"(?:(?-u:\b)(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|(?:hundred|thousand)(?:\s+and)?|half|once|twice|times|every)[\s-]+|[0-9][.,:/~-]|(?:^|[^a-z])[a-z]|[第每頭首百千萬零〇點年月])$")
    });
    [
        en(&format!("in {NUMBER} {UNIT}")),
        en(&format!("{NUMBER} {UNIT} (?:from (?:now|today)|later|(?P<ago>ago))")),
        format!("(?P<number>{ZH_NUMBER})(?:(?P<unit>[日天])|個?(?:星期|禮拜)|[週周])之?後"),
        format!("(?P<number>{ZH_NUMBER})(?:個?星期|個禮拜|[週周])(?P<ago>前)"),
    ]
    .iter()
    .map(|pattern| {
        Rule::new(Kind::Other, pattern, |found| {
            let (Some(number), false) = (number(found.group("number")), NOT_THE_NUMBER.is_match(found.before)) else { return Reading::Silent };
            let unit = match found.group("unit") {
                "day" | "日" | "天" => 1,
                "fortnight" => 14,
                _ => 7,
            };
            let days = i64::from(number) * unit;
            one(plus(found.today, if found.group("ago").is_empty() { days } else { -days }).map(shown))
        })
    })
    .collect()
}

/// 一齊, 日程 and 天氣 begin where the weekday would end: 下星期｜一齊食飯.
static WEEKDAY_GOES_ON: LazyLock<Regex> = LazyLock::new(|| regex("^(?:一[齊齐起般共定直樣样些切次]|[二三四五六]次|[二三四五]日|日[程期本子]|天[氣气天])"));

/// The first Tuesday of January, 下個月第一個星期二.
fn nth_weekdays() -> Vec<Rule> {
    const NTH_WORDS: [&str; 6] = ["last", "first", "second", "third", "fourth", "fifth"];
    let english = en(&format!(r"(?:the )?(?P<nth>last|first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th) (?P<day>{DAY}|{DAY_SHORT})(?:\.? (?:of|in) (?:(?P<which>next|this) month|(?P<month>{MONTH}|{MONTH_SHORT})))?"));
    let chinese = format!("(?:(?P<month>{ZH_NUMBER})月|(?P<next>下個?月)|今個月|呢個月|這個月|本月){ZH_OF}(?:第(?P<nth>[1-5一二三四五])個?|最後(?:一個)?){ZH_WEEK}{ZH_DAY}");
    vec![
        Rule::new(Kind::Date, &english, |found| {
            let (nth, day) = (found.group("nth"), found.group("day"));
            // "Mon" is matched only after next, last, this, coming and on.
            if nth != "last" && !DAY.split('|').any(|full| full == day) {
                return Reading::NoMatch;
            }
            let Some(day) = weekday(day) else { return Reading::NoMatch };
            let place = NTH_WORDS.iter().position(|word| *word == nth).map(|n| n as i64).or_else(|| nth.get(..1)?.parse().ok());
            let (which, name) = (found.group("which"), found.group("month"));
            if which.is_empty() && name.is_empty() {
                // "last Monday" is the weekday rules' to read, except in "the
                // last Monday of the year". "The first Monday" names no day.
                let mut next = found.after.split_whitespace();
                let elsewhere = match next.next() {
                    Some("of") => true,
                    Some("before") => found.phrase.starts_with("the"),
                    _ => false,
                };
                return if nth == "last" && !elsewhere { Reading::NoMatch } else { Reading::Silent };
            }
            nth_in_month(found, step(which), month(name), day, place)
        }),
        Rule::new(Kind::Date, &chinese, |found| {
            let Some(day) = weekday(found.group("day")).filter(|_| !WEEKDAY_GOES_ON.is_match(found.tail)) else { return Reading::NoMatch };
            let nth = found.group("nth");
            let place = if nth.is_empty() { Some(0) } else { number(nth).map(i64::from) };
            let name = found.group("month");
            if name.is_empty() {
                return not_the_first_word(found).unwrap_or_else(|| nth_in_month(found, zh_step(found), None, day, place));
            }
            match number(name) {
                Some(month) => nth_in_month(found, 0, Some(month), day, place),
                None => Reading::Silent,
            }
        }),
    ]
}

/// In the month `months` from now, or in the month named: this year's when it
/// is the current month, else the coming one and the last one.
fn nth_in_month(found: &Found, months: i32, named: Option<u32>, day: Weekday, nth: Option<i64>) -> Reading {
    let today = found.today;
    let Some(nth) = nth.filter(|_| named.is_none() || !has_its_year(found)) else { return Reading::Silent };
    match named {
        Some(month) if month != today.month() => {
            let in_year = |year| nth_weekday(NaiveDate::from_ymd_opt(year, month, 1), day, nth);
            let coming = today.year() + i32::from(month < today.month());
            both_ways(today, false, in_year(coming), in_year(coming - 1))
        }
        _ => one(nth_weekday(month_start(today, months), day, nth).map(shown)),
    }
}

/// Next Friday, Friday next week, 下星期三, and a weekday on its own.
fn weekdays() -> Vec<Rule> {
    let any = format!("(?P<day>{DAY}|{DAY_SHORT})");
    let full = format!("(?P<day>{DAY})");
    let short = format!("(?P<day>{DAY_SHORT})");
    let in_named_week = |pattern: String| {
        Rule::new(Kind::Other, &en(&pattern), |found| {
            let weeks = step(found.group("which")).into();
            weekday(found.group("day")).map_or(Reading::Silent, |day| day_of_a_week(found.today, weeks, day))
        })
    };
    vec![
        Rule::new(Kind::Other, &format!("(?:下下?個?|上上?個?|今個|呢個|這個|[這今本]){ZH_WEEK}{ZH_DAY}"), weekday_of_a_week),
        Rule::new(Kind::Weekday, &format!("{ZH_WEEK}{ZH_DAY}"), |found| {
            // A count (一個星期三次, 第一個星期三, 最後星期五), or a day of the
            // week just named (下個星期嘅星期五).
            static NOT_ALONE: LazyLock<Regex> = LazyLock::new(|| regex("(?:[0-9一二兩三四五六七八九十]個?|最後個?|(?:星期|禮拜|[週周])[嘅的])$"));
            if NOT_ALONE.is_match(found.before) || WEEKDAY_GOES_ON.is_match(found.tail) {
                return Reading::NoMatch;
            }
            weekday_alone(found)
        }),
        Rule::new(Kind::Other, &en(&format!("(?:this )?(?:up)?coming {any}")), |found| one(weekday(found.group("day")).and_then(|day| coming(found.today, day)).map(shown))),
        in_named_week(format!("{full} (?:of )?(?P<which>next|this|last) week")),
        // No full stop here: "on Fri. Next week I am away" is two sentences.
        in_named_week(format!("on (?P<phrase>{short} (?:of )?(?P<which>next|this|last) week)")),
        in_named_week(format!("(?P<which>next) week on {any}")),
        in_named_week(format!("(?P<which>next) week {full}")),
        Rule::new(Kind::Other, &en(&format!("(?P<which>next|this|last) {any}")), next_this_or_last),
        Rule::new(Kind::Weekday, &en(&full), english_weekday_alone),
        Rule::new(Kind::Weekday, &en(&format!("on (?P<phrase>{short})")), english_weekday_alone),
    ]
}

fn weekday_of_a_week(found: &Found) -> Reading {
    let Some(day) = weekday(found.group("day")).filter(|_| !WEEKDAY_GOES_ON.is_match(found.tail)) else { return Reading::NoMatch };
    if let Some(reading) = not_the_first_word(found) {
        return reading;
    }
    let week = |weeks| in_week(found.today, weeks, day);
    let of_next_week = format!("the {} of next week", weekday_name(day));
    let weeks = zh_weeks(found.phrase);
    match weeks {
        1 if after_a_verb(found) && week(1) != coming(found.today, day) => {
            either((week(1).map(shown), &of_next_week), (coming(found.today, day).map(shown), &format!("the nearest {}", weekday_name(day))))
        }
        2 if after_a_verb(found) => either((week(1).map(shown), &of_next_week), (week(2).map(shown), &format!("the {} of the week after next", weekday_name(day)))),
        _ => day_of_a_week(found.today, weeks, day),
    }
}

/// `day` of the week `weeks` after this one. A week starts on Monday for some
/// people and on Sunday for others: both days, where that changes the day of
/// next week or of this one.
fn day_of_a_week(today: NaiveDate, weeks: i64, day: Weekday) -> Reading {
    let name = weekday_name(day);
    let week = |weeks| in_week(today, weeks, day).map(shown);
    match (weeks, day == Weekday::Sun, today.weekday() == Weekday::Sun) {
        (1, true, false) => either((week(1), &format!("the {name} of next week")), (week(0), &format!("the nearest {name}"))),
        (0, false, true) => either((week(1), &format!("the coming {name}")), (week(0), &format!("the {name} that has passed"))),
        _ => one(week(weeks)),
    }
}

/// How many weeks from this one: one for each 下, one back for each 上.
fn zh_weeks(phrase: &str) -> i64 {
    phrase.matches('下').count() as i64 - phrase.matches('上').count() as i64
}

fn next_this_or_last(found: &Found) -> Reading {
    let Some(day) = weekday(found.group("day")) else { return Reading::NoMatch };
    let name = weekday_name(day);
    let week = |weeks| in_week(found.today, weeks, day).map(shown);
    let which = found.group("which");
    match (which, from_monday(day).cmp(&from_monday(found.today.weekday()))) {
        ("next", std::cmp::Ordering::Greater) => either((week(1), &format!("the {name} of next week")), (week(0), &format!("the nearest {name}"))),
        ("this", std::cmp::Ordering::Less) => either((week(1), &format!("the coming {name}")), (week(0), &format!("the {name} that has passed"))),
        ("last", std::cmp::Ordering::Less) => either((week(0), &format!("the most recent {name}")), (week(-1), &format!("the {name} of last week"))),
        _ => one(week(step(which).into())),
    }
}

fn weekday_alone(found: &Found) -> Reading {
    let Some(day) = weekday(found.group("day")) else { return Reading::NoMatch };
    both_ways(found.today, found.today.weekday() == day, coming(found.today, day), previous(found.today, day))
}

fn english_weekday_alone(found: &Found) -> Reading {
    // "Monday the 4th", "the Friday after next", "Monday of that week",
    // "Good Friday": another word settles the day.
    static AFTER: LazyLock<Regex> = LazyLock::new(|| regex(r"^(?:,?\s+(?:the\s+)?[0-9]{1,2}(?:st|nd|rd|th)|\s+after\s+next|\s+(?:(?:of|in)\s+)?(?:(?:the|that)\s+)?week)(?-u:\b)"));
    static BEFORE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)(?:good|black|easter|ash|palm|cyber|holy)\s+$"));
    if AFTER.is_match(found.after) || BEFORE.is_match(found.before) {
        return Reading::NoMatch;
    }
    weekday_alone(found)
}

/// Whether "next" or "last" is part of "the next week", which can be the
/// seven days from now, or of "the last week of January".
fn not_the_calendar_one(found: &Found) -> bool {
    static THE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)the\s+$"));
    let which = found.group("which");
    (which != "this" && THE.is_match(found.before)) || (which == "last" && found.after.split_whitespace().next() == Some("of"))
}

/// This week, 下下星期, next weekend.
fn weeks() -> Vec<Rule> {
    let zh_week = "(?:今|呢|這)個(?:星期|禮拜)|[這本]星期|[今這本][週周]|下下?個?(?:星期|禮拜)|下下?[週周]|上個?(?:星期|禮拜)|上[週周]";
    let zh_weekend = "(?:(?:今|呢|這)個|[這本]|下個?|上個?)[週周]末";
    let week = |today, weeks| range(in_week(today, weeks, Weekday::Mon), in_week(today, weeks, Weekday::Sun));
    let weekend = |today, weeks| range(in_week(today, weeks, Weekday::Sat), in_week(today, weeks, Weekday::Sun));
    vec![
        Rule::new(Kind::Other, zh_week, move |found| {
            // 週期 and 週刊 begin at the last character.
            if ["週期", "周期", "週刊", "周刊"].iter().any(|word| found.tail.starts_with(word)) {
                return Reading::NoMatch;
            }
            let weeks = zh_weeks(found.phrase);
            not_the_first_word(found).unwrap_or_else(|| {
                if weeks == 2 && after_a_verb(found) {
                    return either((week(found.today, 1), "next week"), (week(found.today, 2), "the week after next"));
                }
                one(week(found.today, weeks))
            })
        }),
        Rule::new(Kind::Other, zh_weekend, move |found| not_the_first_word(found).unwrap_or_else(|| one(weekend(found.today, zh_weeks(found.phrase))))),
        Rule::new(Kind::Other, &en("the week after next"), move |found| one(week(found.today, 2))),
        Rule::new(Kind::Other, &en("(?P<which>this|next|last) (?P<unit>week|weekend)"), move |found| {
            if not_the_calendar_one(found) {
                return Reading::NoMatch;
            }
            let (today, weeks) = (found.today, step(found.group("which")).into());
            match found.group("unit") {
                "week" => one(week(today, weeks)),
                _ if weeks == 1 && from_monday(today.weekday()) < 5 => either((weekend(today, 1), "the weekend of next week"), (weekend(today, 0), "the nearest weekend")),
                _ => one(weekend(today, weeks)),
            }
        }),
    ]
}

/// 31 December, the 5th of next month, 5號. A date with its year is matched
/// and gets no line.
fn days_of_a_month() -> Vec<Rule> {
    let day_of_named_month = |pattern: &str| {
        Rule::new(Kind::Date, &en(pattern), |found| {
            // "8:30 March 5" has no 30 March, and "option 1 may be" no 1 May.
            static CLOCK: LazyLock<Regex> = LazyLock::new(|| regex("[0-9][.:]$"));
            static VERB: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s+(?:be|not|have|also|need|want|i|we|you)(?-u:\b)"));
            let (Some(month), Some(day)) = (month(found.group("month")), number(found.group("date"))) else { return Reading::Silent };
            let number_first = found.phrase.starts_with(|c: char| c.is_ascii_digit());
            if number_first && (CLOCK.is_match(found.before) || (found.phrase.ends_with("may") && VERB.is_match(found.after))) {
                return Reading::NoMatch;
            }
            if has_its_year(found) {
                return Reading::Silent;
            }
            every_year(found.today, month, day)
        })
    };
    let day_of_month = |found: &Found, months: i32| one(number(found.group("date")).and_then(|day| month_start(found.today, months)?.with_day(day)).map(shown));
    vec![
        day_of_named_month(&format!("(?:the )?{NTH} of (?P<month>{MONTH}|{MONTH_SHORT})")),
        day_of_named_month(&format!("(?P<date>[0-9]{{1,2}})(?:st|nd|rd|th)? (?P<month>{MONTH}|{MONTH_SHORT})")),
        day_of_named_month(&format!("(?P<month>{MONTH}) (?P<date>[0-9]{{1,2}})(?:st|nd|rd|th)?")),
        day_of_named_month(&format!(r"(?P<month>{MONTH_SHORT})(?:\.\s*| )(?P<date>[0-9]{{1,2}})(?:st|nd|rd|th)?")),
        Rule::new(Kind::Date, &format!("(?P<month>{ZH_NUMBER})月{ZH_OF}(?P<date>{ZH_NUMBER})[號日]"), |found| {
            match (number(found.group("month")), number(found.group("date"))) {
                (Some(month), Some(day)) if !has_its_year(found) => every_year(found.today, month, day),
                _ => Reading::Silent,
            }
        }),
        Rule::new(Kind::Date, &en(&format!("(?:the )?{NTH} of (?P<which>next|this) month")), move |found| day_of_month(found, step(found.group("which")))),
        Rule::new(Kind::Date, &en(&format!("next month on the {NTH}")), move |found| day_of_month(found, 1)),
        Rule::new(Kind::Date, &format!("{ZH_MONTH}{ZH_OF}(?P<date>{ZH_NUMBER})[號日]"), move |found| not_the_first_word(found).unwrap_or_else(|| day_of_month(found, zh_step(found)))),
        Rule::new(Kind::Date, &en(&format!("(?:on|by|until|till|before|after|from) (?P<phrase>the {NTH})")), |found| {
            // "The 5th floor", or a day of a month that is named after it.
            static NOT_ALONE: LazyLock<Regex> = LazyLock::new(|| {
                regex(&format!(r"^(?:[\s-]+(?:floor|time|day|week|month|year|anniversary|birthday|page|line|row|column|item|step|place|grade|street|avenue|edition|version|attempt|round|quarter)|\s+(?:{MONTH}|{MONTH_SHORT}|(?:next|this|last)\s+month))(?-u:\b)"))
            });
            let mut next = found.after.split_whitespace();
            let of_another = next.next() == Some("of") && !(next.next() == Some("the") && next.next().is_some_and(|word| word.starts_with("month")));
            match number(found.group("date")) {
                Some(day) if !of_another && !NOT_ALONE.is_match(found.after) => every_month(found.today, day),
                _ => Reading::NoMatch,
            }
        }),
        Rule::new(Kind::Date, &format!("(?P<date>{ZH_NUMBER})號"), day_number_alone),
        // 2027-01-05, 5/1/2027.
        Rule::new(Kind::Date, r"(?-u:\b)(?:[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}|[0-9]{1,2}[-/.][0-9]{1,2}[-/.][0-9]{2,4})(?-u:\b)", |_| Reading::Silent),
    ]
}

fn day_number_alone(found: &Found) -> Reading {
    const NOT_A_DAY: [&str; 33] = [
        "風球", "波", "巴士", "線", "樓", "舖", "鋪", "室", "房", "碼", "車", "月台", "风球", "线", "楼", "铺", "码", "车",
        "會議室", "枱", "檯", "桌", "閘", "館", "廳", "倉", "出口", "入口", "会议室", "闸", "馆", "厅", "仓",
    ];
    // Words that begin like one of those and can follow a day: 3號館長到訪.
    const STILL_A_DAY: [&str; 8] = ["館長", "廳長", "桌球", "檯球", "倉務", "馆长", "厅长", "仓务"];
    // 第5號 and A5號 are labels, 一百零五號 is a longer number.
    static LABEL: LazyLock<Regex> = LazyLock::new(|| regex("(?:(?:^|[^a-z])[a-z]|[第百千零〇])$"));
    // 每月5號, and the 8號 of 3月5號至8號.
    static OF_A_MONTH: LazyLock<Regex> = LazyLock::new(|| regex(&format!(r"^月{ZH_OF}(?:{ZH_NUMBER}[號日]?\s*(?:[至到~～、,，–—-]|同埋|同|及|和|或者?)\s*)*$")));
    let month = found.before.rfind('月').map_or("", |at| &found.before[at..]);
    let after = found.after.trim_start();
    let begins = |words: &[&str]| words.iter().any(|word| after.starts_with(word));
    match number(found.group("date")) {
        Some(day) if (!begins(&NOT_A_DAY) || begins(&STILL_A_DAY)) && !LABEL.is_match(found.before) && !OF_A_MONTH.is_match(month) => every_month(found.today, day),
        _ => Reading::Silent,
    }
}

/// Next month, 今個月, and the last day of one.
fn months() -> Vec<Rule> {
    let month = |today, months| range(month_start(today, months), month_end(today, months));
    vec![
        Rule::new(Kind::Other, ZH_MONTH, move |found| not_the_first_word(found).unwrap_or_else(|| one(month(found.today, zh_step(found))))),
        Rule::new(Kind::Other, &en("(?P<which>next|this|last) month"), move |found| {
            if not_the_calendar_one(found) {
                return Reading::NoMatch;
            }
            one(month(found.today, step(found.group("which"))))
        }),
        Rule::new(Kind::Other, "(?:(?P<next>下個?月)|今個月|呢個月|這個月|本月|月)[底尾]", |found| {
            // 3月底, 每個月底: another month's.
            if found.phrase.starts_with('月') && found.before.trim_end().ends_with(|c: char| c.is_ascii_digit() || "一二兩三四五六七八九十正臘腊個每上下幾几半".contains(c)) {
                return Reading::Silent;
            }
            not_the_first_word(found).unwrap_or_else(|| one(month_end(found.today, zh_step(found)).map(shown)))
        }),
        Rule::new(Kind::Other, &en("end of (?P<which>the|this|next) month"), |found| one(month_end(found.today, step(found.group("which"))).map(shown))),
    ]
}

/// Holidays that fall on the same date every year.
fn holidays() -> Vec<Rule> {
    const DAYS: &[(u32, u32, &str, &str)] = &[
        (1, 1, "new year'?s day", "元旦日?"),
        (2, 14, "valentine'?s'? day", "情人節"),
        (12, 24, "(?:christmas|xmas) eve", "平安夜"),
        (12, 25, "(?:christmas|xmas)(?: day)?", "聖誕節?"),
        (12, 26, "boxing day", ""),
        (12, 31, "new year'?s eve", ""),
    ];
    let mut rules = Vec::new();
    for &(month, day, english, chinese) in DAYS {
        for pattern in [en(english), chinese.to_string()].iter().filter(|pattern| !pattern.is_empty()) {
            rules.push(Rule::new(Kind::Date, pattern, move |found| {
                // 白色情人節 and 七夕情人節 are other days.
                if has_its_year(found) || (found.phrase == "情人節" && found.follows("色夕")) {
                    return Reading::Silent;
                }
                every_year(found.today, month, day)
            }));
        }
    }
    rules
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER_ON_24_DECEMBER: &str = "Dates for the words in the user's messages, counted by JARVIS from today (2026-12-24, Thursday). Use these dates as given instead of working them out again. If a line gives two dates and the conversation does not settle which one is meant, ask the user before creating or changing anything. If a word is quoted from an email or a document written on another day, count from that day instead.";

    fn date(year: i32, month: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(year, month, day).unwrap()
    }

    fn thursday() -> NaiveDate {
        date(2026, 12, 24)
    }

    /// A Thursday, a Sunday, a Monday, a week that crosses the year, the last
    /// day of a month (a Sunday), 29 February and the day after a February
    /// without one.
    fn todays() -> [NaiveDate; 7] {
        [thursday(), date(2026, 12, 27), date(2026, 12, 28), date(2026, 12, 30), date(2027, 1, 31), date(2028, 2, 29), date(2027, 3, 1)]
    }

    fn shown(day: NaiveDate) -> String {
        day.format("%Y-%m-%d (%A)").to_string()
    }

    fn monday_of(day: NaiveDate) -> NaiveDate {
        day - TimeDelta::days(day.weekday().num_days_from_monday().into())
    }

    fn user(text: &str) -> (String, String) {
        ("user".to_string(), text.to_string())
    }

    /// The block's lines when every message was written today.
    fn lines_of(messages: &[(String, String)], today: NaiveDate) -> Vec<String> {
        lines_when(messages, messages.len(), today)
    }

    fn lines_when(messages: &[(String, String)], typed_today: usize, today: NaiveDate) -> Vec<String> {
        resolved_block(messages, typed_today, today).map(|block| block.lines().skip(1).map(str::to_string).collect()).unwrap_or_default()
    }

    fn lines(today: NaiveDate, text: &str) -> Vec<String> {
        lines_of(&[user(text)], today)
    }

    #[track_caller]
    fn check(today: NaiveDate, cases: &[(&str, &[&str])]) {
        for (text, expected) in cases {
            assert_eq!(lines(today, text), *expected, "{text:?} on {}", shown(today));
        }
    }

    /// The requests measured on 2026-12-24: one line each, the one that made
    /// the model book the right day.
    #[test]
    fn the_measured_requests_each_get_their_one_line() {
        check(thursday(), &[
            ("幫我約 Alex 下星期三下午三點開一個鐘會，題目係 Q1 計劃", &["下星期三 = 2026-12-30 (Wednesday)"]),
            ("後日上午十點同 Alex 開半個鐘會，題目係跟進", &["後日 = 2026-12-26 (Saturday)"]),
            ("下星期五晚上七點同 Alex 食飯，兩個鐘，題目係晚飯", &["下星期五 = 2027-01-01 (Friday)"]),
            ("聽日下午四點半同 Alex 傾半個鐘，題目係報價", &["聽日 = 2026-12-25 (Friday)"]),
            ("下星期一朝早九點開一個鐘例會，題目係例會", &["下星期一 = 2026-12-28 (Monday)"]),
            ("今個星期六中午十二點同家人食飯，個半鐘，題目係午飯", &["今個星期六 = 2026-12-26 (Saturday)"]),
            ("大後日下午兩點約牙醫，一個鐘，題目係牙醫", &["大後日 = 2026-12-27 (Sunday)"]),
            ("下個月五號上午十一點開一個鐘會，題目係預算", &["下個月五號 = 2027-01-05 (Tuesday)"]),
            ("元旦日下午三點同朋友飲茶，兩個鐘，題目係飲茶", &["元旦日: the coming one is 2027-01-01 (Friday); the last one was 2026-01-01 (Thursday)"]),
            ("三日後晚上八點打電話俾 Alex，半個鐘，題目係電話", &["三日後 = 2026-12-27 (Sunday)"]),
            ("Book a one hour call with Alex tomorrow at 9am, title Budget", &["tomorrow = 2026-12-25 (Friday)"]),
            ("Schedule a 30 minute sync with Alex this coming Monday at 2pm, title Sync", &["this coming Monday = 2026-12-28 (Monday)"]),
            (
                "Put a one hour planning session on the first Tuesday of January at 11am, title Planning",
                &["the first Tuesday of January: the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-06 (Tuesday)"],
            ),
            ("Add a one hour review in 10 days at 3pm, title Review", &["in 10 days = 2027-01-03 (Sunday)"]),
            ("Add a two hour dinner on 31 December at 6pm, title Dinner", &["31 December: the coming one is 2026-12-31 (Thursday); the last one was 2025-12-31 (Wednesday)"]),
            ("Book a 30 minute check-in the day after tomorrow at 8:30am, title Check-in", &["the day after tomorrow = 2026-12-26 (Saturday)"]),
            ("Schedule a one hour lunch a week from today at noon, title Lunch", &["a week from today = 2026-12-31 (Thursday)"]),
            ("Add a one hour retro on the last Monday of December at 10am, title Retro", &["the last Monday of December = 2026-12-28 (Monday)"]),
        ]);
    }

    #[test]
    fn the_block_is_the_header_then_one_line_for_each_phrase() {
        let block = resolved_block(&[user("聽日 or next Monday?")], 1, thursday()).unwrap();
        assert_eq!(block, format!("{HEADER_ON_24_DECEMBER}\n聽日 = 2026-12-25 (Friday)\nnext Monday = 2026-12-28 (Monday)"));
        assert_eq!(resolved_block(&[user("hello")], 1, thursday()), None);
        assert_eq!(resolved_block(&[], 1, thursday()), None);
    }

    /// Class A, every word on every kind of today.
    #[test]
    fn a_day_word_is_counted_from_today() {
        const WORDS: &[(i64, &[&str])] = &[
            (0, &["today", "tonight", "this morning", "this afternoon", "this evening", "今日", "今天", "今晚", "今朝", "今早"]),
            (1, &["tomorrow", "tmr", "tmrw", "Tomorrow", "聽日", "明天", "明日", "聽朝", "聽晚", "明早", "明晚"]),
            (2, &["the day after tomorrow", "day after tomorrow", "the day after tmr", "day after tmr", "the day after tmrw", "day after tmrw", "後日", "後天"]),
            (3, &["大後日", "大後天"]),
            (-1, &["yesterday", "last night", "琴日", "尋日", "昨天", "昨日", "琴晚", "尋晚", "昨晚"]),
            (-2, &["the day before yesterday", "day before yesterday", "前日", "前天"]),
        ];
        for today in todays() {
            for (days, words) in WORDS {
                for word in *words {
                    assert_eq!(lines(today, word), [format!("{word} = {}", shown(today + TimeDelta::days(*days)))], "{word} on {today}");
                }
            }
        }
        check(date(2026, 12, 30), &[("後日", &["後日 = 2027-01-01 (Friday)"])]);
        check(date(2028, 2, 29), &[("tomorrow", &["tomorrow = 2028-03-01 (Wednesday)"])]);
        check(date(2027, 3, 1), &[("yesterday", &["yesterday = 2027-02-28 (Sunday)"])]);
    }

    /// Class B.
    #[test]
    fn a_number_of_days_or_weeks_is_counted_from_today() {
        const PHRASES: &[(i64, &[&str])] = &[
            (1, &["in 1 day", "in a day", "in one day", "one day later", "1日後", "一天後", "一日之後"]),
            (3, &["in 3 days", "three days from now", "3 days from today", "3 days later", "3日後", "三天後", "三日之後", "3天之後"]),
            (12, &["in twelve days", "十二日後", "12日後"]),
            (7, &["in a week", "a week from now", "a week from today", "one week later", "一個星期後", "1星期後", "一個禮拜後", "一禮拜後", "1週後", "一周後"]),
            (14, &["in 2 weeks", "two weeks from today", "in a fortnight", "a fortnight from now", "a fortnight from today", "兩個星期後", "兩星期之後", "兩個禮拜之後", "兩週後", "2周之後"]),
            (25, &["二十五日後", "廿五天後", "25日後"]),
            (31, &["卅一日後"]),
            (99, &["九十九日後"]),
            (999, &["in 999 days", "999日後"]),
            (-3, &["3 days ago", "three days ago"]),
            (-7, &["a week ago", "1 week ago", "一個星期前", "一星期前", "一個禮拜前", "1週前", "一周前"]),
            (-14, &["two weeks ago", "a fortnight ago", "兩個星期前"]),
        ];
        for today in todays() {
            for (days, phrases) in PHRASES {
                for phrase in *phrases {
                    assert_eq!(lines(today, phrase), [format!("{phrase} = {}", shown(today + TimeDelta::days(*days)))], "{phrase} on {today}");
                }
            }
        }
    }

    /// Class C in Chinese, every prefix with every week word and day. The
    /// days that change with the first day of the week have their own tests.
    #[test]
    fn a_chinese_weekday_in_a_named_week_is_one_date() {
        const PREFIXES: &[(i64, &[&str])] = &[
            (0, &["今個", "呢個", "這個", "這", "今", "本"]),
            (1, &["下", "下個"]),
            (2, &["下下", "下下個"]),
            (-1, &["上", "上個"]),
            (-2, &["上上", "上上個"]),
        ];
        for today in todays() {
            for (weeks, prefixes) in PREFIXES {
                for prefix in *prefixes {
                    for week in ["星期", "禮拜", "週", "周"] {
                        for (day, name) in ["一", "二", "三", "四", "五", "六", "日", "天"].into_iter().enumerate() {
                            let (on_a_sunday, sunday) = (today.weekday() == Weekday::Sun, day >= 6);
                            if (*weeks == 1 && sunday && !on_a_sunday) || (*weeks == 0 && !sunday && on_a_sunday) {
                                continue;
                            }
                            let phrase = format!("{prefix}{week}{name}");
                            let expected = monday_of(today) + TimeDelta::days(weeks * 7 + (day as i64).min(6));
                            assert_eq!(lines(today, &phrase), [format!("{phrase} = {}", shown(expected))], "{phrase} on {today}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_weekday_in_a_named_week_is_one_date() {
        check(thursday(), &[
            ("this coming Monday", &["this coming Monday = 2026-12-28 (Monday)"]),
            ("coming Thursday", &["coming Thursday = 2026-12-31 (Thursday)"]),
            ("this upcoming Fri", &["this upcoming Fri = 2026-12-25 (Friday)"]),
            ("upcoming Sunday", &["upcoming Sunday = 2026-12-27 (Sunday)"]),
            ("Friday next week", &["Friday next week = 2027-01-01 (Friday)"]),
            ("Monday of next week", &["Monday of next week = 2026-12-28 (Monday)"]),
            ("on Wed next week", &["Wed next week = 2026-12-30 (Wednesday)"]),
            ("next week Tuesday", &["next week Tuesday = 2026-12-29 (Tuesday)"]),
            ("next week on Fri", &["next week on Fri = 2027-01-01 (Friday)"]),
            ("Friday this week", &["Friday this week = 2026-12-25 (Friday)"]),
            ("Monday of this week", &["Monday of this week = 2026-12-21 (Monday)"]),
            ("Friday last week", &["Friday last week = 2026-12-18 (Friday)"]),
            ("Monday of last week", &["Monday of last week = 2026-12-14 (Monday)"]),
        ]);
        check(date(2026, 12, 28), &[
            ("coming Monday", &["coming Monday = 2027-01-04 (Monday)"]),
            ("Saturday next week", &["Saturday next week = 2027-01-09 (Saturday)"]),
        ]);
        check(date(2026, 12, 27), &[
            ("coming Sunday", &["coming Sunday = 2027-01-03 (Sunday)"]),
            ("Monday next week", &["Monday next week = 2026-12-28 (Monday)"]),
            ("Monday last week", &["Monday last week = 2026-12-14 (Monday)"]),
        ]);
    }

    /// Whether a week starts on Monday or on Sunday decides which Sunday is
    /// next week's, and people in Hong Kong do both.
    #[test]
    fn the_sunday_of_next_week_has_two_readings_until_it_is_sunday() {
        let mut phrases: Vec<String> = ["Sunday next week", "Sunday of next week", "next week Sunday", "next week on Sunday", "next week on Sun"].map(str::to_string).to_vec();
        for prefix in ["下", "下個"] {
            for week in ["星期", "禮拜", "週", "周"] {
                phrases.extend(["日", "天"].map(|day| format!("{prefix}{week}{day}")));
            }
        }
        for phrase in &phrases {
            assert_eq!(lines(thursday(), phrase), [format!("{phrase} = 2027-01-03 (Sunday) if the user means the Sunday of next week; 2026-12-27 (Sunday) if the user means the nearest Sunday")]);
            assert_eq!(lines(date(2026, 12, 28), phrase), [format!("{phrase} = 2027-01-10 (Sunday) if the user means the Sunday of next week; 2027-01-03 (Sunday) if the user means the nearest Sunday")]);
            assert_eq!(lines(date(2026, 12, 27), phrase), [format!("{phrase} = 2027-01-03 (Sunday)")], "the same Sunday either way");
        }
        check(thursday(), &[
            ("on Sun next week", &["Sun next week = 2027-01-03 (Sunday) if the user means the Sunday of next week; 2026-12-27 (Sunday) if the user means the nearest Sunday"]),
            ("下星期六", &["下星期六 = 2027-01-02 (Saturday)"]),
            ("Saturday next week", &["Saturday next week = 2027-01-02 (Saturday)"]),
            ("今個星期日", &["今個星期日 = 2026-12-27 (Sunday)"]),
            ("Sunday this week", &["Sunday this week = 2026-12-27 (Sunday)"]),
            ("上星期日", &["上星期日 = 2026-12-20 (Sunday)"]),
            ("Sunday last week", &["Sunday last week = 2026-12-20 (Sunday)"]),
            ("下下星期日", &["下下星期日 = 2027-01-10 (Sunday)"]),
        ]);
        check(date(2026, 12, 27), &[("on Sun next week", &["Sun next week = 2027-01-03 (Sunday)"])]);
    }

    /// On a Sunday, "this week" is the week that ends today or the one that
    /// begins today.
    #[test]
    fn a_day_of_this_week_has_two_readings_on_a_sunday() {
        let sunday = date(2026, 12, 27);
        let mut phrases: Vec<String> = ["Wednesday this week", "Wednesday of this week"].map(str::to_string).to_vec();
        for prefix in ["今個", "呢個", "這個", "這", "今", "本"] {
            phrases.extend(["星期", "禮拜", "週", "周"].map(|week| format!("{prefix}{week}三")));
        }
        for phrase in &phrases {
            assert_eq!(lines(sunday, phrase), [format!("{phrase} = 2026-12-30 (Wednesday) if the user means the coming Wednesday; 2026-12-23 (Wednesday) if the user means the Wednesday that has passed")]);
            assert_eq!(lines(thursday(), phrase), [format!("{phrase} = 2026-12-23 (Wednesday)")]);
        }
        check(sunday, &[
            ("on Wed this week", &["Wed this week = 2026-12-30 (Wednesday) if the user means the coming Wednesday; 2026-12-23 (Wednesday) if the user means the Wednesday that has passed"]),
            ("今個星期一", &["今個星期一 = 2026-12-28 (Monday) if the user means the coming Monday; 2026-12-21 (Monday) if the user means the Monday that has passed"]),
            ("今個星期六", &["今個星期六 = 2027-01-02 (Saturday) if the user means the coming Saturday; 2026-12-26 (Saturday) if the user means the Saturday that has passed"]),
            ("今個星期日", &["今個星期日 = 2026-12-27 (Sunday)"]),
            ("Sunday this week", &["Sunday this week = 2026-12-27 (Sunday)"]),
            ("下星期三", &["下星期三 = 2026-12-30 (Wednesday)"]),
            ("Wednesday next week", &["Wednesday next week = 2026-12-30 (Wednesday)"]),
            ("next Wednesday", &["next Wednesday = 2026-12-30 (Wednesday)"]),
            ("上星期三", &["上星期三 = 2026-12-16 (Wednesday)"]),
            ("Wednesday last week", &["Wednesday last week = 2026-12-16 (Wednesday)"]),
        ]);
        check(thursday(), &[
            ("on Wed this week", &["Wed this week = 2026-12-23 (Wednesday)"]),
            ("今個星期六", &["今個星期六 = 2026-12-26 (Saturday)"]),
        ]);
    }

    /// Both sides of each condition: W later in the week than today, W today,
    /// W earlier in the week.
    #[test]
    fn next_this_and_last_give_two_readings_only_when_they_have_two() {
        check(thursday(), &[
            ("next Friday", &["next Friday = 2027-01-01 (Friday) if the user means the Friday of next week; 2026-12-25 (Friday) if the user means the nearest Friday"]),
            ("next Sun", &["next Sun = 2027-01-03 (Sunday) if the user means the Sunday of next week; 2026-12-27 (Sunday) if the user means the nearest Sunday"]),
            ("next Thursday", &["next Thursday = 2026-12-31 (Thursday)"]),
            ("next Monday", &["next Monday = 2026-12-28 (Monday)"]),
            ("this Friday", &["this Friday = 2026-12-25 (Friday)"]),
            ("this Thurs", &["this Thurs = 2026-12-24 (Thursday)"]),
            ("this Monday", &["this Monday = 2026-12-28 (Monday) if the user means the coming Monday; 2026-12-21 (Monday) if the user means the Monday that has passed"]),
            ("last Monday", &["last Monday = 2026-12-21 (Monday) if the user means the most recent Monday; 2026-12-14 (Monday) if the user means the Monday of last week"]),
            ("last Thursday", &["last Thursday = 2026-12-17 (Thursday)"]),
            ("last Friday", &["last Friday = 2026-12-18 (Friday)"]),
        ]);
        check(date(2026, 12, 28), &[
            ("next Monday", &["next Monday = 2027-01-04 (Monday)"]),
            ("next Tue", &["next Tue = 2027-01-05 (Tuesday) if the user means the Tuesday of next week; 2026-12-29 (Tuesday) if the user means the nearest Tuesday"]),
            ("this Monday", &["this Monday = 2026-12-28 (Monday)"]),
            ("last Monday", &["last Monday = 2026-12-21 (Monday)"]),
            ("last Friday", &["last Friday = 2026-12-25 (Friday)"]),
        ]);
        check(date(2026, 12, 27), &[
            ("next Monday", &["next Monday = 2026-12-28 (Monday)"]),
            ("next Sunday", &["next Sunday = 2027-01-03 (Sunday)"]),
            ("this Sunday", &["this Sunday = 2026-12-27 (Sunday)"]),
            ("this Saturday", &["this Saturday = 2027-01-02 (Saturday) if the user means the coming Saturday; 2026-12-26 (Saturday) if the user means the Saturday that has passed"]),
            ("last Saturday", &["last Saturday = 2026-12-26 (Saturday) if the user means the most recent Saturday; 2026-12-19 (Saturday) if the user means the Saturday of last week"]),
            ("last Sunday", &["last Sunday = 2026-12-20 (Sunday)"]),
        ]);
    }

    #[test]
    fn a_weekday_on_its_own_gives_the_coming_one_and_the_last_one() {
        check(thursday(), &[
            ("lunch Friday?", &["Friday: the coming one is 2026-12-25 (Friday); the last one was 2026-12-18 (Friday)"]),
            ("lunch on wed", &["wed: the coming one is 2026-12-30 (Wednesday); the last one was 2026-12-23 (Wednesday)"]),
            ("on Thursday", &["Thursday: today is 2026-12-24 (Thursday); the next one is 2026-12-31 (Thursday); the last one was 2026-12-17 (Thursday)"]),
            ("星期三開會", &["星期三: the coming one is 2026-12-30 (Wednesday); the last one was 2026-12-23 (Wednesday)"]),
            ("週四開會", &["週四: today is 2026-12-24 (Thursday); the next one is 2026-12-31 (Thursday); the last one was 2026-12-17 (Thursday)"]),
        ]);
        check(date(2027, 1, 31), &[
            ("禮拜一", &["禮拜一: the coming one is 2027-02-01 (Monday); the last one was 2027-01-25 (Monday)"]),
            ("周日", &["周日: today is 2027-01-31 (Sunday); the next one is 2027-02-07 (Sunday); the last one was 2027-01-24 (Sunday)"]),
        ]);
        check(date(2026, 12, 28), &[
            ("SUNDAY", &["SUNDAY: the coming one is 2027-01-03 (Sunday); the last one was 2026-12-27 (Sunday)"]),
            ("星期一", &["星期一: today is 2026-12-28 (Monday); the next one is 2027-01-04 (Monday); the last one was 2026-12-21 (Monday)"]),
        ]);
    }

    /// Class D.
    #[test]
    fn a_week_or_a_weekend_is_a_range() {
        const WEEKS: &[(i64, &[&str])] = &[
            (0, &["this week", "今個星期", "呢個星期", "這個星期", "這星期", "本星期", "今個禮拜", "呢個禮拜", "這個禮拜", "本週", "本周", "今週", "這週"]),
            (1, &["next week", "下星期", "下個星期", "下禮拜", "下個禮拜", "下週", "下周"]),
            (2, &["the week after next", "下下星期", "下下個星期", "下下禮拜", "下下週", "下下周"]),
            (-1, &["last week", "上星期", "上個星期", "上禮拜", "上個禮拜", "上週", "上周"]),
        ];
        const WEEKENDS: &[(i64, &[&str])] = &[
            (0, &["this weekend", "今個週末", "呢個週末", "這個週末", "這週末", "本週末", "今個周末"]),
            (1, &["下週末", "下個週末", "下周末"]),
            (-1, &["last weekend", "上週末", "上個週末", "上周末"]),
        ];
        for today in todays() {
            for (table, first, last) in [(WEEKS, 0, 6), (WEEKENDS, 5, 6)] {
                for (weeks, phrases) in table {
                    for phrase in *phrases {
                        let day = |n: i64| shown(monday_of(today) + TimeDelta::days(weeks * 7 + n));
                        assert_eq!(lines(today, phrase), [format!("{phrase} = {} to {}", day(first), day(last))], "{phrase} on {today}");
                    }
                }
            }
        }
        check(date(2026, 12, 30), &[("this week", &["this week = 2026-12-28 (Monday) to 2027-01-03 (Sunday)"])]);
    }

    #[test]
    fn next_weekend_has_two_readings_until_the_weekend_comes() {
        let both = "next weekend = 2027-01-02 (Saturday) to 2027-01-03 (Sunday) if the user means the weekend of next week; 2026-12-26 (Saturday) to 2026-12-27 (Sunday) if the user means the nearest weekend";
        check(date(2026, 12, 21), &[("next weekend", &[both])]);
        check(date(2026, 12, 25), &[("next weekend", &[both])]);
        for weekend in [date(2026, 12, 26), date(2026, 12, 27)] {
            check(weekend, &[("next weekend", &["next weekend = 2027-01-02 (Saturday) to 2027-01-03 (Sunday)"])]);
        }
    }

    /// Class E, the months named by their distance from this one.
    #[test]
    fn a_day_of_this_next_or_last_month_is_one_date() {
        check(thursday(), &[
            ("下個月5號", &["下個月5號 = 2027-01-05 (Tuesday)"]),
            ("下個月廿五日", &["下個月廿五日 = 2027-01-25 (Monday)"]),
            ("下月31號", &["下月31號 = 2027-01-31 (Sunday)"]),
            ("下月五日", &["下月五日 = 2027-01-05 (Tuesday)"]),
            ("今個月28號", &["今個月28號 = 2026-12-28 (Monday)"]),
            ("呢個月三十一號", &["呢個月三十一號 = 2026-12-31 (Thursday)"]),
            ("這個月1號", &["這個月1號 = 2026-12-01 (Tuesday)"]),
            ("本月30日", &["本月30日 = 2026-12-30 (Wednesday)"]),
            ("上個月30號", &["上個月30號 = 2026-11-30 (Monday)"]),
            ("上月31日", &[]),
            ("the 5th of next month", &["the 5th of next month = 2027-01-05 (Tuesday)"]),
            ("5th of next month", &["5th of next month = 2027-01-05 (Tuesday)"]),
            ("next month on the 5th", &["next month on the 5th = 2027-01-05 (Tuesday)"]),
            ("the 28th of this month", &["the 28th of this month = 2026-12-28 (Monday)"]),
        ]);
        // February has no day 31.
        check(date(2027, 1, 31), &[
            ("下個月31號", &[]),
            ("the 31st of next month", &[]),
            ("next month on the 30th", &[]),
            ("下個月28號", &["下個月28號 = 2027-02-28 (Sunday)"]),
            ("上個月31號", &["上個月31號 = 2026-12-31 (Thursday)"]),
        ]);
        check(date(2028, 2, 29), &[
            ("今個月29號", &["今個月29號 = 2028-02-29 (Tuesday)"]),
            ("下個月29號", &["下個月29號 = 2028-03-29 (Wednesday)"]),
        ]);
    }

    #[test]
    fn a_month_or_the_end_of_one_is_counted_from_this_month() {
        check(thursday(), &[
            ("next month", &["next month = 2027-01-01 (Friday) to 2027-01-31 (Sunday)"]),
            ("this month", &["this month = 2026-12-01 (Tuesday) to 2026-12-31 (Thursday)"]),
            ("last month", &["last month = 2026-11-01 (Sunday) to 2026-11-30 (Monday)"]),
            ("end of the month", &["end of the month = 2026-12-31 (Thursday)"]),
            ("by the end of this month", &["end of this month = 2026-12-31 (Thursday)"]),
            ("end of next month", &["end of next month = 2027-01-31 (Sunday)"]),
            ("月底前", &["月底 = 2026-12-31 (Thursday)"]),
            ("月尾", &["月尾 = 2026-12-31 (Thursday)"]),
            ("今個月底", &["今個月底 = 2026-12-31 (Thursday)"]),
            ("本月底", &["本月底 = 2026-12-31 (Thursday)"]),
            ("下個月底", &["下個月底 = 2027-01-31 (Sunday)"]),
            ("下月底", &["下月底 = 2027-01-31 (Sunday)"]),
            ("下個月尾", &["下個月尾 = 2027-01-31 (Sunday)"]),
        ]);
        for (month, first, last) in [("下個月", (2027, 2, 1), (2027, 2, 28)), ("下月", (2027, 2, 1), (2027, 2, 28)), ("今個月", (2027, 1, 1), (2027, 1, 31)), ("呢個月", (2027, 1, 1), (2027, 1, 31)), ("這個月", (2027, 1, 1), (2027, 1, 31)), ("本月", (2027, 1, 1), (2027, 1, 31)), ("上個月", (2026, 12, 1), (2026, 12, 31)), ("上月", (2026, 12, 1), (2026, 12, 31))] {
            let day = |(y, m, d)| shown(date(y, m, d));
            assert_eq!(lines(date(2027, 1, 31), month), [format!("{month} = {} to {}", day(first), day(last))]);
        }
        check(date(2028, 2, 29), &[
            ("月底", &["月底 = 2028-02-29 (Tuesday)"]),
            ("this month", &["this month = 2028-02-01 (Tuesday) to 2028-02-29 (Tuesday)"]),
            ("end of next month", &["end of next month = 2028-03-31 (Friday)"]),
        ]);
    }

    #[test]
    fn a_day_and_month_without_a_year_gives_the_coming_one_and_the_last_one() {
        for phrase in ["31 December", "31st December", "31st of December", "the 31st of December", "December 31", "December 31st", "31 Dec", "Dec 31", "Dec. 31", "dec 31st", "12月31日", "12月31號", "十二月卅一日", "十二月三十一號"] {
            let expected = format!("{phrase}: the coming one is 2026-12-31 (Thursday); the last one was 2025-12-31 (Wednesday)");
            for today in [thursday(), date(2026, 12, 30)] {
                assert_eq!(lines(today, phrase), [expected.as_str()]);
            }
            assert_eq!(lines(date(2026, 12, 31), phrase), [format!("{phrase}: today is 2026-12-31 (Thursday); the next one is 2027-12-31 (Friday); the last one was 2025-12-31 (Wednesday)")]);
        }
        check(thursday(), &[
            ("the 5th of January", &["the 5th of January: the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-05 (Monday)"]),
            ("Sept. 3", &["Sept. 3: the coming one is 2027-09-03 (Friday); the last one was 2026-09-03 (Thursday)"]),
            ("9月3日", &["9月3日: the coming one is 2027-09-03 (Friday); the last one was 2026-09-03 (Thursday)"]),
            ("May 1", &["May 1: the coming one is 2027-05-01 (Saturday); the last one was 2026-05-01 (Friday)"]),
        ]);
        check(date(2027, 1, 31), &[("一月五號", &["一月五號: the coming one is 2028-01-05 (Wednesday); the last one was 2027-01-05 (Tuesday)"])]);
        for phrase in ["29 February", "Feb 29", "2月29日"] {
            assert_eq!(lines(date(2027, 3, 1), phrase), [format!("{phrase}: the coming one is 2028-02-29 (Tuesday); the last one was 2024-02-29 (Thursday)")]);
            assert_eq!(lines(date(2028, 2, 29), phrase), [format!("{phrase}: today is 2028-02-29 (Tuesday); the next one is 2032-02-29 (Sunday); the last one was 2024-02-29 (Thursday)")]);
        }
        // 2100 is not a leap year.
        check(date(2097, 1, 1), &[("29 February", &["29 February: the coming one is 2104-02-29 (Friday); the last one was 2096-02-29 (Wednesday)"])]);
        // Days no year has.
        for phrase in ["31 February", "February 30", "2月30日", "13月5日", "0月5日", "4月31號", "32 January"] {
            assert_eq!(lines(thursday(), phrase), [""; 0], "{phrase}");
        }
    }

    #[test]
    fn a_day_number_on_its_own_gives_the_coming_one_and_the_last_one() {
        check(thursday(), &[
            ("5號開會", &["5號: the coming one is 2027-01-05 (Tuesday); the last one was 2026-12-05 (Saturday)"]),
            ("二十八號", &["二十八號: the coming one is 2026-12-28 (Monday); the last one was 2026-11-28 (Saturday)"]),
            ("24號", &["24號: today is 2026-12-24 (Thursday); the next one is 2027-01-24 (Sunday); the last one was 2026-11-24 (Tuesday)"]),
            ("31號", &["31號: the coming one is 2026-12-31 (Thursday); the last one was 2026-10-31 (Saturday)"]),
            ("on the 5th", &["the 5th: the coming one is 2027-01-05 (Tuesday); the last one was 2026-12-05 (Saturday)"]),
            ("due by the 28th please", &["the 28th: the coming one is 2026-12-28 (Monday); the last one was 2026-11-28 (Saturday)"]),
            ("before the 24th", &["the 24th: today is 2026-12-24 (Thursday); the next one is 2027-01-24 (Sunday); the last one was 2026-11-24 (Tuesday)"]),
        ]);
        check(date(2027, 1, 31), &[
            ("31號", &["31號: today is 2027-01-31 (Sunday); the next one is 2027-03-31 (Wednesday); the last one was 2026-12-31 (Thursday)"]),
            ("30號", &["30號: the coming one is 2027-03-30 (Tuesday); the last one was 2027-01-30 (Saturday)"]),
        ]);
        check(date(2027, 3, 1), &[
            ("until the 29th", &["the 29th: the coming one is 2027-03-29 (Monday); the last one was 2027-01-29 (Friday)"]),
            ("1號", &["1號: today is 2027-03-01 (Monday); the next one is 2027-04-01 (Thursday); the last one was 2027-02-01 (Monday)"]),
        ]);
        for word in ["32號", "0號", "四十號", "三三號", "100號"] {
            assert_eq!(lines(thursday(), word), [""; 0], "{word}");
        }
        for after in ["風球", "波", "巴士", "線", "樓", "舖", "鋪", "室", "房", "碼", "車", "月台"] {
            assert_eq!(lines(thursday(), &format!("8號{after}")), [""; 0], "{after}");
        }
        for place in ["3號會議室開會", "3号会议室", "3號枱", "3號檯", "3號桌", "3號閘", "3号闸", "3號館", "3号馆", "3號廳", "3号厅", "3號倉", "3号仓", "3號出口", "3號入口"] {
            assert_eq!(lines(thursday(), &format!("喺{place}等")), [""; 0], "{place}");
        }
        // What follows the number only begins like a place.
        for day in ["3號會議改期", "3號機場接機", "3號門診", "3號館長到訪", "3號廳長到訪", "3號桌球比賽", "3號檯球比賽", "3號倉務盤點"] {
            assert_eq!(lines(thursday(), day), ["3號: the coming one is 2027-01-03 (Sunday); the last one was 2026-12-03 (Thursday)"], "{day}");
        }
        for after in ["floor", "time", "day", "week", "month", "year", "anniversary", "birthday", "page", "line", "row", "column", "item", "step", "place", "grade", "street", "avenue", "edition", "version", "attempt", "round", "quarter"] {
            assert_eq!(lines(thursday(), &format!("on the 5th {after}")), [""; 0], "{after}");
        }
    }

    /// Class F.
    #[test]
    fn a_weekday_counted_inside_a_month_is_that_day() {
        let january = "the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-06 (Tuesday)";
        for phrase in ["the first Tuesday of January", "first Tuesday in January", "1st Tuesday of Jan", "一月第一個星期二", "1月第一個星期二", "1月第一星期二"] {
            assert_eq!(lines(thursday(), phrase), [format!("{phrase}: {january}")]);
        }
        check(thursday(), &[
            ("last Monday of December", &["last Monday of December = 2026-12-28 (Monday)"]),
            ("last Mon of December", &["last Mon of December = 2026-12-28 (Monday)"]),
            ("12月最後一個星期一", &["12月最後一個星期一 = 2026-12-28 (Monday)"]),
            ("12月最後星期一", &["12月最後星期一 = 2026-12-28 (Monday)"]),
            ("the first Tuesday of next month", &["the first Tuesday of next month = 2027-01-05 (Tuesday)"]),
            ("last Friday of this month", &["last Friday of this month = 2026-12-25 (Friday)"]),
            ("下個月第一個星期二", &["下個月第一個星期二 = 2027-01-05 (Tuesday)"]),
            ("今個月最後一個星期五", &["今個月最後一個星期五 = 2026-12-25 (Friday)"]),
            ("本月最後一個星期五", &["本月最後一個星期五 = 2026-12-25 (Friday)"]),
            ("the fifth Friday of January", &["the fifth Friday of January: the coming one is 2027-01-29 (Friday); the last one was 2026-01-30 (Friday)"]),
            // No fifth Tuesday in this month, nor in either February.
            ("the fifth Monday of December", &[]),
            ("the fifth Tuesday of February", &[]),
            ("下個月第五個星期二", &[]),
        ]);
        check(date(2027, 1, 31), &[
            ("the second Monday of December", &["the second Monday of December: the coming one is 2027-12-13 (Monday); the last one was 2026-12-14 (Monday)"]),
            ("下個月第一個禮拜一", &["下個月第一個禮拜一 = 2027-02-01 (Monday)"]),
        ]);
        check(date(2028, 2, 29), &[
            ("the 5th Tuesday of this month", &["the 5th Tuesday of this month = 2028-02-29 (Tuesday)"]),
            ("二月第三個週三", &["二月第三個週三 = 2028-02-16 (Wednesday)"]),
            ("一月最後一個周日", &["一月最後一個周日: the coming one is 2029-01-28 (Sunday); the last one was 2028-01-30 (Sunday)"]),
        ]);
    }

    /// Class G.
    #[test]
    fn a_fixed_holiday_gives_the_coming_one_and_the_last_one() {
        const DAYS: &[(u32, u32, &[&str])] = &[
            (1, 1, &["New Year's Day", "New Year\u{2019}s Day", "new years day", "元旦", "元旦日"]),
            (2, 14, &["Valentine's Day", "Valentine\u{2019}s Day", "Valentines Day", "情人節"]),
            (12, 24, &["Christmas Eve", "平安夜"]),
            (12, 25, &["Christmas Day", "Christmas", "Xmas", "聖誕節", "聖誕"]),
            (12, 26, &["Boxing Day"]),
            (12, 31, &["New Year's Eve", "New Years Eve"]),
        ];
        for today in todays() {
            for (month, day, names) in DAYS {
                let on = |year| date(year, *month, *day);
                let year = today.year();
                let expected = if on(year) == today {
                    format!("today is {}; the next one is {}; the last one was {}", shown(today), shown(on(year + 1)), shown(on(year - 1)))
                } else {
                    let next = if on(year) > today { year } else { year + 1 };
                    format!("the coming one is {}; the last one was {}", shown(on(next)), shown(on(next - 1)))
                };
                for name in *names {
                    assert_eq!(lines(today, name), [format!("{name}: {expected}")], "{name} on {today}");
                }
            }
        }
        check(thursday(), &[("聖誕節", &["聖誕節: the coming one is 2026-12-25 (Friday); the last one was 2025-12-25 (Thursday)"])]);
    }

    #[test]
    fn text_without_a_date_to_count_gives_no_line() {
        for text in [
            "hello", "Mondays", "on Mondays", "5日前", "5天前", "3 days", "三日", "三個星期", "two weeks", "5 January 2027", "January 5, 2027", "5 Jan 2027", "Jan. 5th 2027", "2027年1月5日", "2027 年 1 月 5 日", "二零二七年一月五日",
            "2027-01-05", "may I ask", "I sat down", "the sun is out", "the 5th floor", "on the 5th floor", "5日", "十五日", "週末", "a month", "in 5 minutes", "1000日後", "0日後", "in 0 days", "in 1000 days",
            // The year is given, in numbers or in words.
            "明年1月5日", "今年12月31日", "出年元旦", "5 January next year", "Next year, on 5 January", "Christmas 2027", "New Year's Day, 2027", "the first Tuesday of January 2027", "2027年1月第一個星期二",
            // Only the weekday would be left of a date that has its year.
            "2027年1月5日星期二", "2027-01-05 (Tuesday)", "Tuesday, 5 January 2027",
        ] {
            assert_eq!(lines(thursday(), text), [""; 0], "{text}");
        }
    }

    /// Chinese has no spaces between words, so the characters around a match
    /// can make it another word, or another date.
    #[test]
    fn a_word_that_only_looks_like_a_date_gives_no_wrong_line() {
        let next_week = "下星期 = 2026-12-28 (Monday) to 2027-01-03 (Sunday)";
        let this_week = "今個星期 = 2026-12-21 (Monday) to 2026-12-27 (Sunday)";
        check(thursday(), &[
            ("最後日期", &[]),
            ("目前日期", &[]),
            ("請註明日期", &[]),
            ("搜尋日期", &[]),
            ("以後天氣", &[]),
            ("之後日子", &[]),
            ("大前日", &[]),
            ("大大後日", &[]),
            ("鋼琴晚會", &[]),
            ("所以後日可以", &["後日 = 2026-12-26 (Saturday)"]),
            ("聽日期中考試", &["聽日 = 2026-12-25 (Friday)"]),
            // 一齊, 一定, 天氣, 日程, 日本: the week, not a day of it.
            ("下星期一齊食飯", &[next_week]),
            ("下星期一定要交", &[next_week]),
            ("今個星期天氣點", &[this_week]),
            ("本週日程", &["本週 = 2026-12-21 (Monday) to 2026-12-27 (Sunday)"]),
            ("下星期日本公司嚟", &[next_week]),
            ("下星期一同 Alex 食飯", &["下星期一 = 2026-12-28 (Monday)"]),
            ("每週三次", &[]),
            ("一個星期三日", &[]),
            // 晚上, 網上, 加上 end before the weekday begins.
            ("今日晚上星期五", &["今日 = 2026-12-24 (Thursday)", "星期五: the coming one is 2026-12-25 (Friday); the last one was 2026-12-18 (Friday)"]),
            ("網上週會", &[]),
            ("可以下星期三開會嗎", &["下星期三 = 2026-12-30 (Wednesday)"]),
            // Further away than the words the table has.
            ("再下星期三", &[]),
            ("下下個月5號", &[]),
            ("上上星期", &[]),
            // A count, not a place in a month that is named.
            ("第一個星期二", &[]),
            ("兩個星期三", &[]),
            ("the first Monday", &[]),
            ("the second Friday of the month", &[]),
            ("the last Friday of the month", &[]),
            // Part of another number, or a label.
            ("一百三十日後", &[]),
            ("兩三日後", &[]),
            ("3.5日後", &[]),
            ("Q1日後再傾", &[]),
            ("第三日後", &[]),
            ("第5號", &[]),
            ("twenty-one days from now", &[]),
            ("twenty one days later", &[]),
            ("兩個月三日後", &[]),
            ("half a day later", &[]),
            ("once in a week", &[]),
            // Another calendar, another month's end, another holiday.
            ("農曆1月5日", &[]),
            ("3月底", &[]),
            ("每個月底", &[]),
            ("白色情人節", &[]),
            ("Good Friday", &[]),
            ("the last week of January", &[]),
            ("in the next month", &[]),
            ("the Friday after next", &[]),
            ("Friday week", &[]),
            // The weekday belongs to the week in front, or to its own sentence.
            ("下星期嘅星期五", &[next_week]),
            ("On Fri. Next week I am away", &[
                "Fri: the coming one is 2026-12-25 (Friday); the last one was 2026-12-18 (Friday)",
                "Next week = 2026-12-28 (Monday) to 2027-01-03 (Sunday)",
            ]),
            ("8:30 March 5", &["March 5: the coming one is 2027-03-05 (Friday); the last one was 2026-03-05 (Thursday)"]),
        ]);
    }

    /// 睇下 is a verb: 睇下下星期三 is "have a look at next Wednesday" as often
    /// as it is "look at the Wednesday after next".
    #[test]
    fn a_verb_ending_in_the_word_for_next_leaves_both_readings() {
        check(thursday(), &[
            ("幫我睇下下星期三有咩會", &["下下星期三 = 2026-12-30 (Wednesday) if the user means the Wednesday of next week; 2027-01-06 (Wednesday) if the user means the Wednesday of the week after next"]),
            ("check下下個禮拜五", &["下下個禮拜五 = 2027-01-01 (Friday) if the user means the Friday of next week; 2027-01-08 (Friday) if the user means the Friday of the week after next"]),
            ("睇下下星期", &["下下星期 = 2026-12-28 (Monday) to 2027-01-03 (Sunday) if the user means next week; 2027-01-04 (Monday) to 2027-01-10 (Sunday) if the user means the week after next"]),
            ("問下星期五得唔得", &["下星期五 = 2027-01-01 (Friday) if the user means the Friday of next week; 2026-12-25 (Friday) if the user means the nearest Friday"]),
            // The same day either way.
            ("睇下星期三得唔得", &["下星期三 = 2026-12-30 (Wednesday)"]),
            ("睇吓下星期五", &["下星期五 = 2027-01-01 (Friday)"]),
            ("約Alex下星期五", &["下星期五 = 2027-01-01 (Friday)"]),
        ]);
    }

    #[test]
    fn a_weekday_written_beside_its_date_gets_no_line_of_its_own() {
        let fifth = "the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-05 (Monday)";
        for (text, phrase) in [("1月5日（星期二）", "1月5日"), ("1月5號星期二", "1月5號"), ("Tuesday, 5 January", "5 January"), ("Tuesday January 5", "January 5"), ("5 January (Tuesday)", "5 January")] {
            assert_eq!(lines(thursday(), text), [format!("{phrase}: {fifth}")], "{text}");
        }
        check(thursday(), &[("Monday the 4th", &[]), ("星期二、5號", &[
            "星期二: the coming one is 2026-12-29 (Tuesday); the last one was 2026-12-22 (Tuesday)",
            "5號: the coming one is 2027-01-05 (Tuesday); the last one was 2026-12-05 (Saturday)",
        ])]);
    }

    /// 8號 in "3月5號至8號" is 8 March, not the next 8th; 每月5號 is every
    /// month's.
    #[test]
    fn a_day_number_that_belongs_to_a_named_month_is_not_on_its_own() {
        let fifth = "3月5號: the coming one is 2027-03-05 (Friday); the last one was 2026-03-05 (Thursday)";
        check(thursday(), &[
            ("3月5號至8號", &[fifth]),
            ("3月5號、6號同7號", &[fifth]),
            ("3月5、6號", &[]),
            ("每月5號", &[]),
            ("下個月5號至8號", &["下個月5號 = 2027-01-05 (Tuesday)"]),
            ("from the 5th March", &["5th March: the coming one is 2027-03-05 (Friday); the last one was 2026-03-05 (Thursday)"]),
            ("on the 5th of last month", &["last month = 2026-11-01 (Sunday) to 2026-11-30 (Monday)"]),
            ("on the 5th of the month", &["the 5th: the coming one is 2027-01-05 (Tuesday); the last one was 2026-12-05 (Saturday)"]),
            ("on the 5th of every month", &[]),
        ]);
    }

    #[test]
    fn of_two_phrases_that_overlap_the_first_then_the_longer_one_is_kept() {
        check(thursday(), &[
            ("下星期三", &["下星期三 = 2026-12-30 (Wednesday)"]),
            ("Friday next week", &["Friday next week = 2027-01-01 (Friday)"]),
            ("the day after tomorrow", &["the day after tomorrow = 2026-12-26 (Saturday)"]),
            ("a week from today", &["a week from today = 2026-12-31 (Thursday)"]),
            ("in 3 days from now", &["in 3 days = 2026-12-27 (Sunday)"]),
            ("下下星期三", &["下下星期三 = 2027-01-06 (Wednesday)"]),
            ("大後日", &["大後日 = 2026-12-27 (Sunday)"]),
            ("聽日後日都得", &["聽日 = 2026-12-25 (Friday)", "後日 = 2026-12-26 (Saturday)"]),
            ("1月5日後", &["1月5日: the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-05 (Monday)"]),
            ("on the 2nd Monday of January", &["the 2nd Monday of January: the coming one is 2027-01-11 (Monday); the last one was 2026-01-12 (Monday)"]),
        ]);
    }

    #[test]
    fn a_line_repeats_the_phrase_as_the_user_typed_it() {
        check(thursday(), &[
            ("后天见", &["后天 = 2026-12-26 (Saturday)"]),
            ("下个月5号", &["下个月5号 = 2027-01-05 (Tuesday)"]),
            ("下周三", &["下周三 = 2026-12-30 (Wednesday)"]),
            ("３日後", &["３日後 = 2026-12-27 (Sunday)"]),
            ("两个礼拜后", &["两个礼拜后 = 2027-01-07 (Thursday)"]),
            ("寻日", &["寻日 = 2026-12-23 (Wednesday)"]),
            ("听日", &["听日 = 2026-12-25 (Friday)"]),
            ("圣诞节", &["圣诞节: the coming one is 2026-12-25 (Friday); the last one was 2025-12-25 (Thursday)"]),
            ("这周", &["这周 = 2026-12-21 (Monday) to 2026-12-27 (Sunday)"]),
            ("１月５日", &["１月５日: the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-05 (Monday)"]),
            ("1 月 5 日", &["1 月 5 日: the coming one is 2027-01-05 (Tuesday); the last one was 2026-01-05 (Monday)"]),
            ("下個月 5 號", &["下個月 5 號 = 2027-01-05 (Tuesday)"]),
            ("NEXT  \t Monday", &["NEXT Monday = 2026-12-28 (Monday)"]),
            ("the day\n after\r\n tomorrow", &["the day after tomorrow = 2026-12-26 (Saturday)"]),
            ("聽日tomorrow下午", &["聽日 = 2026-12-25 (Friday)", "tomorrow = 2026-12-25 (Friday)"]),
        ]);
    }

    #[test]
    fn only_the_three_newest_messages_the_user_typed_are_read_newest_first() {
        let assistant = |text: &str| ("assistant".to_string(), text.to_string());
        let messages = [user("yesterday"), user("後日 and tomorrow"), assistant("next Monday"), user("hello"), user("today, Tomorrow, 聽日"), assistant("Christmas")];
        assert_eq!(lines_of(&messages, thursday()), [
            "today = 2026-12-24 (Thursday)",
            "Tomorrow = 2026-12-25 (Friday)",
            "聽日 = 2026-12-25 (Friday)",
            "後日 = 2026-12-26 (Saturday)",
        ]);
        assert_eq!(resolved_block(&[assistant("tomorrow")], 1, thursday()), None);
    }

    /// A session has no time limit: "tomorrow" in a message of yesterday's
    /// is not counted from today.
    #[test]
    fn only_the_messages_written_today_are_read() {
        let context = user("[CONTEXT] Calendar: dentist next Friday");
        let messages = [user("yesterday"), user("後日"), user("聽日"), user("hello"), context, user("today")];
        let today = "today = 2026-12-24 (Thursday)";
        let tomorrow = "聽日 = 2026-12-25 (Friday)";
        assert_eq!(resolved_block(&messages, 0, thursday()), None);
        assert_eq!(lines_when(&messages, 1, thursday()), [today]);
        // What the app put in is not one of them.
        assert_eq!(lines_when(&messages, 2, thursday()), [today]);
        assert_eq!(lines_when(&messages, 3, thursday()), [today, tomorrow]);
        assert_eq!(lines_when(&messages, 5, thursday()), [today, tomorrow], "three at most");
    }

    /// Chat puts the day's status and the notes it found in front of the
    /// conversation as messages of the user's. Their words are not read, and
    /// they are not among the newest three.
    #[test]
    fn a_message_the_app_put_in_for_the_user_is_not_read_or_counted() {
        let context = user("[CONTEXT] Calendar: dentist tomorrow | Tasks: rent due next Monday");
        let notes = user("[OBSIDIAN NOTES]\n- plan.md 後日 launch");
        assert_eq!(resolved_block(&[context.clone(), notes.clone()], 2, thursday()), None);
        assert_eq!(lines_of(&[user("聽日"), context, user("hello"), notes, user("yesterday")], thursday()), [
            "yesterday = 2026-12-23 (Wednesday)",
            "聽日 = 2026-12-25 (Friday)",
        ]);
        // Only at the very start: the user may write these words too.
        assert_eq!(lines(thursday(), "what is [CONTEXT] for tomorrow?"), ["tomorrow = 2026-12-25 (Friday)"]);
    }

    #[test]
    fn at_most_ten_phrases_are_listed() {
        let days: Vec<String> = (1..=15).map(|n| format!("in {n} days")).collect();
        let listed = lines_of(&[user("tomorrow"), user(&days.join(", "))], thursday());
        assert_eq!(listed.len(), 10);
        assert!(listed[0].starts_with("in 1 days = ") && listed[9].starts_with("in 10 days = "), "{listed:?}");
        // A phrase said again takes no place of its own.
        let again = format!("{}tomorrow and yesterday", "Tomorrow, ".repeat(20));
        assert_eq!(lines(thursday(), &again), ["Tomorrow = 2026-12-25 (Friday)", "yesterday = 2026-12-23 (Wednesday)"]);
    }

    #[test]
    fn only_the_first_2000_characters_of_a_message_are_read() {
        let after = |filler: usize| format!("{}聽日", "字".repeat(filler));
        assert_eq!(lines(thursday(), &after(1_998)), ["聽日 = 2026-12-25 (Friday)"], "characters are counted, not bytes");
        assert_eq!(lines(thursday(), &after(1_999)), [""; 0], "cut in the middle of the word");
        assert_eq!(lines(thursday(), &format!("{}tomorrow", " ".repeat(1_995))), [""; 0]);
    }

    #[test]
    fn hostile_text_neither_panics_nor_breaks_a_line() {
        let digits = "99999999999999999999日後";
        assert_eq!(lines(thursday(), digits), [""; 0]);
        assert_eq!(lines(thursday(), "\u{1F600}聽日\u{1F600}tomorrow\u{1F468}\u{200D}\u{1F469}"), ["聽日 = 2026-12-25 (Friday)", "tomorrow = 2026-12-25 (Friday)"]);
        assert_eq!(lines(thursday(), " \n\t\u{3000}\r\n "), [""; 0]);
        assert_eq!(lines(thursday(), ""), [""; 0]);
        let mut texts: Vec<String> = ["9", "十", "上", "下", "1號", "1月", "月", "星期", "下星期一齊", "the ", "last ", "in a ", "1 may ", "May 1 ", "\u{1F600}", "e\u{301}", "\n", "\u{0}", "第一個星期二", "3月5號至"].iter().map(|part| part.repeat(10_000 / part.chars().count())).collect();
        texts.push(format!("{}{digits}", "9".repeat(1_500)));
        texts.push("next\u{2028}Monday the\u{85}day\u{b}after\u{c}tomorrow".to_string());
        for text in &texts {
            for today in todays().into_iter().chain([NaiveDate::MIN, NaiveDate::MAX]) {
                if let Some(block) = resolved_block(&[user(text)], 1, today) {
                    assert!(block.lines().count() <= 11 && !block.chars().any(|c| c.is_control() && c != '\n'), "{block:?}");
                }
            }
        }
    }

    /// A turn marked as the user's own carries the block at the end of the
    /// part of the system prompt written for that request.
    #[test]
    fn a_typed_turns_request_ends_its_system_prompt_with_the_dates_of_the_users_words() {
        let db = crate::db::test_database();
        // The day the turn began on, not the clock when the request is built.
        let began = thursday();
        let request = |text: &str| TYPED_TODAY.sync_scope((1, began), || crate::ai::chat_request(&db, vec![user("how about 後日?"), user(text)], None));
        let block = resolved_block(&[user("book lunch tomorrow at 1pm")], 1, began).unwrap();
        let dynamic = request("book lunch tomorrow at 1pm").system.dynamic;
        assert!(dynamic.ends_with(&format!("\n{block}")), "{dynamic}");
        let plain = request("hello");
        assert!(!plain.system.dynamic.contains("Dates for the words in the user's messages"));
        assert_eq!(plain.messages, [user("how about 後日?"), user("hello")], "the messages are sent as they were");
        assert!(!plain.system.cacheable.contains("Dates for the words"));
    }

    /// A prompt the app wrote is sent with the system prompt as it was before
    /// this module, word for word.
    #[test]
    fn a_request_not_marked_as_typed_keeps_its_system_prompt_as_it_was() {
        let db = crate::db::test_database();
        let as_before = || crate::ai::provider::SystemPrompt::for_request(&db).joined();
        let request = || crate::ai::chat_request(&db, vec![user("Here is the inbox: lunch tomorrow, 後日 review")], None).system.joined();
        for sent in [&request as &dyn Fn() -> String, &|| TYPED_TODAY.sync_scope((0, thursday()), request)] {
            // The clock in the prompt may move on while the request is built.
            let (before, sent, after) = (as_before(), sent(), as_before());
            assert!(sent == before || sent == after, "{sent}");
        }
    }

    /// The mark is seen from the router's own path to the provider: it is a
    /// task-local, so a spawn on the way would lose it. Spoken turns are
    /// wrapped as here, outside `voice_turn`.
    #[tokio::test]
    async fn the_mark_around_a_turn_reaches_the_request_the_provider_gets() {
        use crate::ai::wire_tests::{point_at, run_turn, serve, Reply};
        let db = crate::db::test_database();
        let mut router = crate::ai::AiRouter::new("gemini_primary");
        router.set_claude_key("sk-ant-fixture-not-real");
        let entry = crate::ai::ProviderChainEntry { position: 0, provider_type: "claude".into(), endpoint_id: None, model_id: None, enabled: true, base_url: None };
        for typed_today in [1, 0] {
            // What was asked is read, so the answer may be a refusal.
            let server = serve(vec![Reply::json(400, serde_json::json!({}))]).await;
            let _base = point_at(&server.base);
            let turn = run_turn(&router, entry.clone(), &[("user", "Lunch tomorrow at 1pm")], &db, crate::ai::Workload::Tools, false);
            TYPED_TODAY.scope((typed_today, thursday()), crate::ai::jarvis_proxy::voice_turn(turn)).await;
            let system = server.seen()[0].body["system"].to_string();
            assert!(system.contains("JARVIS"), "{system}");
            assert_eq!(system.contains("Dates for the words in the user's messages"), typed_today > 0, "{system}");
        }
    }

    /// For comparing this module with another resolver: reads the cases in
    /// the file JARVIS_DATES_CASES (the date, then the user messages of that
    /// day oldest first, separated by tabs; `\n` in a message is a line
    /// break) and writes one JSON object for each to JARVIS_DATES_OUT.
    #[test]
    #[ignore]
    fn dump_for_cross_check() {
        let (Ok(cases), Ok(out)) = (std::env::var("JARVIS_DATES_CASES"), std::env::var("JARVIS_DATES_OUT")) else { return };
        let mut dumped = String::new();
        for case in std::fs::read_to_string(cases).unwrap().lines() {
            let mut fields = case.split('\t');
            let today = fields.next().unwrap();
            let messages: Vec<String> = fields.map(|message| message.replace("\\n", "\n")).collect();
            let typed: Vec<_> = messages.iter().map(|message| user(message)).collect();
            let block = resolved_block(&typed, typed.len(), today.parse().unwrap());
            dumped.push_str(&format!("{}\n", serde_json::json!({"today": today, "messages": messages, "block": block})));
        }
        std::fs::write(out, dumped).unwrap();
    }
}
