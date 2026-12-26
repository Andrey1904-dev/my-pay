import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';
import { createFakeBackend, telegramRequest, messageUpdate } from './helpers/fake-backend.mjs';
import { normalizeSettings, summarizeMonth, newShift, netMoney, isWorkDay, round2 } from '../supabase/functions/_shared/mypay.ts';
import { createBotHandler } from '../supabase/functions/telegram-mypay/bot.ts';
import { createRemindersHandler } from '../supabase/functions/telegram-reminders/reminders.ts';

const today = '2026-12-26';
const now = '2026-12-26T05:45:00Z'; // 10:45 EKB
const user = '11111111-1111-1111-1111-111111111111';
const other = '22222222-2222-2222-2222-222222222222';
const settings = normalizeSettings({ schedule_start: today });
const rows = [newShift(user, '2026-12-22', 2100, false, settings), newShift(user, '2026-12-23', 2200, false, settings)];
const env = { TELEGRAM_BOT_TOKEN: '123:ABC', TELEGRAM_WEBHOOK_SECRET: 's3cret', SUPABASE_URL: 'https://fake.test', SUPABASE_SERVICE_ROLE_KEY: 'service' };
const display = result => netMoney(result).replaceAll('\u00a0', ' ');
function backend(overrides) {
  return createFakeBackend({ tables: {
    telegram_links: [{ user_id: user, chat_id: 111 }],
    telegram_preferences: [{ user_id: user, chat_id: 111, enabled: true, reminder_hour: 21 }],
    settings: [{ user_id: user, ...settings }],
    shifts: structuredClone(rows),
    user_app_data: [
      { user_id: user, payload: { workdayOverrides: overrides } },
      { user_id: other, payload: { workdayOverrides: { [today]: true, '2026-12-30': false } } },
    ],
  } });
}
test('26 December: unpaid off-day subtracts one projection; extra shift restores one; saved rows are never repriced', () => {
  const standard = summarizeMonth(rows, today, settings);
  const off = normalizeSettings({ ...settings, workday_overrides: { [today]: false, '2026-12-28': 'true', bad: true } });
  assert.equal(standard.remainingWorkDays, 4);
  assert.deepEqual(off.workday_overrides, { [today]: false });
  const corrected = summarizeMonth(rows, today, off);
  assert.equal(corrected.remainingWorkDays, 3);
  assert.equal(corrected.forecast, round2(standard.forecast - standard.projected));
  assert.equal(corrected.total, standard.total);
  const extra = normalizeSettings({ ...off, workday_overrides: { [today]: false, '2026-12-28': true } });
  assert.equal(summarizeMonth(rows, today, extra).forecast, standard.forecast);
  const saved = newShift(user, today, 0, false, settings);
  const savedStandard = summarizeMonth([...rows, saved], today, settings);
  const savedOff = summarizeMonth([...rows, saved], today, off);
  assert.deepEqual(savedOff, savedStandard, 'even a saved zero-case shift is factual income');
  const future = newShift(user, '2026-12-27', 1000, false, settings);
  const planned = summarizeMonth([...rows, future], today, normalizeSettings({ ...off, workday_overrides: { [today]: false, '2026-12-27': false } }));
  assert.equal(planned.planned, future.total_pay, 'a recorded future shift remains booked, not double counted');
  assert.equal(planned.remainingWorkDays, 2);
  assert.equal(isWorkDay('2026-12-28', normalizeSettings({ schedule_start: null, workday_overrides: { '2026-12-28': true } })), true);
});

test('calendar selection immediately changes main forecast, persists, and matches Telegram without changing wages', async t => {
  const app = loadApp({ now, settings: { scheduleStart: today } });
  t.after(() => app.close());
  for (const row of rows) app.MyPay.state.shifts[row.work_date]=app.MyPay.makeShift(row.cases, row.is_holiday);
  app.MyPay.renderAll();
  const original = JSON.stringify(app.MyPay.state.shifts);
  const base = summarizeMonth(rows, today, settings);
  assert.equal(app.text('homeForecast'), display(base.forecast));
  app.MyPay.selectCalendarDate(today);
  app.input('calendarWorkday', 'off');
  const corrected = summarizeMonth(rows, today, normalizeSettings({ ...settings, workday_overrides: { [today]: false } }));
  assert.equal(app.text('homeForecast'), display(corrected.forecast));
  assert.equal(app.text('todayBadge'), 'Сегодня выходной');
  assert.equal(JSON.stringify(app.MyPay.state.shifts), original);
  const overrides = JSON.parse(app.window.localStorage.myPayExtra).workdayOverrides;
  const b = backend(overrides);
  const bot = createBotHandler({ env: k => env[k], fetch: b.fetch, now: () => new Date(now) });
  for (const command of ['/forecast', '/month', '/calendar']) {
    const res = await bot(telegramRequest(messageUpdate(command)));
    assert.equal(res.status, 200);
    if (command === '/forecast') assert.match(b.lastText(), /Осталось по графику: 3 смены/);
    if (command === '/month') assert.match(b.lastText(), /впереди 3 смены/);
    if (command === '/calendar') assert.match(b.lastText(), /По графику впереди: 3 смены/);
    if (command !== '/calendar') assert.ok(b.lastText().replaceAll('\u00a0', ' ').includes(app.text('homeForecast')));
  }
  assert.deepEqual(b.db.shifts, rows);
  assert.ok(b.restLog.filter(entry => entry.table === 'user_app_data').every(entry => entry.method === 'GET' && new URLSearchParams(entry.search).get('user_id') === 'eq.'+user));
  app.MyPay.selectCalendarDate('2026-12-28');
  app.input('calendarWorkday', 'work');
  assert.equal(app.text('homeForecast'), display(base.forecast));
  app.MyPay.selectCalendarDate(today);
  app.input('calendarWorkday', 'auto');
  assert.equal(app.MyPay.monthForecast(), round2(base.forecast + base.projected));
  assert.deepEqual(app.errors, []);
});

test('Telegram reminder handler does not ask for case counts on a manually marked off-day', async () => {
  const b = backend({ [today]: false });
  const handler = createRemindersHandler({ env: k => env[k], fetch: b.fetch, now: () => new Date('2026-12-26T14:05:00Z') });
  const res = await handler(new Request('https://fake.test/reminders', { method: 'POST', headers: { authorization: 'Bearer service' } }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).sent, 0);
  assert.equal(b.sent().length, 0);
});
