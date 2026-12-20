import { fixedPreview } from './pay.js';
import { cleanDisplayName, greetingName } from './greeting.js';
import { accountId } from './cloud.js';
// Редактирование тарифов и графика.
import { normalizeSettings, save, state } from './state.js';
import { $, clamp, num } from './utils.js';
import { closeModal, openModal, showToast } from './dialogs.js';
import { cloudSaveExtra, cloudSaveSettings, settingsPayload } from './cloud.js';
import { renderAll } from './dashboard.js';

export function openSettings() {
  const s = state.settings;
  $("settingDisplayName").value = state.extra.displayName;
  $("settingDisplayName").placeholder = greetingName() || "Например, Андрей";
  $("settingBase").value = fixedPreview(false); $("settingHoliday").value = fixedPreview(true); $("settingPrice").value = s.casePrice;
  $("settingPercent").value = s.percent; $("settingStart").value = s.scheduleStart;
  $("settingAdvanceDay").value = state.extra.payday?.advanceDay || ""; $("settingSalaryDay").value = state.extra.payday?.salaryDay || "";
  openModal("settingsModal");
}

export async function saveSettings() {
  const before = settingsPayload();
  state.settings = normalizeSettings({
    basePay: Number($("settingBase").value) === fixedPreview(false) ? state.settings.basePay : $("settingBase").value,
    holidayPay: Number($("settingHoliday").value) === fixedPreview(true) ? state.settings.holidayPay : $("settingHoliday").value,
    casePrice: $("settingPrice").value,
    percent: $("settingPercent").value, scheduleStart: $("settingStart").value || state.settings.scheduleStart
  });
  const payday = { advanceDay: clamp(Math.round(num($("settingAdvanceDay").value, 0)), 0, 31), salaryDay: clamp(Math.round(num($("settingSalaryDay").value, 0)), 0, 31) };
  const name = cleanDisplayName($("settingDisplayName").value);
  const extraChanged = name !== state.extra.displayName || JSON.stringify(payday) !== JSON.stringify(state.extra.payday);
  state.extra.displayName = name; state.extra.payday = payday;
  save(); renderAll(); closeModal("settingsModal");
  const [extraOk, settingsOk] = accountId() ? await Promise.all([
    extraChanged ? cloudSaveExtra() : true, cloudSaveSettings(before)
  ]) : [true, true];
  showToast(extraOk && settingsOk ? "Настройки обновлены ✓" : "Настройки сохранены на устройстве, но не в облако");
}
