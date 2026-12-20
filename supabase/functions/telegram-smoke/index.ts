// Temporary, service-key-only production verification. Deploy explicitly, invoke
// once, then DELETE this Edge Function. Never scheduled. No real chat is used.
import { createBotHandler } from "../telegram-mypay/bot.ts";
import { createRemindersHandler } from "../telegram-reminders/reminders.ts";
import { dateKeyInTz, addDays, Db, money, MAIN_KEYBOARD } from "../_shared/mypay.ts";
import { selectJoke, THRESHOLD_JOKES, BELOW_500_JOKE, ABOVE_4000_JOKE, validateJokeRegistry } from "../_shared/telegram-jokes.ts";

declare const Deno: { env: { get(key: string): string | undefined }; serve(handler: (req: Request) => Promise<Response>): void };

Deno.serve(async req => {
  const env = (key: string) => Deno.env.get(key);
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY")!;
  const url = env("SUPABASE_URL")!;
  const authorization = req.headers.get("authorization") || "";
  if (req.method !== "POST" || !authorization.startsWith("Bearer ")) return Response.json({ ok: false }, { status: 401 });
  // A rotated service key and the runtime-injected key need not be byte-identical.
  // Validate the caller with PostgREST against a private, service-only table.
  // limit=0 returns no account data. anon/authenticated have no SELECT grant.
  const access = await fetch(`${url}/rest/v1/telegram_processed_updates?select=update_id&limit=0`, {
    headers: { apikey: authorization.slice(7), authorization },
  });
  if (!access.ok) return Response.json({ ok: false }, { status: 401 });
  const db = new Db(url, serviceKey, fetch);
  let userId: string | undefined;
  const checks: string[] = [];
  const assert = (condition: unknown, label: string) => { if (!condition) throw new Error(label); checks.push(label); };
  const admin = async (path: string, method: string, body?: unknown) => {
    const res = await fetch(`${url}/auth/v1/admin/${path}`, { method, headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error(`Test account admin operation: ${res.status}`);
    return res.status === 204 ? null : res.json();
  };
  let error: string | undefined;
  let cleaned = false;
  try {
    validateJokeRegistry();
    assert(Object.keys(THRESHOLD_JOKES).length === 141 && new Set([...Object.values(THRESHOLD_JOKES), BELOW_500_JOKE, ABOVE_4000_JOKE]).size === 143, "143 unique reactions in deployed verification bundle");
    // Read-only Telegram health checks. Never alter the webhook or send to a real chat.
    const token = env("TELEGRAM_BOT_TOKEN")!;
    const me = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json();
    assert(me.ok && me.result?.is_bot, "Telegram Bot API getMe succeeds");
    const webhook = await (await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`)).json();
    assert(webhook.ok && webhook.result?.url === `${url}/functions/v1/telegram-mypay`, "Telegram webhook still targets production function");
    const password = crypto.randomUUID();
    const created = await admin("users", "POST", { email: `mypay-smoke-${crypto.randomUUID()}@example.invalid`, password, email_confirm: true });
    userId = created.id;
    // Telegram chat IDs have at most 52 significant bits. This safe JS integer
    // exceeds that range and cannot address a real Telegram user or group.
    const chatId = 8_000_000_000_000_000 + Math.floor(Math.random() * 1_000_000);
    await db.insert("settings", { user_id: userId, base_pay: 2415, holiday_pay: 4600, case_price: 7, piece_percent: 25, schedule_start: dateKeyInTz(new Date()) });
    await db.insert("telegram_links", { user_id: userId, chat_id: chatId });
    const messages: { text: string; reply_markup?: unknown }[] = [];
    const edits: { text?: string; reply_markup?: { inline_keyboard?: { callback_data?: string }[][] } }[] = [];
    const interceptedFetch: typeof fetch = async (input, init) => {
      const target = new URL(String(input));
      if (target.hostname === "api.telegram.org") {
        const payload = JSON.parse(String(init?.body));
        if (target.pathname.endsWith("/sendMessage")) messages.push(payload);
        if (target.pathname.endsWith("/editMessageText") || target.pathname.endsWith("/editMessageReplyMarkup")) edits.push(payload);
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      // Reminder scan is restricted to this test account before any DB access.
      if (target.pathname === "/rest/v1/telegram_preferences") {
        target.searchParams.set("user_id", `eq.${userId}`);
        return fetch(target, init);
      }
      return fetch(input, init);
    };
    const now = new Date();
    const date = dateKeyInTz(now);
    const bot = createBotHandler({ env, fetch: interceptedFetch, now: () => now, logError: () => {} });
    const makeUpdate = (text: string) => ({ update_id: -1, message: { message_id: 1, text, from: { id: chatId, is_bot: false }, chat: { id: chatId, type: "private" } } });
    // Unique IDs outside Telegram's signed 32-bit update ID range, but valid bigint.
    // They cannot collide with actual Telegram updates.
    let updateId = 4_000_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
    const post = (update: unknown) => new Request(`${url}/functions/v1/telegram-mypay`, { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": env("TELEGRAM_WEBHOOK_SECRET")! }, body: JSON.stringify(update) });
    const send = async (text: string) => { const update = { ...makeUpdate(text), update_id: updateId++ }; await bot(post(update)); return update; };
    const row = () => db.one<{ cases: number; total_pay: number; updated_at: string }>("shifts", `user_id=eq.${userId}&work_date=eq.${date}&select=*`);
    await send("/start");
    assert(JSON.stringify(messages.at(-1)?.reply_markup) === JSON.stringify(MAIN_KEYBOARD), "/start shows exact persistent 2x3 keyboard");
    await send("1200");
    assert((await row())?.total_pay === 4515, "create shift and calculate 4515 RUB");
    assert(!messages.at(-1)?.text.includes("прошлой смены") && !messages.at(-1)?.text.includes("в прошлую смену"), "first saved shift omits comparison");
    const replace = await send("500");
    assert((await row())?.cases === 500 && (await row())?.total_pay === 3290, "replace 1200 with 500 and calculate 3290 RUB");
    assert(messages.at(-1)?.text.includes(selectJoke(500)), "threshold joke matches");
    assert(!messages.at(-1)?.text.includes("Упаковано:"), "no quantity line");
    const savedVersion = (await row())?.updated_at;
    await send("500");
    assert((await row())?.updated_at === savedVersion && messages.at(-1)?.text.includes("Информация обновлена"), "same total does not update shift");
    await send("1250");
    await bot(post(replace));
    assert((await row())?.cases === 1250, "delayed duplicate cannot revert newer total");
    // Invoke the real deployed webhook with the impossible test chat ID.
    // Its attempted reply is rejected by Telegram, never delivered to a person.
    const live = { ...makeUpdate("525"), update_id: updateId++ };
    const response = await fetch(post(live));
    assert(response.ok && (await row())?.cases === 525 && (await row())?.total_pay === 3333.75, "deployed webhook writes test account correctly");
    // PWA reads via a real authenticated user's JWT, not the service role.
    const signed = await fetch(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: serviceKey, "content-type": "application/json" }, body: JSON.stringify({ email: created.email, password }) });
    if (!signed.ok) throw new Error("Test account sign-in failed");
    const session = await signed.json();
    const pwaRead = await fetch(`${url}/rest/v1/shifts?user_id=eq.${userId}&select=*`, { headers: { apikey: serviceKey, authorization: `Bearer ${session.access_token}` } });
    const pwaRows = await pwaRead.json();
    assert(pwaRead.ok && pwaRows.length === 1 && pwaRows[0].cases === 525, "authenticated PWA read sees deployed Telegram total through RLS");
    const count = await db.select("shifts", `user_id=eq.${userId}&select=*`);
    assert(count.length === 1, "one shared Supabase row, no duplicate shifts");
    assert(messages.every(m => JSON.stringify(m.reply_markup) === JSON.stringify(MAIN_KEYBOARD)), "saved totals keep the six-button keyboard without inline actions");
    for (const [label, needle] of [["📦 Сегодня", "Сегодня"], ["📊 Месяц", "Заработано"], ["🔮 Прогноз", "Уже заработано"], ["📅 Календарь", "<pre>"], ["💸 Расходы", "Расходы ·"], ["⚙️ Ещё", "Настройки"]]) {
      const before = messages.length;
      await send(label);
      assert(messages.length === before + 1 && messages.at(-1)!.text.includes(needle) && (label.includes("Календарь") || JSON.stringify(messages.at(-1)!.reply_markup) === JSON.stringify(MAIN_KEYBOARD)), `section ${label} opens once with main keyboard`);
    }
    await send("📅 Календарь");
    assert(JSON.stringify(messages.at(-1)?.reply_markup).includes("cal:"), "calendar has month navigation without replacing persistent keyboard");
    const previousMonth = new Date(`${date.slice(0, 7)}-01T00:00:00Z`); previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
    const month = previousMonth.toISOString().slice(0, 7);
    await bot(post({ update_id: updateId++, callback_query: { id: "smoke-calendar", from: { id: chatId }, data: `cal:${month}`, message: { message_id: 1, chat: { id: chatId, type: "private" } } } }));
    assert(edits.at(-1)?.text?.includes("<pre>"), "calendar callback renders existing grid");
    const expense = await send("/expense 350 обед");
    const finance = () => db.one<{ payload: { transactions: { id: string; amount: number }[] } }>("user_app_data", `user_id=eq.${userId}&select=payload`);
    assert((await finance())?.payload.transactions[0]?.amount === 350, "explicit expense command saves test ledger");
    const beforeReplay = messages.length;
    await bot(post(expense));
    assert(messages.length === beforeReplay && (await finance())?.payload.transactions.length === 1, "expense update replay is silent and idempotent");
    await send("💸 Расходы");
    assert(messages.at(-1)?.text.includes("350"), "expense view reads shared payload");
    await send(`/delete_expense tg_update_${expense.update_id}`);
    assert((await finance())?.payload.transactions.length === 0, "explicit expense deletion affects test account only");
    await db.insert("telegram_preferences", { user_id: userId, chat_id: chatId, enabled: true, reminder_hour: 21 });
    const reminder = createRemindersHandler({ env, fetch: interceptedFetch, now: () => new Date(`${date}T14:05:00Z`) });
    const remind = () => new Request(`${url}/functions/v1/telegram-reminders`, { method: "POST", headers: { authorization: `Bearer ${serviceKey}` } });
    const reminderResponse = await reminder(remind());
    const report = await reminderResponse.json();
    assert(report.checked === 1 && report.sent === 0, "saved shift suppresses entry reminder in isolated cron scan");
    assert(messages.some(m => m.text.includes(money(3290))), "actual calculated salary appears in reply");
    const previousDate = addDays(date, -5);
    await db.insert("shifts", { user_id: userId, work_date: previousDate, cases: 500, is_holiday: false, base_pay: 3000, piece_pay: 1000.25, total_pay: 4000.25 });
    await db.insert("shifts", { user_id: userId, work_date: addDays(date, 2), cases: 1000, is_holiday: true, base_pay: 4600, piece_pay: 1750, total_pay: 6350 });
    await send("1000");
    assert(messages.at(-1)?.text.includes(`📈 На ${money(164.75)} больше прошлой смены!`), "comparison skips gaps and future shifts, preserving historical kopecks");
    await send("500");
    assert(messages.at(-1)?.text.includes(`📉 На ${money(710.25)} меньше прошлой смены!`), "updated total compares to historical shift, not today's old version");
    await db.update("shifts", `user_id=eq.${userId}&work_date=eq.${previousDate}`, { total_pay: 3290 });
    await send("500");
    assert(messages.at(-1)?.text.includes("🟰 Столько же, сколько в прошлую смену!"), "equal money uses equality message");
    await db.update("shifts", `user_id=eq.${userId}&work_date=eq.${previousDate}`, { cases: 1000, base_pay: 2415, piece_pay: 2012.5, total_pay: 4427.5 });
    const liveComparison = { ...makeUpdate("1000"), update_id: updateId++ };
    const comparedResponse = await fetch(post(liveComparison));
    const comparedEvent = await db.one<{ message: string }>("telegram_bot_events", `user_id=eq.${userId}&direction=eq.out&order=id.desc&select=message`);
    assert(comparedResponse.ok && comparedEvent?.message.includes(`📉 На ${money(262.5)} меньше прошлой смены!`), "real deployed webhook logs correct comparison using raw historical legacy total");
    const synced = await fetch(`${url}/rest/v1/shifts?user_id=eq.${userId}&work_date=eq.${date}&select=*`, { headers: { apikey: serviceKey, authorization: `Bearer ${session.access_token}` } });
    const syncedRows = await synced.json();
    assert(synced.ok && syncedRows[0]?.total_pay === 4165, "PWA authenticated read sees the compared Telegram total");
    // Exercise every required boundary through the actual deployed webhook.
    // Each write is scoped to our disposable account and impossible Telegram chat.
    for (const count of [499,500,524,525,599,600,825,999,1000,1250,1399,1999,2000,2999,3000,3999,4000,4001]) {
      const liveBoundary = { ...makeUpdate(String(count)), update_id: updateId++ };
      const liveResponse = await fetch(post(liveBoundary));
      const saved = await row();
      const event = await db.one<{ message: string }>("telegram_bot_events", `user_id=eq.${userId}&direction=eq.out&order=id.desc&select=message`);
      assert(liveResponse.ok && saved?.cases === count && saved.total_pay === Math.round((2415 + count * 1.75) * 100) / 100 && event?.message.endsWith(`«${selectJoke(count)}»`), `live boundary ${count}: exact approved text, quotes, threshold and pay`);
    }
  } catch (e) {
    error = e instanceof Error ? e.message : "Smoke test failed";
  } finally {
    if (userId) {
      try {
        // Event rows use ON DELETE SET NULL, so remove test logs before the account.
        await db.remove("telegram_bot_events", `user_id=eq.${userId}`);
        await admin(`users/${userId}`, "DELETE"); cleaned = true;
      }
      catch { error = `${error || ""} Test account cleanup failed`; }
    }
  }
  return Response.json({ ok: !error && cleaned, checks, cleaned, ...(error ? { error } : {}) }, { status: error || !cleaned ? 500 : 200 });
});
