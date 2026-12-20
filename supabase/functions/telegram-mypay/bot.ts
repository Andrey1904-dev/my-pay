// Обработчик вебхука Telegram-бота CASE.PLACE SALARY.
// Вся логика вынесена в createBotHandler, чтобы её можно было тестировать без Deno:
// окружение, fetch и «сейчас» передаются снаружи.
//
import { manageFinance, payloadCategories, monthTransactions, sumAmount, type ExtraPayload } from "../_shared/telegram-finance.ts";
import { shiftComparisonText } from "../_shared/shift-comparison.ts";
import { selectJoke } from "../_shared/telegram-jokes.ts";

import {
  APP_URL,
  BOT_COMMANDS,
  bar,
  shiftMonthKey,
  Db,
  DEFAULT_SETTINGS,
  Telegram,
  WORK_END_MIN,
  WORK_START_MIN,
  addDays,
  newShift,
  calendarGrid,
  dateKeyInTz,
  escapeHtml,
  formatDateRu,
  integer,
  isWorkDay,
  minutesInTz,
  money,
  monthKeyOf,
  monthNameRu,
  monthRange,
  motivation,
  normalizeSettings,
  correctLegacyShift,
  parseInput,
  plural,
  shiftTimeText,
  earnedNet, earnedNetLine, estimatedNet, netMoney, NET_ESTIMATE, TAX_NOTE,
  summarizeMonth, settlement, explainShift, reviseShift, type Slip,

  type FetchLike,
  type Settings,
  type ShiftRow,
  type TelegramMessage,
  type TelegramUpdate,
} from "../_shared/mypay.ts";

export interface BotDeps {
  env: (key: string) => string | undefined;
  fetch: FetchLike;
  now?: () => Date;
  /** Куда писать необработанные ошибки (по умолчанию console.error). */
  logError?: (message: string, error: unknown) => void;
}

interface LinkRow {
  user_id: string;
  chat_id: number;
  username: string | null;
  first_name: string | null;
}

interface PrefRow {
  user_id: string;
  chat_id: number;
  enabled: boolean;
  reminder_hour: number;
}

interface Card {
  text: string;
  markup?: unknown;
}

const REMINDER_HOURS = [19, 20, 21, 22];

export const HELP_TEXT = [
  "❓ <b>Как пользоваться</b>", "",
  "Напиши целое число от 0 до 20 000, например <code>1 250</code>.",
  "Это итог за сегодня по Екатеринбургу. Новое число заменяет прежнее, а не прибавляется.",
  "Проверь большие числа перед отправкой: значения выше 20 000 не сохраняются.", "",
  "/today — сегодня · /month — месяц · /forecast — прогноз",
  "/calendar — календарь · /spent — расходы · /last — последняя смена",
  "/expense 350 обед — расход · /income 1000 подарок — доход",
  "/delete_expense ID — удалить операцию (ID указан в расходах)",
  "/settings — настройки · /notify_on и /notify_off — напоминания",
  "/unlink — отвязать аккаунт · /help — справка", "",
  `Основные разделы — на клавиатуре внизу. Праздничные смены и настройки: ${APP_URL}`,
].join("\n");

const LINK_HINT = [
  "👋 Привет! Это бот <b>CASE.PLACE SALARY</b>.",
  "",
  "Он записывает чехлы за смену, считает заработок — в том же аккаунте, что и приложение.",
  "",
  "Чтобы начать, привяжи аккаунт:",
  "1️⃣ Открой приложение → <b>Ещё</b> → <b>Telegram-бот</b>.",
  "2️⃣ Нажми «Получить код».",
  "3️⃣ Отправь сюда <code>/start КОД</code> или перейди по ссылке из приложения.",
].join("\n");

export function createBotHandler(deps: BotDeps) {
  const now = deps.now || (() => new Date());
  const logError = deps.logError || ((message, error) => console.error(message, error));

  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return json({ ok: true, service: "telegram-mypay" });

    const secret = deps.env("TELEGRAM_WEBHOOK_SECRET");
    if (!secret) return json({ ok: false, error: "TELEGRAM_WEBHOOK_SECRET is not set" }, 500);
    if (req.headers.get("x-telegram-bot-api-secret-token") !== secret) return json({ ok: false, error: "forbidden" }, 401);

    const token = deps.env("TELEGRAM_BOT_TOKEN");
    const url = deps.env("SUPABASE_URL");
    const key = deps.env("SUPABASE_SERVICE_ROLE_KEY");
    if (!token || !url || !key) return json({ ok: false, error: "missing env" }, 500);

    let update: TelegramUpdate;
    try {
      update = await req.json();
    } catch {
      return json({ ok: false, error: "bad json" }, 400);
    }

    const ctx = new BotContext(new Db(url, key, deps.fetch), new Telegram(token, deps.fetch), now, logError);
    try {
      if (update.callback_query) await ctx.handleCallback(update);
      else if (update.message) await ctx.handleMessage(update.message, update.update_id);
    } catch (err) {
      // Telegram повторяет доставку при не-2xx, поэтому логическую ошибку отвечаем 200 и сообщаем пользователю.
      const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
      logError("telegram-mypay error", err);
      if (update.callback_query) await ctx.tg.answerCallbackQuery(update.callback_query.id, "Не получилось, попробуй ещё раз");
      if (chatId) await ctx.tg.sendMessage(chatId, "⚠️ Не получилось обработать сообщение. Попробуй ещё раз через минуту.");
    }
    return json({ ok: true });
  };
}

class BotContext {
  db: Db;
  tg: Telegram;
  now: () => Date;
  logError: NonNullable<BotDeps["logError"]>;

  constructor(db: Db, tg: Telegram, now: () => Date, logError: NonNullable<BotDeps["logError"]>) {
    this.db = db;
    this.tg = tg;
    this.now = now;
    this.logError = logError;
  }

  todayKey() {
    return dateKeyInTz(this.now());
  }

  minutes() {
    return minutesInTz(this.now());
  }

  // ---------- сообщения ----------

  async handleMessage(msg: TelegramMessage, updateId: number) {
    if (msg.chat.type !== "private" || msg.from?.is_bot) return;
    const chatId = msg.chat.id;
    const text = (msg.text || "").trim();
    if (!text) return;

    const link = await this.db.one<LinkRow>("telegram_links", `chat_id=eq.${chatId}&select=user_id,chat_id,username,first_name`);
    await this.logEvent(link?.user_id ?? null, chatId, "in", text);

    const parsed = parseInput(text, this.todayKey());

    if (parsed.kind === "command" && parsed.name === "start") {
      await this.handleStart(msg, parsed.arg, link);
      return;
    }

    if (!link) {
      await this.reply(null, chatId, LINK_HINT);
      return;
    }

    this.db.update("telegram_links", `chat_id=eq.${chatId}`, { last_seen_at: this.now().toISOString() }).catch(() => undefined);

    const settings = await this.loadSettings(link.user_id);

    switch (parsed.kind) {
      case "command":
        await this.handleCommand(link, parsed.name, settings, parsed.arg, updateId);
        return;
      case "set":
        await this.handleCases(link, parsed.cases, settings, updateId);
        return;
      default:
        await this.reply(
          link.user_id,
          chatId,
          "🤔 Не понял. Пришли целое число от 0 до 20 000, например 1 250. Это итог за сегодня; новое число заменит прежнее. Справка: /help.",
        );
    }
  }

  async handleStart(msg: TelegramMessage, arg: string, link: LinkRow | null) {
    const chatId = msg.chat.id;
    const code = arg.trim().toUpperCase();
    this.tg.setMyCommands(BOT_COMMANDS).catch(() => undefined);
    if (!code) {
      if (link) {
        await this.reply(link.user_id, chatId, `✅ Telegram уже привязан. Пиши количество чехлов — и я всё посчитаю.\n\n${HELP_TEXT}`);
      } else {
        await this.reply(null, chatId, LINK_HINT);
      }
      return;
    }
    const nowIso = this.now().toISOString();
    const row = await this.db.one<{ code: string; user_id: string; expires_at: string }>(
      "telegram_link_codes",
      `code=eq.${encodeURIComponent(code)}&expires_at=gt.${encodeURIComponent(nowIso)}&select=code,user_id,expires_at`,
    );
    if (!row) {
      await this.reply(link?.user_id ?? null, chatId, "❌ Код не найден или уже истёк. Получи новый в приложении: «Ещё» → «Telegram-бот».");
      return;
    }
    // Один чат — один аккаунт, один аккаунт — один чат.
    await this.db.remove("telegram_pending_inputs", `chat_id=eq.${chatId}`);
    await this.db.remove("telegram_preferences", `chat_id=eq.${chatId}`);
    await this.db.remove("telegram_links", `chat_id=eq.${chatId}`);
    await this.db.remove("telegram_links", `user_id=eq.${row.user_id}`);
    await this.db.insert("telegram_links", {
      user_id: row.user_id,
      chat_id: chatId,
      username: msg.from?.username ?? null,
      first_name: msg.from?.first_name ?? null,
      linked_at: nowIso,
      last_seen_at: nowIso,
    });
    await this.db.remove("telegram_link_codes", `user_id=eq.${row.user_id}`);
    await this.db.upsert("telegram_preferences", { user_id: row.user_id, chat_id: chatId, enabled: true, updated_at: nowIso }, "user_id");
    const name = msg.from?.first_name ? `, ${escapeHtml(msg.from.first_name)}` : "";
    await this.reply(
      row.user_id,
      chatId,
      [
        `🎉 Готово${name}! Telegram привязан к аккаунту.`,
        "",
        "Теперь просто пиши итог за смену — например <code>1250</code>. Следующее число заменит предыдущее.",
        "",
        "Разделы доступны на клавиатуре внизу. /help — справка.",
      ].join("\n"),
        );
  }

  async handleCommand(link: LinkRow, name: string, settings: Settings, arg = "", updateId = 0) {
    const chatId = link.chat_id;
    const today = this.todayKey();
    const requestedMonth = /^cal_([0-9]{4})_(0[1-9]|1[0-2])$/.exec(name);
    if (requestedMonth) { arg = `${requestedMonth[1]}-${requestedMonth[2]}`; name = "calendar"; }
    switch (name) {
      case "help":
        await this.reply(link.user_id, chatId, HELP_TEXT);
        return;
      case "menu":
        await this.reply(link.user_id, chatId, HELP_TEXT);
        return;
      case "settings":
        await this.sendCard(link, await this.menuCard(link, settings));
        return;
      case "today":
        await this.sendCard(link, await this.todayCard(link, settings));
        return;
      case "month":
        await this.sendCard(link, await this.monthCard(link, settings));
        return;
      case "forecast":
        await this.sendCard(link, await this.forecastCard(link, settings));
        return;
      case "calendar": {
        const month = arg || monthKeyOf(today);
        if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || month < "1900-01" || month > "2100-12") {
          await this.reply(link.user_id, chatId, "Укажи месяц: /calendar 2026-10. Или нажми «📅 Календарь» для текущего месяца.");
          return;
        }
        await this.sendCard(link, await this.calendarCard(link, settings, month));
        return;
      }
      case "spent":
      case "expenses":
      case "finance":
        await this.sendCard(link, await this.spentCard(link, settings));
        return;
      case "expense":
      case "income":
      case "delete_expense":
        await this.handleFinance(link, name, arg, updateId);
        return;
      case "last": {
        const last = await this.db.one<ShiftRow>("shifts", `user_id=eq.${link.user_id}&work_date=lte.${today}&order=work_date.desc&select=*`);
        if (!last) {
          await this.reply(link.user_id, chatId, "Пока нет ни одной смены. Напиши число чехлов — и она появится.");
          return;
        }
        await this.reply(
          link.user_id,
          chatId,
          [
            `🗓 <b>${formatDateRu(last.work_date)}</b>${last.is_holiday ? " · праздничная" : ""}`,
            `📦 ${integer(last.cases)} ${plural(last.cases, "чехол", "чехла", "чехлов")}`,
            `💰 <b>${netMoney(last.total_pay)}</b> — ${explainShift(last)}`,
          ].join("\n"),
        );
        return;
      }
      case "undo":
      case "holiday":
        await this.reply(link.user_id, chatId, `Для исправления итога отправь новое число. Праздничную ставку можно изменить в приложении: ${APP_URL}`);
        return;
      case "notify_on":
      case "notify_off": {
        const enabled = name === "notify_on";
        await this.db.upsert("telegram_preferences", { user_id: link.user_id, chat_id: chatId, enabled, updated_at: this.now().toISOString() }, "user_id");
        await this.reply(link.user_id, chatId, enabled ? "🔔 Напоминания включены: напишу вечером перед рабочим днём и напомню внести чехлы после смены." : "🔕 Напоминания выключены.");
        return;
      }
      case "unlink":
        await this.db.remove("telegram_pending_inputs", `chat_id=eq.${chatId}`);
        await this.db.remove("telegram_preferences", `chat_id=eq.${chatId}`);
        await this.db.remove("telegram_links", `chat_id=eq.${chatId}`);
        await this.reply(link.user_id, chatId, "🔓 Telegram отвязан. Данные в приложении сохранены. Чтобы привязать снова — получи новый код в приложении.");
        return;
      default:
        await this.reply(link.user_id, chatId, `Не знаю команду /${escapeHtml(name)}. Список — /help`);
    }
  }

  // ---------- ввод чехлов ----------

  async handleCases(link: LinkRow, cases: number, settings: Settings, updateId: number) {
    const date = this.todayKey();
    // Use raw stored amounts and version: do not rewrite historical tariff snapshots.
    const current = await this.db.one<ShiftRow>("shifts", `user_id=eq.${link.user_id}&work_date=eq.${date}&select=*`);
    let shift = newShift(link.user_id, date, cases, current?.is_holiday ?? false, settings);
    if (current) {
      const revised = reviseShift(current, shift.cases);
      if (!revised) {
        await this.reply(link.user_id, link.chat_id, "Нет сохранённого тарифа. Смена не изменена.");
        return;
      }
      shift = revised;
    }
    const result = await this.db.rpc<{ status: string; shift?: ShiftRow }>("telegram_save_daily_v2", {
      p_update_id: updateId, p_chat_id: link.chat_id, p_user_id: link.user_id,
      p_date: date, p_expected: current?.updated_at ?? null, p_shift: shift,
    });
    if (result.status === "duplicate") return;
    if (result.status === "conflict") {
      await this.reply(link.user_id, link.chat_id, "⚠️ Смена успела измениться в приложении или другом сообщении. Ничего не перезаписано. Проверь итог и отправь нужное число ещё раз.");
      return;
    }
    if (!result.shift) throw new Error("Missing saved shift");
    const status = result.status === "created" ? "Смена сохранена!" : "Информация обновлена!";
    // A row in shifts is an actually saved shift, even with zero cases. Schedule
    // overrides live separately. Read the historical amount verbatim: no legacy
    // tariff correction, date window, schedule filter or current-day comparison.
    const previous = await this.db.one<Pick<ShiftRow, "total_pay">>("shifts",
      `user_id=eq.${link.user_id}&work_date=lt.${date}&order=work_date.desc&select=total_pay`,
    ).catch(error => {
      // Saving already succeeded. An optional comparison read must not turn its
      // confirmation into a misleading save error or cause another write.
      this.logError("telegram previous shift comparison unavailable", error);
      return null;
    });
    const comparison = shiftComparisonText(estimatedNet(result.shift.total_pay), previous ? estimatedNet(previous.total_pay) : null);
    await this.reply(link.user_id, link.chat_id, [
      `✅ ${status}`, `💰 Заработано: ${netMoney(result.shift.total_pay)}\n${explainShift(result.shift)}`,
      ...(comparison ? [comparison] : []), `«${escapeHtml(selectJoke(cases))}»`,
    ].join("\n\n"));
  }

  // Restore only read-only navigation. Legacy quick-add and shift mutations stay inert.
  async handleCallback(update: TelegramUpdate) {
    const cq = update.callback_query!;
    if (cq.message?.chat.type !== "private") return;
    const chatId = cq.message.chat.id;
    const messageId = cq.message.message_id;
    const link = await this.db.one<LinkRow>("telegram_links", `chat_id=eq.${chatId}&select=user_id,chat_id,username,first_name`);
    if (!link) { await this.tg.answerCallbackQuery(cq.id, "Сначала привяжи аккаунт через /start"); return; }
    const data = cq.data || "";
    const settings = await this.loadSettings(link.user_id);
    let card: Card | null = null;
    if (/^cal:[0-9]{4}-(0[1-9]|1[0-2])$/.test(data)) {
      const month = data.slice(4);
      if (month >= "1900-01" && month <= "2100-12") card = await this.calendarCard(link, settings, month);
    } else if (data.startsWith("v:")) {
      switch (data.slice(2)) {
        case "today": card = await this.todayCard(link, settings); break;
        case "month": card = await this.monthCard(link, settings); break;
        case "forecast": card = await this.forecastCard(link, settings); break;
        case "calendar": card = await this.calendarCard(link, settings, monthKeyOf(this.todayKey())); break;
        case "spent": card = await this.spentCard(link, settings); break;
        case "settings": card = await this.menuCard(link, settings); break;
        case "help": card = { text: HELP_TEXT }; break;
      }
    }
    if (card) {
      await this.tg.answerCallbackQuery(cq.id);
      await this.tg.editMessageText(chatId, messageId, card.text, card.markup ?? { inline_keyboard: [] });
      return;
    }
    await this.tg.answerCallbackQuery(cq.id, "Отправь итог за сегодня числом. Разделы — на нижней клавиатуре.");
    await this.tg.call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
  }

  // ---------- карточки ----------

  async todayCard(link: LinkRow, settings: Settings, delta = 0): Promise<Card> {
    const today = this.todayKey();
    const shift = await this.loadShift(link.user_id, today);
    return { text: this.todayText(shift, settings, today, delta) };
  }

  todayText(shift: ShiftRow | null, settings: Settings, today: string, delta = 0): string {
    const minutes = this.minutes();
    const work = isWorkDay(today, settings);
    const head = `📦 <b>Сегодня · ${formatDateRu(today, { weekday: "short", day: "numeric", month: "long" })}</b>`;
    const scheduleLine = work === null ? "" : work ? "📅 По графику — рабочий день" : "📅 По графику — выходной";
    if (!shift) {
      return [head, scheduleLine, "", `Предварительно за обычный выход без сдельщины: ${netMoney(newShift("", "", 0, false, settings).total_pay)}. ${NET_ESTIMATE}.`, "Смена за сегодня ещё не внесена. Напиши число чехлов — и я посчитаю заработок.", "", shiftTimeText(minutes)].filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== "")).join("\n");
    }
    const deltaText = delta > 0 ? ` (+${integer(delta)})` : delta < 0 ? ` (−${integer(-delta)})` : "";
    const lines = [
      head,
      [scheduleLine, shift.is_holiday ? "🎉 Праздничная ставка" : ""].filter(Boolean).join(" · "),
      "✅ Смена внесена",
      "",
      `Упаковано: <b>${integer(shift.cases)}</b> ${plural(shift.cases, "чехол", "чехла", "чехлов")}${deltaText}`,
      motivation(shift.cases),
      "",
      `💰 За смену: <b>${netMoney(shift.total_pay)}</b>`,
      `<blockquote>${explainShift(shift)}</blockquote>`,
      shiftTimeText(minutes),
    ];
    const pace = this.paceText(shift, minutes);
    if (pace) lines.push(pace);
    return lines.filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== "")).join("\n");
  }

  /** Темп: сколько чехлов получится к 19:00, если продолжать так же. */
  paceText(shift: ShiftRow, minutes: number): string {
    const elapsed = minutes - WORK_START_MIN;
    if (shift.cases <= 0 || elapsed < 60 || minutes >= WORK_END_MIN) return "";
    const projected = Math.round(shift.cases / elapsed * (WORK_END_MIN - WORK_START_MIN));
    if (projected <= shift.cases) return "";
    const estimate = reviseShift(shift, projected);
    if (!estimate) return "";
    return `📈 Темп: ≈ ${integer(projected)} ${plural(projected, "чехол", "чехла", "чехлов")} к 19:00 — это ${netMoney(estimate.total_pay)}`;
  }

  async monthCard(link: LinkRow, settings: Settings): Promise<Card> {
    const today = this.todayKey();
    const rows = await this.loadMonth(link.user_id, today);
    const slip = await this.loadSlip(link.user_id, monthKeyOf(today));
    const pay = slip === null ? "Листок недоступен" : settlement(rows, today, slip).text;
    return { text: this.monthText(rows, settings, today, slip ?? undefined) + "\n\n" + pay };
  }

  async loadSlip(user: string, month: string) {
    const payload = await this.loadPayload(user).catch(() => null);
    if (!payload) return null;
    const slips = payload.slips as Record<string, Slip> | undefined;
    return slips?.[month] ?? {};
  }

  monthText(rows: ShiftRow[], settings: Settings, today: string, slip?: Slip): string {
    const s = summarizeMonth(rows, today, settings);
    if (s.forecast === null) return `📊 <b>${monthNameRu(today)}</b>\n\nСмен пока нет. Первая внесённая смена запустит статистику.\n${earnedNetLine(0, slip)}`;
    const lines = [
      `📊 <b>${monthNameRu(today)}</b>`,
      "",
      `💰 Заработано: ${earnedNetLine(s.total, slip)}`,
      `🧾 ${s.shifts} ${plural(s.shifts, "смена", "смены", "смен")} · ${integer(s.cases)} ${plural(s.cases, "чехол", "чехла", "чехлов")}`,
      `📈 Средняя смена: ${netMoney(s.avg)}`,
    ];
    if (s.planned) lines.push(`В прогнозе уже записано: ${netMoney(s.planned)}`);
    if (s.best) lines.push(`🏆 Лучшая: ${netMoney(s.best.total_pay)} (${formatDateRu(s.best.work_date, { day: "numeric", month: "long" })})`);
    lines.push(`🔮 Прогноз месяца: ${netMoney(s.forecast)}${s.remainingWorkDays ? ` (впереди ${s.remainingWorkDays} ${plural(s.remainingWorkDays, "смена", "смены", "смен")})` : ""}`);
    lines.push(NET_ESTIMATE, TAX_NOTE);
    return lines.join("\n");
  }

  async forecastCard(link: LinkRow, settings: Settings): Promise<Card> {
    const today = this.todayKey();
    const rows = await this.loadMonth(link.user_id, today);
    const slip = await this.loadSlip(link.user_id, monthKeyOf(today));
    return { text: this.forecastText(rows, settings, today, slip ?? undefined) };
  }

  forecastText(rows: ShiftRow[], settings: Settings, today: string, slip?: Slip): string {
    const s = summarizeMonth(rows, today, settings);
    const { to } = monthRange(today);
    if (s.forecast === null) {
      return `🔮 Прогноз появится после первой внесённой смены в этом месяце.\n${earnedNetLine(0, slip)}`;
    }
    const lines = [
      `🔮 <b>Прогноз на ${monthNameRu(today)}</b>`,
      "",
      `Уже заработано: ${earnedNetLine(s.total, slip)}`,
      ...(s.planned ? [`Записано заранее: ${netMoney(s.planned)}`] : []),
      settings.schedule_start
        ? `Осталось без записи по графику 2/2: ${s.remainingWorkDays} ${plural(s.remainingWorkDays, "смена", "смены", "смен")} до ${formatDateRu(to, { day: "numeric", month: "long" })}`
        : "График не задан — укажи начало графика в настройках приложения, чтобы учесть будущие смены",
      `При расчётной смене ${netMoney(s.projected)} итог составит ≈ <b>${netMoney(s.forecast)}</b>`,
      NET_ESTIMATE, TAX_NOTE,
    ];
    lines.push(`📅 Завтра: ${nextDayText(addDays(today, 1), settings)}`);
    return lines.join("\n");
  }

  async calendarCard(link: LinkRow, settings: Settings, monthKey: string): Promise<Card> {
    const today = this.todayKey();
    const { from, to } = monthRange(`${monthKey}-01`);
    const rows = await this.db.select<ShiftRow>("shifts", `user_id=eq.${link.user_id}&work_date=gte.${from}&work_date=lte.${to}&order=work_date.asc&select=*`).then(rows => rows.map(correctLegacyShift));
    const saved = new Set(rows.map((r) => r.work_date));
    const earned = rows.filter(r => r.work_date <= today);
    const { total, cases } = summarizeMonth(earned, today, settings);
    let planned = 0;
    if (settings.schedule_start) {
      for (let k = from; k <= to; k = addDays(k, 1)) if (isWorkDay(k, settings) && !saved.has(k) && k >= today) planned++;
    }
    const lines = [
      `📅 <b>${monthNameRu(`${monthKey}-01`)}</b>`,
      `<pre>${calendarGrid(monthKey, saved, settings, today)}</pre>`,
      "▪ смена внесена · рабочий по графику ▸ сегодня",
      "",
      earned.length ? `🧾 ${earned.length} ${plural(earned.length, "смена", "смены", "смен")} · ${integer(cases)} ${plural(cases, "чехол", "чехла", "чехлов")}` : "Отработанных смен пока нет.",
    ];
    if (monthKey <= monthKeyOf(today)) {
      const slip = await this.loadSlip(link.user_id, monthKey);
      lines.push(earnedNetLine(total, slip ?? undefined), "", slip === null ? "Листок недоступен" : settlement(rows,today,slip).text);
    }
    if (planned && monthKey >= monthKeyOf(today)) lines.push(`⏳ Впереди по графику: ${planned} ${plural(planned, "смена", "смены", "смен")}`);
    const prev = shiftMonthKey(monthKey, -1), next = shiftMonthKey(monthKey, 1);
    lines.push("", `◀️ /cal_${prev.replace("-", "_")} · /calendar · /cal_${next.replace("-", "_")} ▶️`);
    return {
      text: lines.join("\n"),
      markup: { inline_keyboard: [[
        { text: "◀️", callback_data: `cal:${prev}` },
        { text: "Текущий месяц", callback_data: "v:calendar" },
        { text: "▶️", callback_data: `cal:${next}` },
      ]] },
    };
  }

  async spentCard(link: LinkRow, settings: Settings): Promise<Card> {
    const today = this.todayKey();
    const monthPrefix = monthKeyOf(today);
    const payload = await this.loadPayload(link.user_id);
    const categories = payloadCategories(payload);
    const expenses = monthTransactions(payload, monthPrefix, "expense");
    const income = monthTransactions(payload, monthPrefix, "income");
    const rows = await this.loadMonth(link.user_id, today);
    const slip = (payload.slips as Record<string, Slip> | undefined)?.[monthPrefix];
    const {amount: earned, label} = earnedNet(summarizeMonth(rows, today, settings).total, slip);
    const spent = sumAmount(expenses);
    const { daysInMonth } = monthRange(today);
    const remainingDays = Math.max(1, daysInMonth - Number(today.slice(8, 10)) + 1);
    const free = earned - spent;
    const lines = [
      `💸 <b>Расходы · ${monthNameRu(today)}</b>`,
      "",
      `Потрачено: <b>${money(spent)}</b>${earned > 0 ? ` из ${money(earned)} (${label})` : ""}${income.length ? ` · доходы ${money(sumAmount(income))}` : ""}`,
      free >= 0 ? `Свободно: <b>${money(free)}</b> · ≈ ${money(free / remainingDays)} в день до конца месяца` : `⚠️ Перерасход: <b>−${money(-free)}</b>`,
    ];
    if (expenses.length) {
      const byCat = new Map<string, number>();
      for (const t of expenses) byCat.set(t.category || "Другое", (byCat.get(t.category || "Другое") || 0) + Math.max(0, Number(t.amount) || 0));
      const top = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7);
      lines.push("");
      for (const [name, sum] of top) {
        const cat = categories.find((c) => c.name === name);
        const emoji = cat?.emoji || "🏷️";
        if (cat && cat.limit > 0) {
          const pct = Math.round(sum / cat.limit * 100);
          lines.push(`${escapeHtml(emoji)} ${escapeHtml(name)} — <b>${money(sum)}</b> из ${money(cat.limit)}${pct >= 100 ? " ⚠️" : ""}`);
          lines.push(`${bar(sum / cat.limit)} ${pct}%`);
        } else {
          lines.push(`${escapeHtml(emoji)} ${escapeHtml(name)} — <b>${money(sum)}</b>`);
        }
      }
      const last = [...expenses].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, 3);
      lines.push("", "Последние:");
      for (const t of last) lines.push(`• ${formatDateRu(t.date, { day: "numeric", month: "short" })} · ${escapeHtml(t.category || "Другое")}${t.note ? ` · ${escapeHtml(t.note)}` : ""} — ${money(t.amount)} · ID <code>${escapeHtml(t.id)}</code>`);
    } else {
      lines.push("", "Расходов в этом месяце ещё нет.");
    }
    lines.push("", "Добавить: <code>/expense 350 обед</code> · доход: <code>/income 1000 подарок</code>\nУдалить: <code>/delete_expense ID</code>");
    return { text: lines.join("\n") };
  }

  async menuCard(link: LinkRow, settings: Settings): Promise<Card> {
    const pref = await this.loadPref(link);
    const lines = [
      "⚙️ <b>Настройки</b>",
      "",
      `Ставка ${money(newShift("", "", 0, false, settings).base_pay)} · праздничная ${money(newShift("", "", 0, true, settings).base_pay)}`,
      `Чехол ${money(settings.case_price)} × ${integer(settings.piece_percent)}%`,
      settings.schedule_start ? `График 2/2 с ${formatDateRu(settings.schedule_start, { day: "numeric", month: "long" })}` : "График 2/2 не задан",
      "",
      pref.enabled ? `🔔 Напоминания включены: вечером в ${pref.reminder_hour}:00 перед рабочим днём и в 19:00, если смена не внесена.` : "🔕 Напоминания выключены.",
      "",
      "/notify_on · /notify_off — включить или выключить напоминания.",
      "/help — справка · /last — последняя смена · /unlink — отвязать Telegram.",
      "Ставки, график и праздничные смены меняются в приложении.",
      APP_URL,
    ];
    return {
      text: lines.join("\n"),
    };
  }

  async handleFinance(link: LinkRow, kind: string, arg: string, updateId: number) {
    const text = await manageFinance(this.db, link.user_id, kind, arg, updateId, this.now());
    if (text) await this.reply(link.user_id, link.chat_id, text);
  }

  async loadPayload(userId: string): Promise<ExtraPayload> {
    return (await this.db.one<{ payload: ExtraPayload }>("user_app_data", `user_id=eq.${userId}&select=payload`))?.payload ?? {};
  }

  // ---------- данные ----------

  async loadSettings(userId: string): Promise<Settings> {
    const row = await this.db.one<Partial<Settings>>("settings", `user_id=eq.${userId}&select=base_pay,holiday_pay,case_price,piece_percent,schedule_start`);
    return normalizeSettings(row ?? DEFAULT_SETTINGS);
  }

  async loadPref(link: LinkRow): Promise<PrefRow> {
    const row = await this.db.one<Partial<PrefRow>>("telegram_preferences", `user_id=eq.${link.user_id}&select=user_id,chat_id,enabled,reminder_hour`).catch(() => null);
    const hour = Number(row?.reminder_hour);
    return { user_id: link.user_id, chat_id: link.chat_id, enabled: row ? row.enabled !== false : true, reminder_hour: REMINDER_HOURS.includes(hour) ? hour : Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 21 };
  }

  loadShift(userId: string, key: string): Promise<ShiftRow | null> {
    return this.db.one<ShiftRow>("shifts", `user_id=eq.${userId}&work_date=eq.${key}&select=*`).then(s => s ? correctLegacyShift(s) : null);
  }

  loadMonth(userId: string, key: string): Promise<ShiftRow[]> {
    const { from, to } = monthRange(key);
    return this.db.select<ShiftRow>("shifts", `user_id=eq.${userId}&work_date=gte.${from}&work_date=lte.${to}&order=work_date.asc&select=*`).then(rows => rows.map(correctLegacyShift));
  }

  // ---------- отправка ----------

  async reply(userId: string | null, chatId: number, text: string) {
    await this.tg.sendMessage(chatId, text);
    await this.logEvent(userId, chatId, "out", text);
  }

  /** Карточка новым сообщением; `note` — короткая строка над карточкой (результат действия). */
  async sendCard(link: LinkRow, card: Card, note?: string) {
    const text = note ? `${note}\n\n${card.text}` : card.text;
    // A sendMessage can carry only one kind of reply_markup. Keep the persistent
    // keyboard and use short clickable calendar commands in this single reply.
    // Legacy inline calendar messages remain editable through handleCallback.
    await this.reply(link.user_id, link.chat_id, text);
  }

  async logEvent(userId: string | null, chatId: number, direction: "in" | "out", message: string) {
    try {
      await this.db.insert("telegram_bot_events", { user_id: userId, chat_id: chatId, direction, message: message.slice(0, 2000) });
    } catch {
      // Журнал — не критичен.
    }
  }
}

function nextDayText(key: string, settings: Settings): string {
  const w = isWorkDay(key, settings);
  if (w === null) return `${formatDateRu(key, { weekday: "long", day: "numeric", month: "long" })}`;
  return w ? `рабочий день, начало в 08:00` : `выходной по графику`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
