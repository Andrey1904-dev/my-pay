import { workNow } from './utils.js';
// Расчёт смен, график 2/2 и аналитика.
import { dateKey, fromKey, monthPrefix, num, sameMonth } from './utils.js';
import { state } from './state.js';

import { newShift, bonusOf, isWorkDay, explainShift, piecePay, reviseShift, round2, summarizeMonth, sumPay } from "../../supabase/functions/_shared/mypay.ts";

function rates() {
  const s = state.settings;
  return { base_pay: s.basePay, holiday_pay: s.holidayPay, case_price: s.casePrice,
    piece_percent: s.percent, schedule_start: s.scheduleStart, workday_overrides: state.extra.workdayOverrides };
}
export function asRow(s, k = s.k) {
  return { work_date: k, cases: s.cases, is_holiday: s.holiday, base_pay: s.base,
    piece_pay: s.piece, total_pay: s.total, pay_model: s.model, piece_rate: s.rate };
}
export const piece = cases => piecePay(cases, rates());
export const base = holiday => round2(holiday ? rates().holiday_pay : rates().base_pay);
export const total = (cases, holiday) => round2(base(holiday) + piece(cases));
export const fixedPreview = holiday => newShift("", "", 0, holiday, rates()).base_pay;
export const bonusFor = s => bonusOf(asRow(s));
export const details = s => explainShift(asRow(s));
export const correctLegacyShift = s => s;
export function makeShift(cases, holiday, bonus, old, meal) {
  cases = Math.max(0, Math.floor(num(cases)));
  const settings = rates();
  if (old && old.holiday !== !!holiday) return null;
  const r = old ? reviseShift(asRow(old), cases, bonus, meal) : newShift("", "", cases, !!holiday, settings, meal);
  if (!r) return null;
  const rate = r.piece_rate;
  return { ...(r.pay_model ? { model: r.pay_model } : {}), cases: r.cases, holiday: r.is_holiday, base: r.base_pay, piece: r.piece_pay, rate,
    total: old ? r.total_pay : round2(r.total_pay + round2(Math.max(0, num(bonus)))) };
}

export function isWork(d) {
  return isWorkDay(dateKey(d), rates()) === true;
}

export function monthEntries(d = state.calendarDate) {
  const prefix = monthPrefix(d);
  return Object.entries(state.shifts).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ k, ...v }));
}

export function earnedEntries(d, today = workNow()) {
  const cutoff = dateKey(today);
  return monthEntries(d).filter(e => e.k <= cutoff);
}
export function monthSum(entries) { return sumPay(entries.map(e => asRow(e))); }
export function monthForecast(d = workNow()) {
  const es = monthEntries(d), today = workNow();
  if (!es.length) return null;
  if (!sameMonth(d, today)) return monthSum(es);
  return summarizeMonth(es.map(e => asRow(e)), dateKey(today), rates()).forecast;
}

export function analyticsForMonth(d = state.calendarDate) {
  const es = earnedEntries(d).sort((a, b) => a.k.localeCompare(b.k));
  const sum = monthSum(es);
  const best = es.reduce((a, v) => !a || num(v.total) > num(a.total) ? v : a, null);
  const avg = es.length ? sum / es.length : 0;
  let streak = 0, bestStreak = 0, prev = null;
  for (const v of es) {
    const x = fromKey(v.k);
    streak = prev && Math.round((x - prev) / 86400000) <= 3 ? streak + 1 : 1;
    bestStreak = Math.max(bestStreak, streak); prev = x;
  }
  return { es, sum, best, avg, bestStreak, cases: es.reduce((a, v) => a + num(v.cases), 0) };
}
