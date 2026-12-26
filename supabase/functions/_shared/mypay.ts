import { PAY, fixedPart } from "./pay.ts";
// Общая логика CASE.PLACE SALARY для Edge Functions (Deno) и тестов (Node 22 со стрипом типов).
// Здесь нет ничего платформенного: только модель зарплаты, график 2/2, форматирование,
// тонкий клиент PostgREST и клиент Telegram Bot API с внедряемым fetch.

export const TZ = "Asia/Yekaterinburg";
export const WORK_START_MIN = 8 * 60; // 08:00
export const WORK_END_MIN = 19 * 60; // 19:00
export const MAX_CASES = 20000;

export interface Settings {
  base_pay: number;
  holiday_pay: number;
  case_price: number;
  piece_percent: number;
  schedule_start: string | null;
  workday_overrides?: Record<string, boolean>;
}

export const DEFAULT_SETTINGS: Settings = {
  base_pay: fixedPart(),
  holiday_pay: fixedPart(true),
  case_price: PAY.caseRate,
  piece_percent: PAY.casePercent,
  schedule_start: null,
  workday_overrides: {},
};

export interface ShiftRow {
  user_id: string;
  work_date: string;
  cases: number;
  is_holiday: boolean;
  base_pay: number;
  piece_pay: number;
  total_pay: number;
  updated_at?: string;
  pay_model?: { v: 2; meal: boolean; revision: number } | null;
  piece_rate?: number | null;
}

// ---------- числа и деньги ----------

export function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : fallback;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON * Math.abs(n)) * 100) / 100;
}

export function money(n: number): string {
  const v = round2(num(n));
  const f = new Intl.NumberFormat("ru-RU", {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(v);
  return `${f}\u00a0₽`; // неразрывный пробел: «₽» не уезжает на новую строку
}

export function integer(n: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(num(n)));
}

export function plural(n: number, one: string, few: string, many: string): string {
  const a = Math.abs(Math.round(n)) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

/** Текстовый прогресс-бар: ▰▰▰▱▱▱▱▱▱▱ */
export function bar(fraction: number, width = 10): string {
  const f = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  const filled = Math.round(f * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

export const APP_URL = "https://andrey1904-dev.github.io/my-pay/app.html";

// ---------- модель зарплаты ----------

export function normalizeSettings(raw: Partial<Record<keyof Settings, unknown>> | null | undefined): Settings {
  const s = raw || {};
  const pick = (k: keyof Settings, min: number) => {
    const v = num(s[k], NaN);
    return Number.isFinite(v) && v >= min ? v : (DEFAULT_SETTINGS[k] as number);
  };
  const schedule = typeof s.schedule_start === "string" && isDateKey(s.schedule_start) ? s.schedule_start : null;
  return {
    base_pay: pick("base_pay", 0),
    holiday_pay: pick("holiday_pay", 0),
    case_price: pick("case_price", 0),
    piece_percent: Math.min(100, pick("piece_percent", 0)),
    schedule_start: schedule,
    workday_overrides: normalizeWorkdayOverrides(s.workday_overrides),
  };
}

// Retain the public reader without ever repricing a saved row.
export function correctLegacyShift(s: ShiftRow): ShiftRow { return s; }

export function piecePay(cases: number, s: Settings): number {
  return round2(Math.max(0, num(cases)) * s.case_price * s.piece_percent / 100);
}

export function basePay(isHoliday: boolean, s: Settings): number {
  return round2(isHoliday ? s.holiday_pay : s.base_pay);
}

export function totalPay(cases: number, isHoliday: boolean, s: Settings): number {
  return round2(basePay(isHoliday, s) + piecePay(cases, s));
}

// Keep legacy fields additive for read-only clients. Round the combined
// subtotal once and allocate the rounding remainder to the piece component.
function pricedV2(row: ShiftRow, meal: boolean, revision: number, bonus: number): ShiftRow {
  const fixed = (row.is_holiday ? 3800 : 1900) + (meal ? 287.36 : 0);
  const base = round2(fixed * 1.15);
  const gross = round2((fixed + round2(row.cases * row.piece_rate!)) * 1.15);
  return { ...row, base_pay: base, piece_pay: round2(gross - base), total_pay: round2(gross + bonus),
    pay_model: { v: 2, meal, revision } };
}

export function newShift(userId: string, date: string, cases: number, holiday: boolean, s: Settings, meal = true) {
  const row = buildShift(userId, date, cases, holiday, s);
  // A custom all-in tariff has no known breakdown.
  return row.base_pay === fixedPart(holiday) ? pricedV2(row, meal, 1, 0) : row;
}

export function buildShift(userId: string, workDate: string, cases: number, isHoliday: boolean, s: Settings): ShiftRow {
  const c = Math.max(0, Math.min(MAX_CASES, Math.round(num(cases))));
  return {
    user_id: userId,
    work_date: workDate,
    cases: c,
    is_holiday: !!isHoliday,
    base_pay: basePay(isHoliday, s),
    piece_rate: s.case_price * s.piece_percent / 100,
    piece_pay: piecePay(c, s),
    total_pay: totalPay(c, isHoliday, s),
  };
}

// ---------- даты в часовом поясе цеха ----------

export function isDateKey(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const date = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v;
}

/** YYYY-MM-DD для момента `now` в зоне TZ. */
export function dateKeyInTz(now: Date, tz = TZ): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Минуты с начала суток для момента `now` в зоне TZ. */
export function minutesInTz(now: Date, tz = TZ): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value || "0", 10);
  return get("hour") * 60 + get("minute");
}

export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

export function monthRange(key: string): { from: string; to: string; daysInMonth: number } {
  const [y, m] = key.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${key.slice(0, 7)}-01`, to: `${key.slice(0, 7)}-${String(daysInMonth).padStart(2, "0")}`, daysInMonth };
}

/** Только валидные даты и явные boolean; старые записи без исключений работают как прежде. */
export function normalizeWorkdayOverrides(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(
    (entry): entry is [string, boolean] => isDateKey(entry[0]) && typeof entry[1] === "boolean"
  ));
}

/** График 2/2 с приоритетом явно отмеченного рабочего дня или выходного. */
export function isWorkDay(key: string, s: Settings): boolean | null {
  const override = s.workday_overrides?.[key];
  if (typeof override === "boolean") return override;
  if (!s.schedule_start) return null;
  const diff = daysBetween(s.schedule_start, key);
  const idx = ((diff % 4) + 4) % 4;
  return idx === 0 || idx === 1;
}

export function formatDateRu(key: string, opts: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long" }): string {
  const [y, m, d] = key.split("-").map(Number);
  const text = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", ...opts }).format(new Date(Date.UTC(y, m - 1, d)));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function monthNameRu(key: string): string {
  const [y, m] = key.split("-").map(Number);
  const text = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, 1))).replace(" г.", "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Текст «до конца смены …» для текущего момента. */
export function shiftTimeText(minutes: number): string {
  if (minutes < WORK_START_MIN) {
    const left = WORK_START_MIN - minutes;
    return `⏱ Смена начнётся через ${hoursMinutes(left)} (в 08:00)`;
  }
  if (minutes >= WORK_END_MIN) return "🏁 Смена завершена — отличная работа";
  const left = WORK_END_MIN - minutes;
  return `⏱ До конца смены ${hoursMinutes(left)} (до 19:00)`;
}

export function hoursMinutes(mins: number): string {
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

export function motivation(casesToday: number): string {
  if (casesToday <= 0) return "Начнём? Первые сто — самые важные 💪";
  if (casesToday < 300) return "Разгон пошёл — держи ритм 💪";
  if (casesToday < 800) return "Хороший темп, продолжай 👍";
  if (casesToday < 1200) return "Уверенная смена 🔥";
  if (casesToday < 1800) return "Мощно! Это выше среднего 🚀";
  return "Ударная смена — так держать ⚡";
}

// ---------- прогноз месяца ----------

export interface MonthSummary {
  shifts: number;
  cases: number;
  total: number;
  avg: number;
  best: ShiftRow | null;
  projected: number;
  forecast: number | null;
  planned: number;
  remainingWorkDays: number;
}

export function summarizeMonth(rows: ShiftRow[], todayKey: string, s: Settings): MonthSummary {
  const scheduled = rows.filter(r => r.work_date > todayKey);
  const planned = sumPay(scheduled);
  const saved = new Set(rows.map(r => r.work_date));
  rows = rows.filter(r => r.work_date <= todayKey);
  const shifts = rows.length;
  const cases = rows.reduce((a, r) => a + num(r.cases), 0);
  const total = sumPay(rows);
  const avg = shifts ? round2(total / shifts) : 0;
  const best = rows.reduce<ShiftRow | null>((b, r) => (!b || num(r.total_pay) > num(b.total_pay) ? r : b), null);
  const { to } = monthRange(todayKey);
  let remainingWorkDays = 0;
  for (let k = todayKey; k <= to; k = addDays(k, 1)) {
    if (!saved.has(k) && isWorkDay(k, s)) remainingWorkDays++;
  }
  const projected = shifts ? newShift("", "", cases / shifts, false, s).total_pay : 0;
  const forecast = shifts || scheduled.length ? round2(total + planned + remainingWorkDays * projected) : null;
  return { shifts, cases, total, projected, avg, best, forecast, planned, remainingWorkDays };
}

// ---------- разбор ввода ----------

export type ParsedInput =
  | { kind: "set"; cases: number; date: string | null }
  | { kind: "command"; name: string; arg: string }
  | { kind: "unknown" };

const BUTTON_COMMANDS: Record<string, string> = {
  "сегодня": "today",
  "месяц": "month",
  "прогноз": "forecast",
  "календарь": "calendar",
  "отменить": "undo",
  "помощь": "help",
  "меню": "menu",
  "еще": "settings",
  "настройки": "settings",
  "последняя": "last",
  "праздник": "holiday",
};

export function parseInput(textRaw: string, _today?: string): ParsedInput {
  const text = String(textRaw || "").trim();
  if (!text) return { kind: "unknown" };
  if (text.startsWith("/")) {
    const m = text.match(/^\/([a-zA-Z_][a-zA-Z0-9_]*)(?:@\w+)?\s*(.*)$/s);
    if (!m) return { kind: "unknown" };
    return { kind: "command", name: m[1].toLowerCase(), arg: m[2].trim() };
  }
  const lower = text.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
  // Кнопки клавиатуры могут начинаться с эмодзи: «📦 Сегодня».
  const button = lower.replace(/^[^a-zа-я0-9+\-\/]+/u, "").trim();
  if (BUTTON_COMMANDS[button]) return { kind: "command", name: BUTTON_COMMANDS[button], arg: "" };

  // Only a whole daily total. Spaces are accepted only as thousands separators.
  if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/.test(text)) return { kind: "unknown" };
  const cases = Number(text.replace(/[ \u00a0\u202f]/g, ""));
  if (!Number.isSafeInteger(cases) || cases < 0 || cases > MAX_CASES) return { kind: "unknown" };
  return { kind: "set", cases, date: null };
}

// ---------- календарь ----------

const WEEKDAYS_RU = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

/** Моноширинная сетка месяца: ▪ смена внесена, · рабочий день по графику, ▸ сегодня. Ячейка — 4 символа. */
export function calendarGrid(monthKey: string, saved: Set<string>, settings: Settings, today: string): string {
  const [y, m] = monthKey.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Пн = 0
  const cells: string[] = [];
  for (let i = 0; i < firstDow; i++) cells.push("    ");
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${monthKey}-${String(d).padStart(2, "0")}`;
    const dd = String(d).padStart(2, " ");
    const mark = saved.has(key) ? "▪" : isWorkDay(key, settings) ? "·" : " ";
    cells.push(`${key === today ? "▸" : " "}${dd}${mark}`);
  }
  while (cells.length % 7) cells.push("    ");
  const lines = [WEEKDAYS_RU.map((w) => ` ${w} `).join("")];
  for (let i = 0; i < cells.length; i += 7) lines.push(cells.slice(i, i + 7).join("").replace(/\s+$/, ""));
  return lines.join("\n");
}

export function monthKeyOf(key: string): string {
  return key.slice(0, 7);
}

export function shiftMonthKey(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c] as string));
}

// ---------- PostgREST ----------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class DbError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class Db {
  private url: string;
  private key: string;
  private fetchImpl: FetchLike;

  constructor(url: string, key: string, fetchImpl: FetchLike) {
    this.url = url.replace(/\/$/, "");
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...extra,
    };
  }

  private async request<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.url}/rest/v1/${path}`, {
      method,
      headers: this.headers(extra),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new DbError(`PostgREST ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  rpc<T>(name: string, args: unknown): Promise<T> {
    return this.request<T>("POST", `rpc/${name}`, args);
  }

  select<T>(table: string, query: string): Promise<T[]> {
    return this.request<T[]>("GET", `${table}?${query}`);
  }

  async one<T>(table: string, query: string): Promise<T | null> {
    const rows = await this.select<T>(table, `${query}&limit=1`);
    return rows[0] ?? null;
  }

  insert<T>(table: string, row: unknown): Promise<T[]> {
    return this.request<T[]>("POST", table, row, { Prefer: "return=representation" });
  }

  upsert<T>(table: string, row: unknown, onConflict: string): Promise<T[]> {
    return this.request<T[]>("POST", `${table}?on_conflict=${encodeURIComponent(onConflict)}`, row, {
      Prefer: "resolution=merge-duplicates,return=representation",
    });
  }

  update<T>(table: string, query: string, patch: unknown): Promise<T[]> {
    return this.request<T[]>("PATCH", `${table}?${query}`, patch, { Prefer: "return=representation" });
  }

  remove<T>(table: string, query: string): Promise<T[]> {
    return this.request<T[]>("DELETE", `${table}?${query}`, undefined, { Prefer: "return=representation" });
  }
}

// ---------- Telegram Bot API ----------

export interface TelegramMessage {
  message_id: number;
  text?: string;
  chat: { id: number; type: string };
  from?: { id: number; username?: string; first_name?: string; is_bot?: boolean };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; username?: string; first_name?: string };
    message?: TelegramMessage;
  };
}

export class Telegram {
  private token: string;
  private fetchImpl: FetchLike;
  constructor(token: string, fetchImpl: FetchLike) {
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  async call<T = unknown>(method: string, payload: Record<string, unknown>): Promise<T | null> {
    try {
      const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; result?: T } | null;
      return data && data.ok ? (data.result as T) : null;
    } catch {
      return null;
    }
  }

  sendMessage(chatId: number, text: string, replyMarkup: unknown = MAIN_KEYBOARD) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
  }

  editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: unknown) {
    return this.call("editMessageText", {
      chat_id: chatId, message_id: messageId, text, parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  /** Список команд в меню Telegram (кнопка «/» слева от поля ввода). */
  setMyCommands(commands: { command: string; description: string }[]) {
    return this.call("setMyCommands", { commands });
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
  }
}

// The only persistent keyboard. Contextual inline controls never replace it.
export const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: "📦 Сегодня" }, { text: "📊 Месяц" }, { text: "🔮 Прогноз" }],
    [{ text: "📅 Календарь" }, { text: "⚙️ Ещё" }],
  ],
  resize_keyboard: true,
  one_time_keyboard: false,
  is_persistent: true,
};

export const BOT_COMMANDS = [
  { command: "today", description: "📦 Смена за сегодня" },
  { command: "month", description: "📊 Итоги месяца" },
  { command: "forecast", description: "🔮 Прогноз до конца месяца" },
  { command: "calendar", description: "📅 Календарь смен" },
  { command: "undo", description: "Как исправить итог смены" },
  { command: "holiday", description: "Где изменить праздничную ставку" },
  { command: "settings", description: "⚙️ Настройки и напоминания" },
  { command: "help", description: "❓ Как пользоваться" },
];

export function sumPay(rows: ShiftRow[]) {
  return rows.reduce((sum, r) => sum + Math.round(round2(num(r.total_pay)) * 100), 0) / 100;
}

export function bonusOf(r: ShiftRow) {
  return round2(r.total_pay - r.base_pay - r.piece_pay);
}

// Only the recorded unit price is authoritative. A rounded total can hide
// several different rates, especially for short shifts.
export function reviseShift(r: ShiftRow, cases: number, bonus = bonusOf(r), meal = r.pay_model?.meal): ShiftRow | null {
  if (![r.base_pay, r.piece_pay, r.total_pay, r.cases, bonus, bonusOf(r)].every(v => Number.isFinite(v) && v >= 0)) return null;
  if (r.pay_model) {
    if (r.pay_model.v !== 2 || typeof meal !== "boolean" || r.piece_rate == null || !Number.isFinite(r.piece_rate) || r.piece_rate < 0) return null;
    return pricedV2({ ...r, cases }, meal, r.pay_model.revision + 1, round2(bonus));
  }
  let piece = r.piece_pay;
  if (cases !== r.cases) {
    if (r.piece_rate == null || !Number.isFinite(r.piece_rate) || r.piece_rate < 0) return null;
    piece = round2(cases * r.piece_rate);
  }
  return { ...r, cases, piece_pay: piece, total_pay: round2(r.base_pay + piece + round2(bonus)) };
}

function fixedDetails(row: ShiftRow) {
  if (row.pay_model?.v === 2) return { raw: row.is_holiday ? 3800 : 1900, district: round2(row.base_pay - (row.is_holiday ? 3800 : 1900) - (row.pay_model.meal ? 287.36 : 0)) };
  if (typeof row.is_holiday !== "boolean" || row.base_pay !== fixedPart(row.is_holiday)) return null;
  const raw = row.is_holiday ? PAY.holidayBase : PAY.base;
  return { raw, district: round2(row.base_pay - raw - PAY.lunch) };
}

export const NET_ESTIMATE = "После НДФЛ · оценка при 13%";
export function explainShift(row: ShiftRow) {
  return NET_ESTIMATE + (bonusOf(row) > 0 ? ". Премия учтена" : "");
}

export type Slip = Partial<Record<"gross" | "withheld" | "advance" | "net" | "second", number>>;
export const TAX_NOTE = "Для оценки берём 13% со всей суммы без вычетов, других удержаний и повышенных ставок. Год выплаты не определяем.";

function slipAmount(slip: Slip | undefined, key: keyof Slip) {
  const n = slip?.[key];
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? round2(n) : null;
}

export function earnedNet(earned: number, slip?: Slip) {
  const net = slipAmount(slip, "net");
  if (net !== null) return { amount: net, label: "На руки по листку", actual: true };
  const gross = slipAmount(slip, "gross"), withheld = slipAmount(slip, "withheld");
  if (gross !== null && withheld !== null && gross >= withheld)
    return { amount: round2(gross - withheld), label: "На руки по листку (начислено минус удержания)", actual: true };
  return { amount: estimatedNet(earned), label: NET_ESTIMATE, actual: false };
}

export function earnedNetLine(earned: number, slip?: Slip) {
  const { amount, label } = earnedNet(earned, slip);
  return `${label}: ${money(amount)}`;
}

// A scenario for this displayed amount only. Never apply a payslip to a forecast.
export function estimatedNet(gross: number) {
  const cents = Math.round(round2(gross) * 100);
  return Math.round(cents * 87 / 100) / 100;
}

export function netMoney(gross: number) {
  return money(estimatedNet(gross));
}

export function settlement(rows: ShiftRow[], today: string, slip: Slip = {}) {
  const known = (key: keyof Slip) => slipAmount(slip, key);
  const earned = rows.filter(r => r.work_date <= today);
  const gross = known("gross") ?? sumPay(earned);
  const withheld = known("withheld");
  const parts = earned.filter(r => +r.work_date.slice(-2) <= 15).map(fixedDetails);
  const estimate = parts.includes(null) ? null : round2(parts.reduce((v,p) => v + (p?.raw ?? 0), 0));
  const advance = known("advance") ?? estimate;
  const net = known("net");
  const balance = advance == null ? null : round2((net ?? (gross - (withheld ?? 0))) - advance);
  const second = known("second") ?? (balance == null ? null : Math.max(0, balance));
  // Keep the original settlement model intact. Only estimated payments
  // are converted for presentation. Actual receipts are already take-home.
  const actualAdvance = known("advance") !== null, actualSecond = known("second") !== null;
  const displayAdvance = actualAdvance || advance === null ? advance : estimatedNet(advance);
  const monthly = earnedNet(gross, slip);
  const remainder = displayAdvance === null ? null : round2(monthly.amount - displayAdvance);
  const displaySecond = actualSecond ? second : remainder === null ? null : Math.max(0, remainder);
  const amount = (v: number | null) => v == null ? "нужна сумма аванса" : money(v);
  const secondLabel = actualSecond ? "получено" : monthly.actual && actualAdvance ? "остаток по листку" : "оценка при 13%";
  const text = [
    `Аванс (${actualAdvance ? "получено" : "оценка при 13%"}): ${amount(displayAdvance)}`,
    `Вторая выплата (${secondLabel}): ${amount(displaySecond)}`,
    ...(remainder != null && remainder < 0 ? ["Аванс превышает расчётную сумму"] : []),
  ].join("\n");
  return { advance, second, text, actualAdvance, actualSecond, displayAdvance, displaySecond, secondLabel };
}
