import { renderAll } from "./dashboard.js";
import { workNow } from './utils.js';
// Даты и оценка аванса и зарплаты.
import { $, clamp, dateText, money, num, plural } from './utils.js';
import { save, state } from './state.js';
import { monthEntries } from './pay.js';
import { closeModal, openModal, showToast } from './dialogs.js';
import { cloudSaveExtra } from './cloud.js';

import { dateKey, monthPrefix } from './utils.js';
import { asRow } from './pay.js';
import { settlement } from '../../supabase/functions/_shared/mypay.ts';

function payroll(month, today = workNow()) {
  const key = monthPrefix(month).slice(0,7);
  return settlement(monthEntries(month).map(e => asRow(e)), dateKey(today), state.extra.slips?.[key]);
}

const fields = ["gross", "withheld", "advance", "net", "second"];
export function renderSlip() {
  const key = monthPrefix(state.calendarDate).slice(0,7);
  $("slipSummary").textContent = payroll(state.calendarDate).text;
  $("slipMonth").textContent = dateText(state.calendarDate, { month: "long", year: "numeric" });
  for (const field of fields) $("slip-" + field).value = state.extra.slips?.[key]?.[field] ?? "";
  $("saveSlip").onclick = async () => {
    const slip = {};
    for (const field of fields) {
      const input = $("slip-" + field);
      if (!input.reportValidity()) return;
      if (input.value !== "") slip[field] = Number(input.value);
    }
    state.extra.slips = { ...state.extra.slips, [key]: slip };
    save(); renderAll();
    const synced = await cloudSaveExtra();
    showToast(synced ? "Листок сохранён" : "Листок сохранён на устройстве");
  };
}

export function paydayInfo(today = workNow()) {
  const pd = state.extra.payday || {}; const adv = clamp(Math.round(num(pd.advanceDay, 0)), 0, 31), sal = clamp(Math.round(num(pd.salaryDay, 0)), 0, 31);
  if (!adv && !sal) return null;
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const candidates = [];
  for (const [type, day] of [["advance", adv], ["salary", sal]]) {
    if (!day) continue;
    for (let k = 0; k < 3; k++) {
      const y = today.getFullYear(), m = today.getMonth() + k;
      const d = new Date(y, m, Math.min(day, new Date(y, m + 1, 0).getDate()));
      if (d >= start) { candidates.push({ type, date: d }); break; }
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.date - b.date);
  const next = candidates[0], days = Math.round((next.date - start) / 86400000);
  const advance = next.type === "advance";
  const month = advance ? next.date : new Date(next.date.getFullYear(), next.date.getMonth() - 1, 1);
  const info = payroll(month, today);
  return { type: next.type, date: next.date, days,
    actual: advance ? info.actualAdvance : info.actualSecond,
    display: advance ? info.displayAdvance : info.displaySecond,
    label: advance ? (info.actualAdvance ? "получено" : "оценка при 13%") : info.secondLabel,
    expected: advance ? info.advance : info.second };
}

export function renderPaydayStrip() {
  const strip = $("paydayStrip"); if (!strip) return;
  const p = paydayInfo();
  strip.hidden = false;
  if (!p) { $("paydayTitle").textContent = "Когда аванс и зарплата?"; $("paydayMeta").textContent = "Укажи даты — покажу обратный отсчёт"; return; }
  const label = p.type === "advance" ? "аванса" : "зарплаты";
  $("paydayTitle").textContent = p.actual ? "Выплата внесена в листок" : p.days === 0 ? `Сегодня день ${label} 🎉` : `До ${label} ${p.days} ${plural(p.days, "день", "дня", "дней")}`;
  $("paydayMeta").textContent = `${dateText(p.date, { day: "numeric", month: "long" })}${p.display == null ? " · уточните аванс" : ` · ${p.label} ${money(p.display)}`}`;
}

export function openPaydayModal() { const p = state.extra.payday || {}; $("paydayAdvance").value = p.advanceDay || ""; $("paydaySalary").value = p.salaryDay || ""; openModal("paydayModal"); }

export async function savePayday() {
  state.extra.payday = { advanceDay: clamp(Math.round(num($("paydayAdvance").value, 0)), 0, 31), salaryDay: clamp(Math.round(num($("paydaySalary").value, 0)), 0, 31) };
  save(); cloudSaveExtra(); closeModal("paydayModal"); renderPaydayStrip(); showToast("Даты выплат сохранены");
}
