import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadApp, tick} from './helpers/load-app.mjs';
test('rapid count edits persist immediately, stay nonnegative and survive reload without duplicate dates', async () => {
  const app=loadApp();
  try {
    const button=app.document.querySelector('[data-add="100"]');
    for(let i=0;i<30;i++) app.click(button);
    const key=app.MyPay.dateKey(app.MyPay.workNow());
    const shifts=JSON.parse(app.window.localStorage.myPayShifts);
    assert.equal(shifts[key].cases,3000);assert.equal(shifts[key].total,8552.96);
    assert.equal(Object.keys(shifts).length,1);
    const restored=loadApp({shifts});
    try { assert.equal(restored.$('casesInput').value,'3000'); } finally {restored.close();}
    for(let i=0;i<35;i++) app.click(app.document.querySelector('[data-step="-100"]'));
    assert.equal(app.MyPay.state.shifts[key].cases,0);
    app.click(app.document.querySelector('[data-add="500"]'));
    assert.equal(app.MyPay.state.shifts[key].cases,500);
    app.input("casesInput", -10);
    assert.equal(app.$("casesInput").value,"0");
    assert.equal(app.MyPay.state.shifts[key].cases,0);
    await tick();assert.deepEqual(app.errors,[]);
  } finally {app.close();}
});
test('opening historical shift does not reprice its saved components', () => {
  const init=loadApp();const key=init.MyPay.dateKey(init.MyPay.workNow());init.close();
  const shift={cases:1000,holiday:false,base:3000,piece:1800,total:5000};
  const app=loadApp({shifts:{[key]:shift}});
  try {
    assert.match(app.text('shiftTotal'),/4 350/);assert.match(app.text('shiftDetails'),/Премия учтена/);
    assert.deepEqual(JSON.parse(app.window.localStorage.myPayShifts)[key],shift);
  } finally {app.close();}
});
test('browser Back restores the previous section', async () => {
  const app=loadApp();
  try {
    app.MyPay.showScreen('calendarScreen');app.MyPay.showScreen('statsScreen');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('popstate not received')), 2000);
      app.window.addEventListener('popstate', () => { clearTimeout(timeout); resolve(); }, { once: true });
      app.window.history.back();
    });
    assert.equal(app.document.querySelector('.screen.active').id,'calendarScreen');
    assert.equal(app.document.querySelector('[aria-current="page"]').dataset.screen,'calendarScreen');
  } finally {app.close();}
});

test('Rose overrides legacy preferences without changing stored data', () => {
  for (const theme of [undefined, 'system', 'light', 'dark', 'rose']) {
    const app = loadApp({extra: {theme}});
    try {
      assert.equal(app.MyPay.state.extra.theme, theme ?? 'rose');
      assert.equal(app.document.body.classList.contains('rose'), true);
      assert.equal(app.$('saveShiftBtn').closest('details'), null);
      assert.equal(app.document.getElementById('themeBtn'), null);
      app.MyPay.state.extra.theme = 'light';
      app.MyPay.applyTheme();
      assert.ok(app.document.body.classList.contains('rose'));
      assert.equal(JSON.parse(app.window.localStorage.myPayExtra).theme, theme ?? 'rose');
    } finally { app.close(); }
  }
});
