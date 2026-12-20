import { renderGreeting, greetingWorkDay } from './greeting.js';
import { accountId } from './cloud.js';
import { earnedNetLine, slipNet, TAX_NOTE } from "../../supabase/functions/_shared/mypay.ts";
import { workNow, monthPrefix } from './utils.js';
// Главный экран и сводка месяца.
import { updateProfileUI } from './profile.js';
import { refreshUndoUI, renderCalendar } from './calendar.js';
import { renderInsights, renderStats } from './stats.js';
import { renderPaydayStrip } from './payday.js';
import { renderTemplates } from './templates.js';
import { $, dateText, integer, money, num, pad2, plural, todayKey } from './utils.js';
import { WORK_END_MIN, WORK_START_MIN, save, state } from './state.js';
import { bonusFor, details, makeShift, earnedEntries, isWork, monthSum } from './pay.js';
import { cloudSaveShift } from './cloud.js';
import { showToast } from './dialogs.js';

export function renderAll() { updateProfileUI(); updateHome(); renderCalendar(); renderStats(); renderInsights(); renderPaydayStrip(); renderTemplates(); refreshUndoUI(); }

export function homeInputs() {
  return { cases: Math.max(0, Math.floor(num($("casesInput").value))), holiday: $("holidayInput").checked };
}

export function syncHomeInputsFromCloud(force = false) {
  if (!force && (state.homeDirty || document.activeElement === $("casesInput"))) return;
  const today = state.shifts[todayKey()];
  $("casesInput").value = today ? String(today.cases || 0) : "";
  $("holidayInput").checked = !!today?.holiday;
}

export function updateHome() {
  renderGreeting();
  const { cases, holiday } = homeInputs();
  const savedShift = state.shifts[todayKey()];
  const preview = makeShift(cases, holiday, savedShift ? undefined : state.extra.shiftMeta?.[todayKey()]?.bonus, savedShift);
  const shift = preview || savedShift;
  const { base: b, piece: p } = shift, bonus = bonusFor(shift);
  $("holidayInput").disabled = !!savedShift;
  $("earningsCaption").textContent = !preview ? "Нет тарифа · сохранено" :
    savedShift && !state.homeDirty ? "Внесено за смену" : "Предварительно · не сохранено";
  $("shiftTotal").textContent = money(shift.total);
  $("shiftDetails").textContent = details(shift);
  $("casesInput").style.width = Math.max(1, String(cases).length) + "ch";
  $("casesInput").style.fontSize = String(cases).length > 5 ? "22px" : "";
  $("homeBonus").textContent = money(bonus);
  $("homeBonusRow").classList.toggle("hidden", !bonus);
  $("homeBase").textContent = money(b);
  $("homeBaseLabel").textContent = "Фикс с доплатами";
  $("homePiece").textContent = money(p);
  $("holidayChip").classList.toggle("hidden", !holiday);
  $("perCase").textContent = shift.rate == null ? "—" : money(shift.rate);
  $("perThousand").textContent = shift.rate == null ? "—" : money(shift.rate * 1000);
  $("holidayRateLabel").textContent = money(savedShift?.holiday ? savedShift.base : state.settings.holidayPay);
  const now = workNow();
  const badge = $("todayBadge"), work = isWork(now);
  badge.textContent = work ? "Работа" : savedShift ? "Выходной · смена внесена" : "Выходной"; badge.classList.toggle("is-work", work);
  const saved = state.shifts[todayKey()];
  $("saveNote").textContent = state.homeDirty ? "Есть несохранённые изменения" : saved ? `Смена за сегодня сохранена: ${money(saved.total)}` : "";
  updateNextShiftCard();
  updateHomeDashboard();
}

export function updateHomeDashboard() {
  const es = earnedEntries(workNow()), sum = monthSum(es), cases = es.reduce((a, v) => a + num(v.cases), 0);
  $("homeMonthTotal").textContent = money(sum);
  const slip = state.extra.slips?.[monthPrefix().slice(0,7)];
  $("homeMonthNet").textContent = earnedNetLine(sum, slip);
  $("homeTaxNote").textContent = slipNet(slip) === null ? TAX_NOTE : "";
  $("homeMonthShifts").textContent = integer(es.length);
  $("homeMonthShiftsUnit").textContent = plural(es.length, "смена", "смены", "смен");
  $("homeMonthName").textContent = dateText(workNow(), { month: "long" });
  $("homeMonthCases").textContent = integer(cases);
  $("homeAvgShift").textContent = money(es.length ? sum / es.length : 0);
}

export function updateNextShiftCard() {
  const card = $("nextShiftCard"), kicker = $("nextShiftKicker"), progress = $("shiftProgress");
  const now = workNow(), minutes = now.getHours() * 60 + now.getMinutes();
  if (greetingWorkDay(now) && minutes >= WORK_START_MIN && minutes < WORK_END_MIN) {
    const left = WORK_END_MIN - minutes, h = Math.floor(left / 60), m = left % 60;
    card.classList.add("current-shift"); kicker.textContent = "Смена идёт";
    $("nextShiftDate").textContent = `До конца ${h} ч ${pad2(m)} мин`;
    $("nextShiftMeta").textContent = "Рабочее время 08:00–19:00";
    progress.classList.remove("hidden");
    $("shiftProgressBar").style.width = Math.round((minutes - WORK_START_MIN) / (WORK_END_MIN - WORK_START_MIN) * 100) + "%";
    return;
  }
  card.classList.remove("current-shift"); progress.classList.add("hidden"); kicker.textContent = "Ближайшая смена";
  if (greetingWorkDay(now) && minutes < WORK_START_MIN) { $("nextShiftDate").textContent = "Сегодня"; $("nextShiftMeta").textContent = "Начало в 08:00"; return; }
  const d = new Date(now); d.setDate(d.getDate() + 1);
  for (let i = 0; i < 366; i++) {
    if (greetingWorkDay(d)) {
      const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      $("nextShiftDate").textContent = diff === 1 ? "Завтра" : dateText(d, { weekday: "long", day: "numeric", month: "long" });
      $("nextShiftMeta").textContent = diff === 1 ? "Начало в 08:00" : `Через ${diff} ${plural(diff, "день", "дня", "дней")} · в 08:00`;
      return;
    }
    d.setDate(d.getDate() + 1);
  }
}

export async function saveHomeShift({ silent = false } = {}) {
  const { cases, holiday } = homeInputs();
  $("casesInput").value = String(cases);
  const k = todayKey();
  const meta = state.extra.shiftMeta?.[k];
  const v = makeShift(cases, holiday, state.shifts[k] ? undefined : meta?.bonus, state.shifts[k]);
  if (!v) return showToast("Нужен сохранённый тариф. Смена не изменена");
  // Commit locally before any network await. Queue coalesces edits by owner/date.
  state.shifts[k] = v; save();
  state.homeDirty = false; renderAll();
  if (!silent) showToast("Смена сохранена ✓");
  if (accountId()) await cloudSaveShift(k, v);
}
