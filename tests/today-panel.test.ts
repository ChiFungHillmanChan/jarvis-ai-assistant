import test from 'node:test';
import assert from 'node:assert/strict';
import './tsx.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DueItem } from '../src/lib/calendar-layout.ts';

const { default: TodayPanel } = await import('../src/components/calendar/TodayPanel.tsx');

type Text = (english: string, traditionalChinese: string) => string;
const en: Text = english => english;
const zh: Text = (_english, chinese) => chinese;

/** The Today panel's list of what is due, as it is drawn: its last section. */
function dueSection(due: DueItem[], text: Text) {
  const summary = { entries: [], current: null, next: null, free: [], due };
  const html = renderToStaticMarkup(createElement(TodayPanel, { summary, now: new Date(2026, 11, 24, 10, 0), loading: false, locale: 'en-GB', text, onSelect() {}, onSelectMail() {} }));
  const from = html.lastIndexOf('<section');
  assert.equal(html.slice(-'</section></div>'.length), '</section></div>', 'nothing follows it');
  return html.slice(from, -'</div>'.length);
}

// Written against the panel before the list became a component of its own
// (DueSection), which the Calendar page also draws under its Google notices.
test('the Today panel draws what is due as it always did, in both languages', () => {
  const due: DueItem[] = [
    { source: 'task', id: 2, title: 'Send the invoice', time: null, overdueDays: 2 },
    { source: 'mail', id: 5, title: 'Sign the form', time: '09:00', overdueDays: 1 },
    { source: 'mail', id: 1, title: 'Reply to Dana', time: '17:00', overdueDays: 0 },
    { source: 'task', id: 1, title: 'Renew the domain', time: null, overdueDays: 0 },
  ];
  assert.equal(dueSection(due, en), '<section class="cal-today__section"><h3>Due</h3><ul>'
    + '<li><div class="cal-today__row"><span>Send the invoice</span><small class="is-overdue">Task · Overdue 2 days</small></div></li>'
    + '<li><button class="cal-today__row cal-today__row--mail"><span>Sign the form</span><small class="is-overdue">Email · Overdue 1 day</small></button></li>'
    + '<li><button class="cal-today__row cal-today__row--mail"><span>Reply to Dana</span><small>Email · Due by 17:00</small></button></li>'
    + '<li><div class="cal-today__row"><span>Renew the domain</span><small>Task · Due today</small></div></li>'
    + '</ul></section>');
  assert.equal(dueSection(due, zh), '<section class="cal-today__section"><h3>到期事項</h3><ul>'
    + '<li><div class="cal-today__row"><span>Send the invoice</span><small class="is-overdue">工作 · 已逾期 2 天</small></div></li>'
    + '<li><button class="cal-today__row cal-today__row--mail"><span>Sign the form</span><small class="is-overdue">郵件 · 已逾期 1 天</small></button></li>'
    + '<li><button class="cal-today__row cal-today__row--mail"><span>Reply to Dana</span><small>郵件 · 17:00 前到期</small></button></li>'
    + '<li><div class="cal-today__row"><span>Renew the domain</span><small>工作 · 今天到期</small></div></li>'
    + '</ul></section>');
  assert.equal(dueSection([], en), '<section class="cal-today__section"><h3>Due</h3><p class="cal-today__empty">Nothing due today.</p></section>');
  assert.equal(dueSection([], zh), '<section class="cal-today__section"><h3>到期事項</h3><p class="cal-today__empty">今天沒有到期事項。</p></section>');
});
