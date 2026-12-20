import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, tick, key } from './helpers/load-app.mjs';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';
// Calendar fixtures use local Date getters. Match the app’s workday on UTC runners.
process.env.TZ = "Asia/Yekaterinburg";

const apps = [];
afterEach(() => { while (apps.length) apps.pop().close(); });
async function open(backend, opts = {}) {
  backend.control.listener = null;
  const app = loadApp({ ...opts, supabase: backend.sdk }); apps.push(app);
  for (let n = 0; n < 100; n++) {
    if (backend.control.listener) return app;
    await tick(5);
  }
  throw new Error('Auth did not initialize');
}
const plain = x => JSON.parse(JSON.stringify(x));
const storage = app => Object.fromEntries(Object.keys(app.window.localStorage).map(k => [k, app.window.localStorage.getItem(k)]));

test('offline save/delete/save coalesces to latest action and replays before cloud pull', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  backend.control.failWrites = true;
  app.input('casesInput', 100); await app.MyPay.saveHomeShift();
  await app.MyPay.deleteShift(key(), { confirmFirst: false });
  app.input('casesInput', 700); await app.MyPay.saveHomeShift();
  const shifts = app.MyPay.loadQueue().filter(op => op.type.endsWith('Shift'));
  assert.equal(shifts.length, 1); assert.equal(shifts[0].shift.cases, 700);
  backend.control.failWrites = false;
  app.window.dispatchEvent(new app.window.Event('online')); await tick(60);
  assert.equal(backend.db.shifts[0].cases, 700);
  assert.equal(app.MyPay.state.shifts[key()].cases, 700);
  assert.equal(app.MyPay.loadQueue().length, 0);
});

test('metadata snapshot survives a reload before sync', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  backend.control.failWrites = true;
  app.input('templateName', 'Шаблон'); app.input('templateCases', 350); await app.MyPay.saveTemplate(); await tick(10);
  const cached = storage(app);
  assert.equal(app.MyPay.loadQueue().find(op => op.type === 'saveExtra').changes.find(c => c.path[0] === 'templates').to.length, 2);
  backend.control.failWrites = false;
  const restored = await open(backend, { storage: cached });
  assert.equal(restored.MyPay.state.extra.templates[1].cases, 350);
  assert.equal(backend.db.user_app_data[0].payload.templates[1].cases, 350);
});

test('pending writes retain local data when server remains unavailable after reload', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  backend.control.failWrites = true;
  app.input('templateName', 'Шаблон'); app.input('templateCases', 550); await app.MyPay.saveTemplate(); await tick(10);
  const restored = await open(backend, { storage: storage(app) });
  assert.equal(restored.MyPay.state.extra.templates[1].cases, 550);
  assert.ok(restored.MyPay.loadQueue().length);
  assert.ok(restored.$('authModal').classList.contains('hidden'));
});

test('another account never receives cached metadata or queued shifts', async () => {
  const a = createFakeSupabase(); const app = await open(a);
  a.control.failWrites = true;
  app.input('casesInput', 1000); await app.MyPay.saveHomeShift();
  app.input('templateName', 'Шаблон'); app.input('templateCases', 900); await app.MyPay.saveTemplate(); await tick(10);
  const b = createFakeSupabase({ userId: 'user-b' });
  const next = await open(b, { storage: storage(app) });
  assert.deepEqual(plain(next.MyPay.state.shifts), {});
  assert.equal(next.MyPay.state.extra.templates.length, 1);
  assert.equal(b.db.shifts.length, 0);
  assert.equal(b.db.user_app_data.length, 0);
});

test('offline settings are durable and restored to the same account', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  backend.control.failWrites = true;
  app.MyPay.openSettings(); app.input('settingBase', 3000); await app.MyPay.saveSettings();
  backend.control.failWrites = false;
  const next = await open(backend, { storage: storage(app) });
  assert.equal(next.MyPay.state.settings.basePay, 3000);
  assert.equal(backend.db.settings[0].base_pay, 3000);
});

test('editing a shift during an in-flight upload preserves the newer operation', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  let release; let started;
  const entered = new Promise(r => { started = r; });
  backend.control.beforeRequest = async ({ table, method }) => {
    if (table === 'shifts' && method === 'POST' && !release) {
      await new Promise(r => { release = r; started(); });
    }
  };
  app.input('casesInput', 100); const first = app.MyPay.saveHomeShift(); await entered;
  app.input('casesInput', 800); const second = app.MyPay.saveHomeShift();
  release(); await Promise.all([first, second]);
  assert.equal(backend.db.shifts[0].cases, 800);
  assert.equal(app.MyPay.loadQueue().length, 0);
});

test('legacy queue restores its metadata payload before pulling server state', async () => {
  const backend = createFakeSupabase();
  const app = await open(backend, { extra: { templates: [{ id: 'old', name: 'Старый', cases: 100 }] }, storage: { myPayCloudQueue: [{ type: 'saveExtra', queuedAt: 1 }] } });
  assert.equal(backend.db.user_app_data[0].payload.templates[0].id, 'old');
  assert.equal(app.MyPay.state.extra.templates.length, 1);
});

test('offline backup import queues all writes and preserves historical pay', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  backend.control.failWrites = true;
  const backup = app.MyPay.parseBackup(JSON.stringify({ settings: { basePay: 3000 }, shifts: { '2026-01-12': { cases: 1000, holiday: false, base: 2415, piece: 1750, total: 4465 } }, extra: {} }));
  await app.MyPay.restoreBackup(backup);
  assert.equal(app.MyPay.state.shifts['2026-01-12'].total, 4465);
  assert.ok(app.MyPay.loadQueue().some(op => op.type === 'saveShift'));
  backend.control.failWrites = false;
  const restored = await open(backend, { storage: storage(app) });
  assert.equal(restored.MyPay.state.shifts['2026-01-12'].total, 4465);
  assert.equal(restored.MyPay.state.extra.shiftMeta['2026-01-12'].bonus, 300);
});

test('offline reload without CDN SDK still queues edits for the cached account', async () => {
  const backend = createFakeSupabase(); const app = await open(backend);
  const offline = loadApp({ storage: storage(app), online: false }); apps.push(offline);
  offline.input('casesInput', 1200); await offline.MyPay.saveHomeShift();
  assert.equal(offline.MyPay.loadQueue().find(op => op.type === 'saveShift').userId, backend.user.id);
  offline.input('templateName', 'Без сети'); offline.input('templateCases', 500); await offline.MyPay.saveTemplate();
  const restored = await open(backend, { storage: storage(offline) });
  assert.equal(restored.MyPay.state.shifts[key()].cases, 1200);
  assert.ok(restored.MyPay.state.extra.templates.some(t => t.name === 'Без сети'));
});

test('PWA detects Telegram conflict and keeps both versions until an explicit choice', async () => {
  const backend = createFakeSupabase({ tables:{ shifts:[{ user_id:'user-a',work_date:key(),cases:1000,is_holiday:false,base_pay:2415,piece_pay:1750,total_pay:4165,piece_rate:1.75,updated_at:'v1' }] } });
  const app = await open(backend); await tick(30);
  backend.control.failWrites = true;
  app.input('casesInput',1200); await app.MyPay.saveHomeShift();
  Object.assign(backend.db.shifts[0],{cases:500,piece_pay:875,total_pay:3290,updated_at:'v2'});
  backend.control.failWrites = false;
  await app.MyPay.flushCloudQueue();
  assert.equal(backend.db.shifts[0].cases,500);
  assert.equal(app.MyPay.state.shifts[key()].cases,1200);
  assert.equal(app.MyPay.loadQueue().length,1);
  assert.match(app.$('cloudNotice').textContent,/изменилась в Telegram/);
  app.$('cloudNotice').querySelectorAll('.shift-conflict-actions button')[0].click(); await tick(30);
  assert.equal(backend.db.shifts[0].cases,1200);
  assert.equal(app.MyPay.loadQueue().length,0);
});

test('PWA conflict: accepting cloud drops only the conflicting edit', async () => {
  const backend = createFakeSupabase(); const app = await open(backend); await tick(20);
  backend.control.failWrites = true;
  app.input('casesInput',900); await app.MyPay.saveHomeShift();
  backend.db.shifts.push({user_id:'user-a',work_date:key(),cases:700,is_holiday:false,base_pay:2415,piece_pay:1225,total_pay:3640,updated_at:'telegram'});
  backend.control.failWrites = false;
  await app.MyPay.flushCloudQueue();
  app.$('cloudNotice').querySelectorAll('.shift-conflict-actions button')[1].click(); await tick(30);
  assert.equal(app.MyPay.state.shifts[key()].cases,700);
  assert.equal(backend.db.shifts[0].cases,700);
  assert.equal(app.MyPay.loadQueue().length,0);
});

test('Telegram writes are read by PWA; PWA writes are replaced by Telegram in the same row', async () => {
  const { createBotHandler } = await import('../supabase/functions/telegram-mypay/bot.ts');
  const { messageUpdate,telegramRequest } = await import('./helpers/fake-backend.mjs');
  const backend = createFakeSupabase({tables:{telegram_links:[{user_id:'user-a',chat_id:111}],settings:[{user_id:'user-a',base_pay:2415,holiday_pay:4600,case_price:7,piece_percent:25,schedule_start:key()}]}});
  const env={TELEGRAM_WEBHOOK_SECRET:'s3cret',TELEGRAM_BOT_TOKEN:'123:ABC',SUPABASE_URL:'https://fake.test',SUPABASE_SERVICE_ROLE_KEY:'service'};
  const bot=createBotHandler({env:k=>env[k],fetch:backend.fetch,now:()=>new Date(`${key()}T08:00:00Z`)});
  await bot(telegramRequest(messageUpdate('1250')));
  const app=await open(backend); await tick(30);
  assert.equal(app.MyPay.state.shifts[key()].cases,1250);
  app.input('casesInput',1000); await app.MyPay.saveHomeShift();
  assert.equal(backend.db.shifts[0].cases,1000);
  await bot(telegramRequest(messageUpdate('500')));
  assert.equal(backend.db.shifts.length,1);
  assert.equal(backend.db.shifts[0].cases,500);
  assert.equal(backend.db.shifts[0].total_pay,3521.71);
  const reloaded=await open(backend,{storage:storage(app)}); await tick(30);
  assert.equal(reloaded.MyPay.state.shifts[key()].cases,500);
});

test('offline PWA metadata snapshot cannot erase a newer Telegram expense or replay marker', async () => {
  const backend=createFakeSupabase({tables:{user_app_data:[{user_id:'user-a',payload:{transactions:[],telegramFinanceUpdates:[]},updated_at:'v1'}]}});
  const app=await open(backend);await tick(30);
  backend.control.failWrites=true;
  app.input('templateName','Офлайн');app.input('templateCases',500);await app.MyPay.saveTemplate();await tick(10);
  Object.assign(backend.db.user_app_data[0],{payload:{transactions:[{id:'tg_update_12',type:'expense',amount:350,date:key()}],telegramFinanceUpdates:['12'],accounts:[{id:'cash',balance:100}]},updated_at:'v2'});
  backend.control.failWrites=false;
  await app.MyPay.flushCloudQueue();
  assert.equal(backend.db.user_app_data[0].payload.transactions[0].amount,350);
  assert.deepEqual(backend.db.user_app_data[0].payload.telegramFinanceUpdates,['12']);
  assert.equal(backend.db.user_app_data[0].payload.templates.at(-1).name,'Офлайн');
  assert.equal(app.MyPay.loadQueue().length,0);
});

test('comparison uses a historical PWA snapshot and Telegram update remains visible after PWA reload', async()=>{
  const { createBotHandler }=await import('../supabase/functions/telegram-mypay/bot.ts');
  const { messageUpdate,telegramRequest }=await import('./helpers/fake-backend.mjs');
  const { addDays }=await import('../supabase/functions/_shared/mypay.ts');
  const previous=addDays(key(),-5);
  const backend=createFakeSupabase({tables:{telegram_links:[{user_id:'user-a',chat_id:111}],settings:[{user_id:'user-a',base_pay:2415,holiday_pay:4600,case_price:7,piece_percent:25,schedule_start:key()}],shifts:[{user_id:'user-a',work_date:previous,cases:500,is_holiday:false,base_pay:3000,piece_pay:1000,total_pay:4000,updated_at:'v1'}]}});
  const app=await open(backend);await tick(30);
  const env={TELEGRAM_BOT_TOKEN:'123:ABC',TELEGRAM_WEBHOOK_SECRET:'s3cret',SUPABASE_URL:'https://fake.test',SUPABASE_SERVICE_ROLE_KEY:'service'};
  const bot=createBotHandler({env:k=>env[k],fetch:backend.fetch,now:()=>new Date(`${key()}T08:00:00Z`)});
  await bot(telegramRequest(messageUpdate('1000')));
  assert.match(backend.lastText().replace(/\u00a0/g,' '),/На 459,33 ₽ больше прошлой смены/);
  const reloaded=await open(backend,{storage:storage(app)});await tick(30);
  assert.equal(reloaded.MyPay.state.shifts[key()].total,4527.96);
  assert.equal(reloaded.MyPay.state.shifts[previous].total,4000);
  assert.equal(backend.db.shifts.length,2);
});

const september = { now: '2026-09-20T08:00:00Z' };
function payrollBackend() {
  const users = ['user-a','user-b'];
  return createFakeSupabase({ tables: {
    user_app_data: users.map(user_id => ({ user_id, payload: {
      slips: {'2026-09':{advance:100, legacy:'keep'},'2025-03':{second:999}},
      payday:{advanceDay:25,salaryDay:10}, transactions:[{id:'old'}], unknown:{history:[1,2]},
    }})),
    settings: users.map(user_id => ({ user_id,base_pay:2415,holiday_pay:4050,case_price:8.05,piece_percent:25,schedule_start:'2026-09-01' })),
    shifts: users.flatMap(user_id => [10,12].map(day => ({ user_id, work_date:'2026-09-'+day,cases:100,
      is_holiday:false,base_pay:2415,piece_rate:1.75,piece_pay:175,total_pay:2590,updated_at:'v1' }))),
  }});
}
async function saveSlip(app,values) {
  for (const [field,value] of Object.entries(values)) app.input('slip-'+field,value);
  await app.$('saveSlip').onclick();
}
test('release guard: stale payday edit preserves newer slip, tariffs, history and second account',async()=>{
  const b=payrollBackend(), a=await open(b,september), stale=await open(b,september);
  const other=structuredClone(b.db.user_app_data[1]);
  a.MyPay.openShiftModal('2026-09-10'); a.input('modalCases',101); await a.MyPay.saveModal();
  await a.MyPay.flushCloudQueue();
  await saveSlip(a,{advance:500,withheld:75});
  a.MyPay.openSettings(); a.input('settingBase',3100); a.input('settingAdvanceDay',22); await a.MyPay.saveSettings();
  stale.MyPay.openSettings(); stale.input('settingSalaryDay',9); await stale.MyPay.saveSettings();
  const p=b.db.user_app_data[0].payload;
  assert.deepEqual(p.slips,{'2026-09':{advance:500,withheld:75,legacy:'keep'},'2025-03':{second:999}});
  assert.deepEqual(p.payday,{advanceDay:22,salaryDay:9});
  assert.deepEqual(p.transactions,[{id:'old'}]);
  assert.deepEqual(p.unknown,{history:[1,2]});
  assert.deepEqual(b.db.shifts.map(r=>r.total_pay),[2591.75,2590,2590,2590]);
  assert.deepEqual(b.db.settings.map(r=>[r.base_pay,r.case_price]),[[3100,8.05],[2415,8.05]]);
  assert.deepEqual(b.db.user_app_data[1],other);
});
test('CAS retry merges another tab between read and write, different months and fields',async()=>{
  const b=payrollBackend(), a=await open(b,september), c=await open(b,september);
  let writes=0;
  b.control.beforeRequest=async ({table,method,body})=>{
    if(table==='user_app_data' && method==='PATCH' && ++writes===1) {
      assert.equal(body.payload._myPaySlipWrite,body.updated_at);
      await saveSlip(c,{withheld:75});
      c.MyPay.shiftMonth(-1);
      await saveSlip(c,{gross:3500});
    }
  };
  await saveSlip(a,{advance:700});
  assert.equal(writes,4);
  const p=b.db.user_app_data[0].payload;
  assert.deepEqual(p.slips['2026-09'],{advance:700,withheld:75,legacy:'keep'});
  assert.deepEqual(p.slips['2026-08'],{gross:3500});
  assert.equal(a.MyPay.loadQueue().length,0);
});
test('lost acknowledgement: replay is a no-op, conflicting edit stays local',async()=>{
  const b=payrollBackend(), a=await open(b,september), stale=await open(b,september);
  b.control.failWrites=true;
  await saveSlip(a,{advance:500,withheld:0});
  const cached=storage(a);
  b.control.failWrites=false;
  await a.MyPay.flushCloudQueue();
  const committed=structuredClone(b.db.user_app_data);
  let writes=0;
  b.control.beforeRequest=({table,method})=>{ if(table==='user_app_data' && method!=='GET') writes++; };
  const again=await open(b,{...september,storage:cached});
  assert.equal(again.MyPay.loadQueue().length,0);
  await saveSlip(stale,{advance:200});
  assert.equal(stale.MyPay.loadQueue().length,1);
  assert.match(stale.text('cloudNotice'),/другой вкладке/);
  assert.equal(writes,0);
  assert.deepEqual(b.db.user_app_data,committed);
  await stale.$('cloudNotice').querySelector('.metadata-conflict').onclick();
  assert.equal(stale.MyPay.loadQueue().length,0);
  assert.equal(stale.MyPay.state.extra.slips['2026-09'].advance,500);
  assert.equal(writes,0);
  await saveSlip(a,{withheld:''});
  assert.deepEqual(b.db.user_app_data[0].payload.slips['2026-09'],{advance:500,legacy:'keep'});
});
test('old offline snapshot cannot replace newer payroll values',async()=>{
  const b=payrollBackend(), original=structuredClone(b.db.user_app_data);
  const app=await open(b,{...september,storage:{myPayDataOwner:'user-a',myPayCloudQueue:[
    {type:'saveExtra',userId:'user-a',id:'legacy',extra:{slips:{'2026-09':{advance:99}}}},
  ]}});
  assert.deepEqual(b.db.user_app_data,original);
  assert.equal(app.MyPay.loadQueue()[0].id,'legacy');
});

test('two tabs with shared browser storage keep separate offline edits and cached history',async()=>{
  const b=payrollBackend(), a=await open(b,september), stale=await open(b,september);
  Object.defineProperty(stale.window,'localStorage',{value:a.window.localStorage});
  b.control.failWrites=true;
  await saveSlip(a,{advance:501});
  stale.MyPay.openSettings(); stale.input('settingSalaryDay',8); await stale.MyPay.saveSettings();
  const cached=JSON.parse(a.window.localStorage.getItem('myPayExtra'));
  assert.equal(cached.slips['2026-09'].advance,501);
  assert.equal(cached.payday.salaryDay,8);
  assert.equal(a.MyPay.loadQueue().length,2);
  assert.ok(a.MyPay.loadQueue().every(op=>op.changes.length===1 && !op.extra));
  b.control.failWrites=false;
  await Promise.all([a.MyPay.flushCloudQueue(),stale.MyPay.flushCloudQueue()]);
  assert.equal(a.MyPay.loadQueue().length,0);
  assert.equal(b.db.user_app_data[0].payload.slips['2026-09'].advance,501);
  assert.equal(b.db.user_app_data[0].payload.payday.salaryDay,8);
  assert.equal(b.db.user_app_data[1].payload.slips['2026-09'].advance,100);
});

test('a different account cannot replay a queued payslip or see it in the current cache',async()=>{
  const b=payrollBackend(), a=await open(b,september);
  b.control.failWrites=true;
  await saveSlip(a,{advance:800});
  const other=createFakeSupabase({userId:'user-b',tables:{user_app_data:[b.db.user_app_data[1]]}});
  const tab=await open(other,{...september,storage:storage(a)});
  assert.equal(tab.MyPay.loadQueue().length,0);
  assert.equal(tab.MyPay.state.extra.slips['2026-09'].advance,100);
  await saveSlip(tab,{advance:300});
  assert.equal(other.db.user_app_data[0].payload.slips['2026-09'].advance,300);
  b.control.failWrites=false;
  const back=await open(b,{...september,storage:storage(tab)});
  assert.equal(back.MyPay.state.extra.slips['2026-09'].advance,800);
  assert.equal(back.MyPay.loadQueue().length,0);
});
