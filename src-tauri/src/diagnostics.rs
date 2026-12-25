//! Local diagnostics: one log file on this Mac.
//!
//! The released app used to keep no trace of what went wrong. `env_logger`
//! writes to stderr, which a packaged .app discards, and at its default level
//! it drops every warning before that. A panic left nothing either. Someone
//! reporting a problem could send the version number and nothing else.
//!
//! [`start`] keeps `env_logger` as it was for a developer's terminal (stderr,
//! `RUST_LOG`) and adds a file in the standard macOS place for this app's
//! logs, `~/Library/Logs/com.jarvis.app/jarvis.log`. It holds this crate's
//! warnings and errors, the few lifecycle lines logged at info with the
//! [`LIFECYCLE`] target, and panics. It never passes [`MAX_BYTES`], with one
//! older file kept beside it.
//!
//! The file never leaves this Mac: nothing in JARVIS reads it back, uploads
//! it or attaches it. Report a problem tells the user where it is.
//!
//! What a line may hold (Google Limited Use applies): codes, categories,
//! counts, durations, versions and kinds of error. Never the content of mail,
//! calendar events, chat, memories or files, never an email address, a token
//! or a key. The call sites are held to that, with [`error_kind`] for an
//! error whose text cannot be trusted. [`scrub`] is the second line, for the
//! line nobody reviewed: every line passes through it on its way to the file.

use std::any::Any;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use log::{Level, LevelFilter, Log, Metadata, Record};
use regex::{Captures, Regex};

/// Target of the info lines that go to the file:
/// `log::info!(target: diagnostics::LIFECYCLE, ...)`. Every other info line
/// stays out of it.
pub const LIFECYCLE: &str = "jarvis::lifecycle";

/// Under the home folder. `Library/Logs/<identifier>`, with the `identifier`
/// of tauri.conf.json, is where macOS apps keep their logs and what Tauri's
/// `app_log_dir` resolves to.
#[cfg_attr(feature = "native-qa", allow(dead_code))]
const LOG_FOLDER: &str = "Library/Logs/com.jarvis.app";
const FILE_NAME: &str = "jarvis.log";
const OLDER_FILE_NAME: &str = "jarvis.log.1";
/// The limit of each of the two files.
const MAX_BYTES: u64 = 1024 * 1024;
const MAX_LINE_CHARS: usize = 600;
const MAX_PANIC_CHARS: usize = 200;

/// Replaces `env_logger::init()`: the same terminal output, and the file, the
/// panic record and the first lifecycle line with it.
pub fn start() {
    install(log_directory());
}

fn install(directory: Option<PathBuf>) {
    let terminal = env_logger::Builder::from_default_env().build();
    // Lifecycle lines are logged at info, so info has to reach this logger
    // also when the terminal shows errors only, which is its default.
    let level = terminal.filter().max(LevelFilter::Info);
    let file = directory.map(|directory| LogFile::new(directory, MAX_BYTES));
    if log::set_boxed_logger(Box::new(Diagnostics { terminal, file })).is_ok() {
        log::set_max_level(level);
    }
    record_panics();
    log::info!(
        target: LIFECYCLE,
        "JARVIS {} starting on macOS {} ({})",
        env!("CARGO_PKG_VERSION"),
        sysinfo::System::os_version().unwrap_or_else(|| "unknown".to_string()),
        std::env::consts::ARCH
    );
}

/// For "Delete all JARVIS data on this Mac": the log and its older file.
pub fn delete_log() {
    if let Some(directory) = log_directory() {
        LogFile::new(directory, MAX_BYTES).delete();
    }
}

/// A QA build keeps everything in its own temporary folder, the log included.
fn log_directory() -> Option<PathBuf> {
    #[cfg(feature = "native-qa")]
    {
        crate::native_qa::directory().ok().map(|directory| directory.join("logs"))
    }
    #[cfg(not(feature = "native-qa"))]
    {
        dirs::home_dir().map(|home| home.join(LOG_FOLDER))
    }
}

struct Diagnostics {
    terminal: env_logger::Logger,
    file: Option<LogFile>,
}

impl Log for Diagnostics {
    fn enabled(&self, metadata: &Metadata) -> bool {
        self.terminal.enabled(metadata) || (self.file.is_some() && goes_to_file(metadata))
    }

    fn log(&self, record: &Record) {
        // env_logger applies its own filter.
        self.terminal.log(record);
        let Some(file) = &self.file else { return };
        if goes_to_file(record.metadata()) {
            let when = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z").to_string();
            // A failed write is not reported: the log must never be the
            // reason JARVIS stops, and there is nowhere left to say it.
            let _ = file.append(&line(&when, record.level(), record.target(), &record.args().to_string()));
        }
    }

    fn flush(&self) {
        self.terminal.flush();
    }
}

/// This crate's warnings and errors, and the lifecycle lines. Nothing from a
/// dependency: nobody has read what its lines can hold.
fn goes_to_file(metadata: &Metadata) -> bool {
    let target = metadata.target();
    if target == LIFECYCLE {
        return metadata.level() <= Level::Info;
    }
    let this_crate = module_path!().split("::").next().unwrap_or_default();
    metadata.level() <= Level::Warn && target.strip_prefix(this_crate).is_some_and(|rest| rest.is_empty() || rest.starts_with("::"))
}

/// One record as one line of the file: the message after [`scrub`], on one
/// line and with a limit on its length.
fn line(when: &str, level: Level, target: &str, message: &str) -> String {
    let message = scrub(message).replace(['\n', '\r'], " ");
    format!("{when} {level} {target}: {}", limit(&message, MAX_LINE_CHARS))
}

fn limit(text: &str, chars: usize) -> String {
    match text.char_indices().nth(chars) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

/// The log and the one older file kept beside it.
struct LogFile {
    directory: PathBuf,
    max_bytes: u64,
    /// The size check, the change of file and the write belong together.
    writing: Mutex<()>,
}

impl LogFile {
    fn new(directory: PathBuf, max_bytes: u64) -> Self {
        LogFile { directory, max_bytes, writing: Mutex::new(()) }
    }

    /// Appends one line. A line that would take the file past its limit
    /// starts a new file, and the file before it becomes the older one,
    /// replacing the older one there was: two files at most, each within the
    /// limit.
    ///
    /// The file is opened for each line. Lines are rare, and this way the
    /// limit holds when a second copy of JARVIS writes to the same file, and
    /// a file the user deleted comes back.
    fn append(&self, line: &str) -> std::io::Result<()> {
        let bytes = line.len() as u64 + 1;
        if bytes > self.max_bytes {
            return Ok(());
        }
        let _one_at_a_time = self.writing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        std::fs::create_dir_all(&self.directory)?;
        let path = self.directory.join(FILE_NAME);
        if std::fs::metadata(&path).map(|file| file.len()).unwrap_or(0) + bytes > self.max_bytes {
            std::fs::rename(&path, self.directory.join(OLDER_FILE_NAME))?;
        }
        // Readable by this user only.
        let mut file = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&path)?;
        // One write, so two writers cannot cut into each other's lines.
        file.write_all(format!("{line}\n").as_bytes())
    }

    /// The two files, and the folder when nothing else is in it.
    fn delete(&self) {
        let _one_at_a_time = self.writing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = std::fs::remove_file(self.directory.join(FILE_NAME));
        let _ = std::fs::remove_file(self.directory.join(OLDER_FILE_NAME));
        let _ = std::fs::remove_dir(&self.directory);
    }
}

/// What a log line may say about an error whose text can quote a server's
/// reply or the user's own data: one word for its kind, with the HTTP status
/// when the error names one. Never the text.
pub fn error_kind(error: &str) -> String {
    static STATUS: OnceLock<Regex> = OnceLock::new();
    let lower = error.to_lowercase();
    let has = |marks: &[&str]| marks.iter().any(|mark| lower.contains(mark));
    if has(&["unauthorized", "revoked", "invalid_grant"]) {
        return "auth".to_string();
    }
    // "Gmail API error: 403 Forbidden", "Gmail draft failed (403 ...",
    // "GET /me returned 500", "Google revocation returned HTTP 400".
    let status = STATUS.get_or_init(|| Regex::new(r"(?i)\b(?:error|failed|returned|http|status)\b\W{0,3}([1-5][0-9]{2})\b").expect("a valid pattern"));
    if let Some(found) = status.captures(error) {
        return format!("http_{}", &found[1]);
    }
    let kind = if has(&["timed out", "timeout"]) {
        "timeout"
    } else if has(&["error sending request", "connection refused", "dns error", "could not reach", "offline"]) {
        "network"
    } else if has(&["database", "sqlite", "constraint"]) {
        "database"
    } else if has(&["keychain"]) {
        "keychain"
    } else {
        "other"
    };
    kind.to_string()
}

/// The lifecycle word for how an account sign-in ended. Never the error's
/// text: the hosted page's account of a refusal can name the account.
pub fn sign_in_outcome<T>(outcome: &Result<T, crate::auth::cognito::AccountError>) -> String {
    use crate::auth::cognito::{AccountError, SIGN_IN_CANCELLED};
    match outcome {
        Ok(_) => "signed in".to_string(),
        Err(AccountError::NotConfigured) => "accounts not configured".to_string(),
        Err(AccountError::NotSignedIn) => "ended by a sign-out".to_string(),
        Err(AccountError::Failed(why)) if why == SIGN_IN_CANCELLED => "cancelled or timed out".to_string(),
        Err(AccountError::Failed(why)) if why.starts_with("Sign-in did not complete") => "refused".to_string(),
        Err(AccountError::Failed(why)) => format!("failed ({})", error_kind(why)),
    }
}

/// Takes out of a line what must not be kept even when a call site slips:
/// a link is cut down to its site (its path and query can carry an address,
/// an id or a search), an email address, a token or key, the user's home
/// folder (it holds their name), and any long run of letters and digits with
/// a digit in it (a message id, an account number, a key of an unknown shape).
///
/// It cannot recognise the words of a mail or a chat. Those are kept out
/// where the line is written.
pub(crate) fn scrub(text: &str) -> String {
    static RULES: OnceLock<[Regex; 5]> = OnceLock::new();
    let [link, email, secret, home, long_run] = RULES.get_or_init(|| {
        [
            r#"([A-Za-z][A-Za-z0-9+.\-]*://)([^\s"'<>()]+)"#,
            r"[A-Za-z0-9._%+\-]+(?:@|%40)[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+",
            r"(?i:\bbearer\s+)[A-Za-z0-9._\-/+=]{8,}|\b(?:sk-|AIza|ya29\.|eyJ|gh[pousr]_|github_pat_|xox[a-z]-|ntn_|secret_)[A-Za-z0-9._\-/+=]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{12,}|\b(?:1//|4/0)[A-Za-z0-9_\-]{16,}",
            r#"/Users/[^/\s"']+"#,
            r"[A-Za-z0-9_]{16,}",
        ]
        .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
    });
    let text = link.replace_all(text, |found: &Captures| {
        let rest = &found[2];
        let site = rest.split(['/', '?', '#']).next().unwrap_or_default();
        let host = site.rsplit('@').next().unwrap_or_default();
        format!("{}{host}{}", &found[1], if site.len() < rest.len() { "/…" } else { "" })
    });
    let text = email.replace_all(&text, "<email>");
    let text = secret.replace_all(&text, "<redacted>");
    let text = home.replace_all(&text, "~");
    let text = long_run.replace_all(&text, |found: &Captures| {
        let run = &found[0];
        // A long name in the code has no digit: "wallpaper_mode_enabled".
        if run.contains(|c: char| c.is_ascii_digit()) { "<id>".to_string() } else { run.to_string() }
    });
    text.into_owned()
}

/// Every panic is written to the log, then handled as before.
fn record_panics() {
    let earlier = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info.location().map(|place| (place.file(), place.line(), place.column()));
        log::error!("{}", panic_line(std::thread::current().name(), place, info.payload()));
        earlier(info);
    }));
}

/// What is kept of a panic: the thread, the place in the code and the message.
fn panic_line(thread: Option<&str>, place: Option<(&str, u32, u32)>, payload: &(dyn Any + Send)) -> String {
    let place = place.map(|(file, line, column)| format!("{file}:{line}:{column}")).unwrap_or_else(|| "an unknown place".to_string());
    format!("panic on thread '{}' at {place}: {}", thread.unwrap_or("unnamed"), panic_message(payload))
}

/// A message written in the source is kept whole. One built while running
/// goes through [`without_quoted_text`] and is cut short.
fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(written) = payload.downcast_ref::<&'static str>() {
        return (*written).to_string();
    }
    match payload.downcast_ref::<String>() {
        Some(built) => limit(&without_quoted_text(built), MAX_PANIC_CHARS),
        None => "no message".to_string(),
    }
}

/// A panic message built while running can quote what the code was working
/// on: cutting a string in the middle of a character panics with that string
/// in the message, and a failed `unwrap` prints the error it held. Rust
/// writes such values between quotes, and a list of bytes between square
/// brackets, so what is between those is dropped and the words around it,
/// which say what kind of failure it was, stay.
fn without_quoted_text(message: &str) -> String {
    // Rust's own names, which it also writes between backticks.
    const KEPT: &[&str] = &["Result::unwrap()", "Err", "Option::unwrap()", "None", "Result::unwrap_err()", "Ok", "left == right", "left != right"];
    let mut kept = String::new();
    let mut rest = message;
    // Once a single quote has no closing one, none after it has: the rest is
    // read once, however many apostrophes it holds. This runs in the panic
    // hook, where a long message must not hold the app up.
    let mut apostrophes_only = false;
    while let Some(at) = rest.find(['`', '"', '\'', '[']) {
        let quote = rest.as_bytes()[at] as char;
        let after = &rest[at + 1..];
        let opens = quote != '\'' || !(apostrophes_only || rest[..at].chars().next_back().is_some_and(char::is_alphanumeric));
        kept.push_str(&rest[..at]);
        kept.push(quote);
        // Rust escapes neither a backtick nor a bracket in the text it
        // quotes, so an inner one looks like the end. The last one is taken,
        // which can only drop more; one of Rust's own names ends at the first.
        let end = match quote {
            _ if !opens => None,
            '`' => after.find('`').filter(|&end| KEPT.contains(&&after[..end])).or_else(|| after.rfind('`')),
            '[' => after.rfind(']'),
            _ => closing(quote, after),
        };
        match end {
            Some(end) => {
                let inside = &after[..end];
                kept.push_str(if quote == '`' && KEPT.contains(&inside) { inside } else { "…" });
                kept.push(if quote == '[' { ']' } else { quote });
                rest = &after[end + 1..];
            }
            // An apostrophe.
            None if quote == '\'' => {
                apostrophes_only |= opens;
                rest = after;
            }
            // Never closed: all that follows could be the value.
            None => {
                kept.push('…');
                return kept;
            }
        }
    }
    kept.push_str(rest);
    kept
}

/// Where the text that starts at `after`, in single or double quotes, ends,
/// if it does.
fn closing(quote: char, after: &str) -> Option<usize> {
    let mut escaped = false;
    for (at, c) in after.char_indices() {
        let followed_by_a_letter = after[at + c.len_utf8()..].chars().next().is_some_and(char::is_alphanumeric);
        match quote {
            '"' if c == '"' && !escaped => return Some(at),
            '\'' if c == '\'' && !followed_by_a_letter => return Some(at),
            _ => escaped = quote == '"' && c == '\\' && !escaped,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of its own under the system's temporary folder, emptied first.
    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("jarvis-diagnostics-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        folder
    }

    fn logger(directory: PathBuf) -> Diagnostics {
        let terminal = env_logger::Builder::new().filter_level(LevelFilter::Off).build();
        Diagnostics { terminal, file: Some(LogFile::new(directory, MAX_BYTES)) }
    }

    fn send(logger: &Diagnostics, level: Level, target: &str, message: &str) {
        logger.log(&Record::builder().level(level).target(target).args(format_args!("{message}")).build());
    }

    fn lines(directory: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(directory.join(FILE_NAME)).unwrap_or_default().lines().map(str::to_string).collect()
    }

    /// The released app kept nothing: warnings were dropped at the default
    /// level and errors went to a stderr that a packaged .app discards.
    #[test]
    fn warnings_errors_and_lifecycle_lines_are_kept_and_nothing_else() {
        let directory = folder("kept");
        let logger = logger(directory.clone());
        send(&logger, Level::Error, "jarvis_lib::scheduler", "Scheduler start failed");
        send(&logger, Level::Warn, "jarvis_lib::ai", "Gemini failed (RateLimited): HTTP 429");
        send(&logger, Level::Info, "jarvis_lib::scheduler::engine", "Job 4 completed (31 bytes)");
        send(&logger, Level::Debug, "jarvis_lib::voice", "Wake word check");
        send(&logger, Level::Info, LIFECYCLE, "update check: up to date");
        send(&logger, Level::Debug, LIFECYCLE, "not a lifecycle line");
        // A dependency's lines have not been read by anyone.
        send(&logger, Level::Error, "tao::platform_impl", "something of the user's");
        send(&logger, Level::Warn, "jarvis_library", "another crate with a similar name");

        let kept = lines(&directory);
        assert_eq!(kept.len(), 3, "{kept:?}");
        assert!(kept[0].ends_with(" ERROR jarvis_lib::scheduler: Scheduler start failed"), "{kept:?}");
        assert!(kept[1].ends_with(" WARN jarvis_lib::ai: Gemini failed (RateLimited): HTTP 429"), "{kept:?}");
        assert!(kept[2].ends_with(" INFO jarvis::lifecycle: update check: up to date"), "{kept:?}");
        // When it happened, with the time zone: "2026-12-24T09:30:00+08:00".
        let when = kept[0].split(' ').next().unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(when).is_ok(), "{when}");

        for (level, target) in [(Level::Warn, "jarvis_lib::db"), (Level::Info, LIFECYCLE)] {
            assert!(logger.enabled(&Metadata::builder().level(level).target(target).build()), "{target}");
        }
        assert!(!logger.enabled(&Metadata::builder().level(Level::Info).target("jarvis_lib::db").build()));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn the_file_never_passes_its_limit_and_one_older_file_is_kept() {
        let directory = folder("limit");
        let file = LogFile::new(directory.clone(), 200);
        for n in 0..40 {
            file.append(&format!("line {n:02} {}", "x".repeat(30))).unwrap();
            for name in [FILE_NAME, OLDER_FILE_NAME] {
                let size = std::fs::metadata(directory.join(name)).map(|f| f.len()).unwrap_or(0);
                assert!(size <= 200, "{name} is {size} bytes after line {n}");
            }
        }
        let mut names: Vec<String> = std::fs::read_dir(&directory).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, [FILE_NAME, OLDER_FILE_NAME], "two files, never more");
        // The newest lines are in the log, the ones before them in the older file.
        let newest = lines(&directory);
        assert!(newest.last().unwrap().starts_with("line 39 "), "{newest:?}");
        let older = std::fs::read_to_string(directory.join(OLDER_FILE_NAME)).unwrap();
        let first_kept: usize = newest[0][5..7].parse().unwrap();
        assert!(older.lines().last().unwrap().starts_with(&format!("line {:02} ", first_kept - 1)), "{older}");
        // A line longer than the limit is left out rather than break it.
        file.append(&"y".repeat(300)).unwrap();
        assert_eq!(lines(&directory), newest);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn the_file_is_for_this_user_only_and_comes_back_after_being_deleted() {
        use std::os::unix::fs::PermissionsExt;
        let directory = folder("mode");
        let file = LogFile::new(directory.clone(), MAX_BYTES);
        file.append("first").unwrap();
        let mode = std::fs::metadata(directory.join(FILE_NAME)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);

        // "Delete all JARVIS data on this Mac" takes the log with it.
        file.append(&"z".repeat(MAX_BYTES as usize - 3)).unwrap();
        assert!(directory.join(OLDER_FILE_NAME).is_file());
        file.delete();
        assert!(!directory.exists(), "both files and the folder are gone");

        file.append("after").unwrap();
        assert_eq!(lines(&directory), ["after"]);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_record_is_one_line_with_a_limit() {
        let long = "word ".repeat(400);
        let written = line("2026-12-24T09:30:00+08:00", Level::Warn, "jarvis_lib::x", &format!("first\nsecond\r\n{long}"));
        assert!(!written.contains('\n') && !written.contains('\r'));
        assert!(written.starts_with("2026-12-24T09:30:00+08:00 WARN jarvis_lib::x: first second"), "{written}");
        assert!(written.ends_with('…'));
        assert!(written.chars().count() < MAX_LINE_CHARS + 60, "{}", written.chars().count());
        // Cut between characters, never inside one.
        assert_eq!(limit("你好嗎", 2), "你好…");
        assert_eq!(limit("你好", 2), "你好");
    }

    #[test]
    fn the_log_is_in_the_standard_place_for_this_app() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json is valid JSON");
        assert_eq!(LOG_FOLDER, format!("Library/Logs/{}", conf["identifier"].as_str().expect("an identifier")));
        #[cfg(not(feature = "native-qa"))]
        assert!(log_directory().expect("a home folder").ends_with(LOG_FOLDER));
        // Report a problem tells the user this path.
        let report = include_str!("../../src/lib/reportProblem.ts");
        assert!(report.contains(&format!("'~/{LOG_FOLDER}/{FILE_NAME}'")), "reportProblem.ts must name the log file");
    }

    /// The second line of defence, for a line nobody reviewed.
    #[test]
    fn a_line_loses_links_addresses_keys_ids_and_the_home_folder() {
        for (written, kept) in [
            // reqwest names the address it could not reach, query included.
            (
                "error sending request for url (https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from%3Akenny%40example.com+invoice)",
                "error sending request for url (https://gmail.googleapis.com/…)",
            ),
            ("Launcher \"open\" \"obsidian://open?vault=Work&file=Salary%20review\" failed", "Launcher \"open\" \"obsidian://open/…\" failed"),
            ("https://user:hunter2@example.com/path", "https://example.com/…"),
            ("callback http://127.0.0.1:9004", "callback http://127.0.0.1:9004"),
            ("mailbox Kenny.Chan+work@example.co.uk refused", "mailbox <email> refused"),
            ("calendars/kenny%40example.com/events", "calendars/<email>/events"),
            ("Authorization: Bearer abc.def-ghi_jkl", "Authorization: <redacted>"),
            ("key sk-proj-Abc123_def456-ghi789", "key <redacted>"),
            ("AIzaSyA-fixture_not_real_1234567890abcdef", "<redacted>"),
            ("token ya29.a0AfB_byC-fixture", "token <redacted>"),
            // Google's refresh tokens and sign-in codes.
            ("refresh 1//0gFixture-not_real-12345 kept", "refresh <redacted> kept"),
            ("code 4/0AfixtureNot-real_12345 kept", "code <redacted> kept"),
            ("Could not restrict \"/Users/kennychan/Library/Application Support/jarvis\"", "Could not restrict \"~/Library/Application Support/jarvis\""),
            ("Failed to fetch message 18c2f4a5b6d7e8f9: http_403", "Failed to fetch message <id>: http_403"),
            ("event 4k2j9d8s7a6f5g4h3j2k1l0m9n_20261224T010000Z not removed", "event <id> not removed"),
            ("draft r-7594837261047382910 of account 108204268033311374519", "draft r-<id> of account <id>"),
        ] {
            assert_eq!(scrub(written), kept);
        }
        // What a line is for stays readable.
        for kept in [
            "Gemini 3.7 Flash (Google Gemini) failed (RateLimited): HTTP 429, RESOURCE_EXHAUSTED (gemini, 812 ms)",
            "registry: bedrock model us.anthropic.claude-sonnet-4-5-20250929-v1:0 is disabled; request not sent (background)",
            "Job 4 (mail_workspace_sync) ended failed (http_403, 27 bytes)",
            "JARVIS 1.0.2 starting on macOS 26.2 (aarch64)",
            "Keep awake: IOPMAssertionRelease returned 0xe00002c2",
            "panic on thread 'tokio-runtime-worker' at src/ai/openai_responses.rs:110:9: index out of bounds",
        ] {
            assert_eq!(scrub(kept), kept);
        }
    }

    #[test]
    fn an_error_is_logged_as_its_kind() {
        for (error, kind) in [
            ("UNAUTHORIZED", "auth"),
            (crate::auth::google::REVOKED, "auth"),
            ("Token refresh failed: invalid_grant", "auth"),
            ("Gmail API error: 403 Forbidden: {\"error\":{\"message\":\"MARKER for kenny@example.com\"}}", "http_403"),
            ("Calendar API error: 500 Internal Server Error", "http_500"),
            ("Gmail draft failed (429 Too Many Requests): MARKER", "http_429"),
            ("GET /me returned 502 Bad Gateway", "http_502"),
            ("Google revocation returned HTTP 400", "http_400"),
            ("Gmail list error: error sending request for url (https://gmail.googleapis.com/x)", "network"),
            ("Token refresh timed out after 30 s", "timeout"),
            ("database is locked", "database"),
            ("keychain get: The specified item could not be found", "keychain"),
            ("MARKER@example.com: the mailbox refused the sign-in", "other"),
            ("3 of 20 messages could not be fetched and are missing from this sync: MARKER", "other"),
        ] {
            let logged = error_kind(error);
            assert_eq!(logged, kind, "{error}");
            assert!(!logged.contains("MARKER"));
        }
    }

    #[test]
    fn a_sign_in_is_logged_as_how_it_ended() {
        use crate::auth::cognito::{AccountError, SIGN_IN_CANCELLED};
        let failed = |why: &str| -> Result<(), AccountError> { Err(AccountError::Failed(why.to_string())) };
        assert_eq!(sign_in_outcome(&Ok::<_, AccountError>(())), "signed in");
        assert_eq!(sign_in_outcome(&failed(SIGN_IN_CANCELLED)), "cancelled or timed out");
        assert_eq!(sign_in_outcome(&failed("Sign-in did not complete: MARKER kenny@example.com is not allowed")), "refused");
        assert_eq!(sign_in_outcome(&failed("Token exchange failed: error sending request for url (https://x.example/oauth2/token)")), "failed (network)");
        assert_eq!(sign_in_outcome(&failed("Could not open the browser: MARKER")), "failed (other)");
        assert_eq!(sign_in_outcome(&Err::<(), _>(AccountError::NotConfigured)), "accounts not configured");
        assert_eq!(sign_in_outcome(&Err::<(), _>(AccountError::NotSignedIn)), "ended by a sign-out");
    }

    /// The payload of a real panic, as the hook receives it.
    fn panic_of(fails: impl FnOnce() + std::panic::UnwindSafe) -> Box<dyn Any + Send> {
        std::panic::catch_unwind(fails).expect_err("it panics")
    }

    /// A panic used to leave nothing behind. Its message can quote what the
    /// code was working on, so that part is not kept.
    #[test]
    fn a_panic_is_recorded_with_its_thread_place_and_message_but_not_the_data() {
        let written: Box<dyn Any + Send> = Box::new("error while running JARVIS");
        assert_eq!(
            panic_line(Some("main"), Some(("src/lib.rs", 613, 10)), written.as_ref()),
            "panic on thread 'main' at src/lib.rs:613:10: error while running JARVIS"
        );
        let unknown: Box<dyn Any + Send> = Box::new(7_u8);
        assert_eq!(panic_line(None, None, unknown.as_ref()), "panic on thread 'unnamed' at an unknown place: no message");

        // Cutting a string inside a character: Rust quotes the string.
        let subject = String::from("發票 MARKER 已逾期");
        let sliced = panic_message(panic_of(move || drop(subject[1..].to_string())).as_ref());
        assert!(sliced.contains("is not a char boundary"), "{sliced}");
        assert!(!sliced.contains("MARKER") && !sliced.contains('發') && !sliced.contains('票'), "{sliced}");

        // A failed unwrap prints the error it held.
        let held: Result<(), String> = Err("Gmail API error: 403: MARKER kenny@example.com".to_string());
        let unwrapped = panic_message(panic_of(move || held.unwrap()).as_ref());
        assert_eq!(unwrapped, "called `Result::unwrap()` on an `Err` value: \"…\"");
        let expected: Result<(), String> = Err("MARKER".to_string());
        assert_eq!(panic_message(panic_of(move || expected.expect("the database opens")).as_ref()), "the database opens: \"…\"");

        // Numbers say what happened and are nobody's data.
        let short: Vec<u8> = Vec::new();
        let index = std::hint::black_box(3);
        let out_of_bounds = panic_message(
            panic_of(move || {
                std::hint::black_box(short[index]);
            })
            .as_ref(),
        );
        assert_eq!(out_of_bounds, "index out of bounds: the len is 0 but the index is 3");

        for (built, kept) in [
            ("it is inside '好' (bytes 3..6) of `你好 MARKER`", "it is inside '…' (bytes 3..6) of `…`"),
            ("can't parse 'MARKER one' or \"MARKER \\\" two\" here", "can't parse '…' or \"…\" here"),
            ("the user's reply was `MARKER", "the user's reply was `…"),
            ("no closing \"MARKER", "no closing \"…"),
            // A reply that was not text, printed as its bytes.
            ("FromUtf8Error { bytes: [77, 65, 82, 75], error: Utf8Error { valid_up_to: 0 } }", "FromUtf8Error { bytes: […], error: Utf8Error { valid_up_to: 0 } }"),
        ] {
            assert_eq!(without_quoted_text(built), kept);
        }
        let long: Box<dyn Any + Send> = Box::new("x".repeat(500));
        assert_eq!(panic_message(long.as_ref()).chars().count(), MAX_PANIC_CHARS + 1);

        // The hook runs this while the app waits: a long message is read
        // once, not once for each apostrophe in it.
        let apostrophes = " 'a".repeat(40_000);
        let started = std::time::Instant::now();
        assert_eq!(without_quoted_text(&apostrophes), apostrophes);
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
    }

    /// Rust writes the text it quotes between backticks, and a list between
    /// square brackets, and escapes neither inside. The quotation was taken to
    /// end at the first closing one, so a reply with Markdown in it, or a
    /// subject such as "[Action required]", was written to the file from
    /// there on.
    #[test]
    fn a_panic_line_keeps_nothing_that_follows_a_backtick_or_a_bracket_in_quoted_text() {
        let directory = folder("inner-delimiter");
        let logger = logger(directory.clone());
        let written = |fails: Box<dyn FnOnce() + std::panic::UnwindSafe>| {
            let payload = panic_of(fails);
            send(&logger, Level::Error, "jarvis_lib::diagnostics", &panic_line(Some("main"), Some(("src/x.rs", 1, 1)), payload.as_ref()));
            lines(&directory).pop().expect("a line")
        };

        // Rust's wording when a string is cut past its end, as the toolchain
        // the app is released with (1.95) writes it: with the string itself.
        let mail = String::from("Dear Kenny, use the ` key. MARKER invoice 4411 is overdue");
        let in_words = mail.clone();
        let quoted = written(Box::new(move || panic!("byte index 500 is out of bounds of `{in_words}`")));
        assert!(quoted.ends_with("byte index 500 is out of bounds of `…`"), "{quoted}");
        // And as whichever toolchain runs this test writes it. Newer ones give
        // the string's length and none of its text, so only what must not be
        // there is checked below.
        let sliced = written(Box::new(move || drop(mail[std::hint::black_box(500)..].to_string())));
        assert!(sliced.contains("out of bounds"), "{sliced}");

        let held: Result<(), Vec<String>> = Err(vec!["[Action required] MARKER invoice".to_string(), "MARKER second".to_string()]);
        let unwrapped = written(Box::new(move || held.unwrap()));
        assert!(unwrapped.ends_with("called `Result::unwrap()` on an `Err` value: […]"), "{unwrapped}");

        for line in [quoted, sliced, unwrapped] {
            for private in ["MARKER", "invoice", "Kenny", "key", "second"] {
                assert!(!line.contains(private), "{line}");
            }
        }
        // A long quotation is cut by Rust, which says so after the backtick.
        assert_eq!(without_quoted_text("byte index 300 is out of bounds of `a ` b ` MARKER`[...]"), "byte index 300 is out of bounds of `…`[…]");
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// The whole path as the app runs it: the `log` macros, the process's
    /// logger and the panic hook. A process has one of each and the other
    /// tests use them, so this one runs alone:
    /// `cargo test -- --ignored --exact diagnostics::tests::the_log_macros_and_a_panic_reach_the_file`
    #[test]
    #[ignore = "installs the process's logger and panic hook"]
    fn the_log_macros_and_a_panic_reach_the_file() {
        let directory = folder("whole");
        install(Some(directory.clone()));
        log::warn!("a warning");
        log::info!("an ordinary line");
        log::debug!(target: LIFECYCLE, "below info");
        log::info!(target: LIFECYCLE, "a lifecycle line");
        let worker = std::thread::Builder::new().name("worker".to_string()).spawn(|| {
            let empty: Vec<u8> = Vec::new();
            std::hint::black_box(empty[std::hint::black_box(2)]);
        });
        assert!(worker.expect("the thread starts").join().is_err(), "it panics");

        let kept = lines(&directory);
        assert_eq!(kept.len(), 4, "{kept:?}");
        assert!(kept[0].contains(&format!(" INFO jarvis::lifecycle: JARVIS {} starting on macOS ", env!("CARGO_PKG_VERSION"))), "{kept:?}");
        assert!(kept[1].ends_with(" WARN jarvis_lib::diagnostics::tests: a warning"), "{kept:?}");
        assert!(kept[2].ends_with(" INFO jarvis::lifecycle: a lifecycle line"), "{kept:?}");
        assert!(kept[3].contains(" ERROR jarvis_lib::diagnostics: panic on thread 'worker' at src/diagnostics.rs:"), "{kept:?}");
        assert!(kept[3].ends_with(": index out of bounds: the len is 0 but the index is 2"), "{kept:?}");
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// The places that used to drop their lines now reach the file.
    #[test]
    fn the_app_starts_the_log_and_writes_its_lifecycle_lines() {
        let run = include_str!("lib.rs").split_once("pub fn run() {").expect("run exists").1.split_once("\n}\n").expect("run ends").0;
        assert!(run.contains("diagnostics::start();"), "run starts the log");
        assert!(!run.contains("env_logger::init()"), "env_logger alone writes to a stderr nobody reads");
        assert!(run.contains("tauri::RunEvent::Exit => log::info!(target: diagnostics::LIFECYCLE,"), "the exit is recorded");
        let install = include_str!("diagnostics.rs").split_once("fn install(").expect("install exists").1.split_once("\n}\n").expect("install ends").0;
        assert!(install.contains("record_panics();"), "panics are recorded from the start");

        for (file, source, lifecycle) in [
            ("commands/update.rs", include_str!("commands/update.rs"), "log::info!(target: crate::diagnostics::LIFECYCLE, \"update check: "),
            ("commands/account.rs", include_str!("commands/account.rs"), "log::info!(target: crate::diagnostics::LIFECYCLE, \"account sign-in: {}\", crate::diagnostics::sign_in_outcome(&outcome));"),
        ] {
            assert!(source.contains(lifecycle), "{file}: {lifecycle}");
        }

        // "Delete all JARVIS data on this Mac" means the log as well, after
        // everything that could still write a warning into it.
        let erase = include_str!("commands/erase.rs").split_once("pub async fn delete_all_data(").expect("delete_all_data exists").1.split_once("\n}\n").expect("it ends").0;
        let deleted = erase.find("crate::diagnostics::delete_log();").expect("delete all deletes the log");
        assert!(erase.rfind("log::warn!").expect("its warnings") < deleted && deleted < erase.find("app.request_restart();").expect("the restart"));
    }

    /// Lines that carried more than a kind or a count, found when the file
    /// was added: a job's name comes from what the user asked for, and a
    /// failed fetch or sync can quote Google's reply or a mailbox address.
    #[test]
    fn no_log_line_names_a_job_or_quotes_an_untrusted_error() {
        let code = |source: &'static str| source.split("#[cfg(test)]").next().unwrap_or_default();
        let scheduler = code(include_str!("scheduler/mod.rs"));
        let engine = code(include_str!("scheduler/engine.rs"));
        for source in [scheduler, engine] {
            for line in source.lines().filter(|line| line.contains("log::warn!") || line.contains("log::error!")) {
                for name in [", name,", ", name)", "job.name,", "job.name)"] {
                    assert!(!line.contains(name), "{line}");
                }
            }
        }
        assert!(engine.contains("crate::diagnostics::error_kind(error), error.len())"), "a failed job is logged with its kind");

        let gmail = code(include_str!("integrations/gmail.rs"));
        assert_eq!(gmail.matches("log::warn!(\"Failed to fetch message {}: {}\", refs[i].id, crate::diagnostics::error_kind(&e))").count(), 2);
        let google_auth = code(include_str!("commands/google_auth.rs"));
        for line in google_auth.lines().filter(|line| line.contains("sync after") && line.contains("log::warn!")) {
            assert!(line.contains("crate::diagnostics::error_kind(&e)"), "{line}");
        }
        assert_eq!(google_auth.matches("crate::diagnostics::error_kind(&e)").count(), 3);
    }
}
