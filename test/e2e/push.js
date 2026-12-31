// 아침·저녁 알림(앱 쪽) 시나리오 — 모의 백엔드 + 가짜 알림 API
//   node test/e2e/push.js
// 브라우저의 알림 허용 창·푸시 구독은 자동화 환경에서 쓸 수 없어서 가짜로 바꿔 끼운다(STUB).
// 실제 sw.js가 등록되는지는 마지막에 Chromium에서 따로 확인한다. 실기기 수신은 사람이 확인해야 한다.
// 종료 코드: 하나라도 FAIL이면 1
const { BASE, startServer, routeMocks, webkit, chromium } = require('./devices');
const { devices } = require('playwright');

const START = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
const STATE = { plan: '180', mode: 'solo', startDate: START, groupName: '알림 시험', readDays: {}, view: 'main' };

// 가짜 Notification / PushManager / serviceWorker. window.__permAnswer로 허용 창의 답을 정한다.
const STUB = `
  (function () {
    var perm = sessionStorage.getItem('__perm') || 'default';
    function FakeNotification() {}
    Object.defineProperty(FakeNotification, 'permission', { get: function () { return perm; } });
    FakeNotification.requestPermission = function () {
      perm = window.__permAnswer || 'granted';
      sessionStorage.setItem('__perm', perm);
      window.__asked = (window.__asked || 0) + 1;
      return Promise.resolve(perm);
    };
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true, writable: true });
    if (!window.PushManager) window.PushManager = function () {};
    var sub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-test-endpoint',
      options: {},
      toJSON: function () { return { endpoint: this.endpoint, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }; },
      unsubscribe: function () { sessionStorage.removeItem('__sub'); window.__unsubscribed = true; return Promise.resolve(true); },
    };
    var reg = {
      pushManager: {
        getSubscription: function () { return Promise.resolve(sessionStorage.getItem('__sub') ? sub : null); },
        subscribe: function (o) { window.__subscribeOpts = o; sessionStorage.setItem('__sub', '1'); return Promise.resolve(sub); },
      },
      showNotification: function (t, o) { (window.__shown = window.__shown || []).push({ title: t, body: o && o.body }); return Promise.resolve(); },
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      register: function (u) { window.__swUrl = u; return Promise.resolve(reg); },
      ready: Promise.resolve(reg),
      getRegistration: function () { return Promise.resolve(reg); },
      addEventListener: function () {},
    } });
  })();
`;
const seed = (state) => `if (!localStorage.getItem('bible180_state_v2')) localStorage.setItem('bible180_state_v2', ${JSON.stringify(JSON.stringify(state))});`;

async function runEngine(name, engine, dev) {
  const out = { name, steps: [], errors: [] };
  const browser = await engine.launch();
  const newPage = async (opts = {}) => {
    const ctx = await browser.newContext({ ...dev, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    await routeMocks(ctx);
    if (!opts.noStub) await ctx.addInitScript(STUB);
    if (opts.init) await ctx.addInitScript(opts.init);
    await ctx.addInitScript(seed(opts.state || STATE));
    const page = await ctx.newPage();
    page.on('pageerror', e => out.errors.push('pageerror: ' + e.message));
    page.on('dialog', d => d.accept());
    return { ctx, page };
  };
  const step = async (label, fn) => {
    try { const v = await fn(); out.steps.push(`OK   ${label}${v ? ' → ' + v : ''}`); }
    catch (e) { out.steps.push(`FAIL ${label}: ${String(e.message).split('\n')[0].slice(0, 200)}`); }
  };
  const open = async (page, url) => { await page.goto(url || BASE, { waitUntil: 'load' }); await page.waitForSelector('.passage-card .verse, .memo-wrap, .card', { timeout: 20000 }); };
  const stats = page => page.evaluate(() => ({ ...window.__mockStats.byOp }));
  const mockSubs = page => page.evaluate(() => (JSON.parse(localStorage.getItem('__mockdb')) || {}).pushSubs || {});
  const settings = async page => { await page.click('#settingsBtn'); await page.waitForSelector('.settings-card'); };

  // ── 1. 켜기 → 구독 저장 → 다시 열어도 다시 쓰지 않음 → 테스트 알림 → 끄기 ──
  {
    const { ctx, page } = await newPage();
    await step('처음 열면 본문 위에 알림 안내가 보인다', async () => {
      await open(page);
      await page.waitForSelector('#pushBanner #pushOnBtn', { timeout: 5000 });
      if ((await stats(page)).savePushSub) throw new Error('허용 전에 구독 문서를 씀');
    });
    await step('알림 켜기 → 허용 창 1번 → 구독 문서 저장(혼자 모드, 조 없음)', async () => {
      await page.click('#pushOnBtn');
      await page.waitForFunction(() => !document.getElementById('pushBanner'), null, { timeout: 5000 });
      const subs = await mockSubs(page), ids = Object.keys(subs);
      if (ids.length !== 1) throw new Error('구독 문서 ' + ids.length + '개');
      if (!/^[0-9a-f]{64}$/.test(ids[0])) throw new Error('문서 ID 형식: ' + ids[0]);
      const d = subs[ids[0]];
      if (d.mode !== 'solo' || d.groupId !== null) throw new Error(JSON.stringify(d));
      if (!/^https:\/\/fcm\.googleapis\.com\//.test(d.endpoint) || !d.keys.p256dh || !d.keys.auth) throw new Error('주소·키 누락');
      const asked = await page.evaluate(() => window.__asked);
      if (asked !== 1) throw new Error('허용 창 ' + asked + '번');
      const o = await page.evaluate(() => ({ uv: window.__subscribeOpts.userVisibleOnly, len: window.__subscribeOpts.applicationServerKey.length, sw: window.__swUrl }));
      if (!o.uv || o.len !== 65 || o.sw !== 'sw.js') throw new Error(JSON.stringify(o));
      return ids[0].slice(0, 8) + '…';
    });
    await step('문서 ID는 주소의 SHA-256(소문자 16진) — 규칙과 같은 계산', async () => {
      const ok = await page.evaluate(async () => {
        const subs = JSON.parse(localStorage.getItem('__mockdb')).pushSubs, id = Object.keys(subs)[0];
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subs[id].endpoint));
        return id === [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
      });
      if (!ok) throw new Error('해시 불일치');
    });
    await step('다시 열어도 허용 창·구독 문서 쓰기가 다시 일어나지 않는다', async () => {
      await page.reload({ waitUntil: 'load' }); await page.waitForSelector('.passage-card .verse');
      await page.waitForTimeout(400);
      const s = await stats(page);
      if (s.savePushSub) throw new Error('다시 씀 ' + s.savePushSub);
      if (await page.$('#pushBanner')) throw new Error('안내가 다시 보임');
      if (await page.evaluate(() => window.__asked)) throw new Error('허용 창이 다시 뜸');
    });
    await step('설정: 켜짐 표시 + 테스트 알림', async () => {
      await settings(page);
      await page.waitForSelector('#pushOffBtn'); await page.click('#pushTestBtn');
      await page.waitForFunction(() => window.__shown && window.__shown.length === 1, null, { timeout: 5000 });
      return await page.evaluate(() => window.__shown[0].title);
    });
    await step('조 모드로 바꾸면 구독 문서의 모드·조가 따라 바뀐다', async () => {
      await page.evaluate(() => { state.mode = 'group'; state.groupId = 'TEST01'; state.displayName = '테스터'; saveState(); render(); });
      await page.waitForFunction(() => { const s = (JSON.parse(localStorage.getItem('__mockdb')) || {}).pushSubs || {}; const d = s[Object.keys(s)[0]]; return d && d.mode === 'group' && d.groupId === 'TEST01'; }, null, { timeout: 5000 });
      await page.evaluate(() => { state.mode = 'solo'; state.groupId = null; saveState(); render(); });
      await page.waitForFunction(() => { const s = (JSON.parse(localStorage.getItem('__mockdb')) || {}).pushSubs || {}; const d = s[Object.keys(s)[0]]; return d && d.mode === 'solo' && d.groupId === null; }, null, { timeout: 5000 });
    });
    await step('설정에서 끄기 → 구독 문서 삭제 + 구독 해제, 다시 열어도 꺼진 채', async () => {
      await page.evaluate(() => { state.view = 'settings'; render(); });
      await page.click('#pushOffBtn'); await page.waitForSelector('#pushOnBtn2', { timeout: 5000 });
      if (Object.keys(await mockSubs(page)).length) throw new Error('문서가 남음');
      if (!(await page.evaluate(() => window.__unsubscribed))) throw new Error('구독 해제 안 됨');
      await page.evaluate(() => { state.view = 'main'; saveState(); });
      await page.reload({ waitUntil: 'load' }); await page.waitForSelector('.passage-card .verse'); await page.waitForTimeout(300);
      if (await page.$('#pushBanner')) throw new Error('끈 뒤에 안내가 다시 보임');
      if ((await stats(page)).savePushSub) throw new Error('끈 뒤에 다시 구독함');
    });
    await step('설정에서 다시 켜기 → 구독 문서 다시 저장', async () => {
      await settings(page); await page.click('#pushOnBtn2'); await page.waitForSelector('#pushOffBtn', { timeout: 5000 });
      if (Object.keys(await mockSubs(page)).length !== 1) throw new Error('문서 없음');
    });
    await step('전체 초기화처럼 설정이 풀리면 구독 문서를 지운다', async () => {
      await page.evaluate(() => { state.mode = null; state.startDate = null; state.view = 'main'; saveState(); render(); });
      await page.waitForFunction(() => !Object.keys((JSON.parse(localStorage.getItem('__mockdb')) || {}).pushSubs || {}).length, null, { timeout: 5000 });
    });
    await ctx.close();
  }

  // ── 2. 안 받기 ──
  {
    const { ctx, page } = await newPage();
    await step('안 받기 → 안내가 사라지고 다시 열어도 안 보인다(허용 창 없음)', async () => {
      await open(page); await page.click('#pushNoBtn');
      await page.waitForFunction(() => !document.getElementById('pushBanner'));
      await page.reload({ waitUntil: 'load' }); await page.waitForSelector('.passage-card .verse'); await page.waitForTimeout(200);
      if (await page.$('#pushBanner')) throw new Error('다시 보임');
      if (await page.evaluate(() => window.__asked)) throw new Error('허용 창이 뜸');
      if ((await stats(page)).savePushSub) throw new Error('구독함');
    });
    await ctx.close();
  }

  // ── 3. 허용 창에서 차단 ──
  {
    const { ctx, page } = await newPage({ init: `window.__permAnswer = 'denied';` });
    await step('허용 창에서 차단 → 구독하지 않고 설정에 차단 안내', async () => {
      await open(page); await page.click('#pushOnBtn');
      await page.waitForFunction(() => !document.getElementById('pushBanner'));
      if ((await stats(page)).savePushSub) throw new Error('차단인데 구독함');
      await settings(page);
      const t = await page.$eval('.push-row', e => e.textContent);
      if (!/차단/.test(t) || await page.$('#pushOnBtn2') || await page.$('#pushOffBtn')) throw new Error(t.slice(0, 80));
    });
    await ctx.close();
  }

  // ── 4. 알림을 쓸 수 없는 브라우저 ──
  {
    const { ctx, page } = await newPage({ noStub: true, init: `try { delete window.PushManager; } catch (e) {}` });
    await step('알림을 쓸 수 없는 브라우저: 안내 배너 규칙과 설정 문구', async () => {
      await open(page);
      const st = await page.evaluate(() => Push.status());
      if (st !== 'unsupported' && st !== 'ios-install') throw new Error('상태 ' + st);
      const banner = await page.$('#pushOnBtn');
      if (banner) throw new Error('켜기 버튼이 보임');
      await settings(page);
      const t = await page.$eval('.push-row', e => e.textContent);
      if (!/받을 수 없어요|홈 화면에 추가/.test(t)) throw new Error(t.slice(0, 80));
      return st;
    });
    await ctx.close();
  }

  // ── 5. 알림을 눌러 들어온 경우 ──
  {
    const { ctx, page } = await newPage({ state: { ...STATE, view: 'settings', viewDay: 3 } });
    await step('?from=push → 오늘 본문 화면, 주소에서 파라미터 제거', async () => {
      await open(page, BASE + '?from=push');
      await page.waitForSelector('.passage-card .verse', { timeout: 15000 });
      const s = await page.evaluate(() => ({ view: state.view, viewDay: state.viewDay, search: location.search, day: document.querySelector('.day-num').textContent }));
      if (s.view !== 'main' || s.viewDay != null || s.search) throw new Error(JSON.stringify(s));
      return s.day;
    });
    await step('?from=push&go=memorize → 암송 화면', async () => {
      await page.goto(BASE + '?from=push&go=memorize', { waitUntil: 'load' });
      await page.waitForFunction(() => typeof state !== 'undefined' && state.view === 'memorize' && !document.querySelector('.boot'), null, { timeout: 15000 });
      if (await page.evaluate(() => location.search)) throw new Error('파라미터가 남음');
    });
    await ctx.close();
  }

  // ── 6. 엇갈림·끊김·실패 ──
  const turnOn = async page => { await page.click('#pushOnBtn'); await page.waitForFunction(() => !document.querySelector('#pushBanner'), null, { timeout: 8000 }); };
  const slowSave = (page, ms) => page.evaluate(ms => {
    const real = Groups.savePushSub;
    Groups.savePushSub = (id, d) => new Promise(r => setTimeout(r, ms)).then(() => real(id, d));
  }, ms);
  {
    const { ctx, page } = await newPage();
    await step('모드를 빠르게 바꿨다 돌아와도 구독 문서는 마지막 모드로 남는다', async () => {
      await open(page); await turnOn(page);
      await slowSave(page, 300);
      // 혼자(저장됨) → 조(저장 시작) → 저장이 끝나기 전에 다시 혼자
      await page.evaluate(() => { state.mode = 'group'; state.groupId = 'TEST01'; pushSync(); state.mode = 'solo'; state.groupId = null; pushSync(); });
      await page.waitForTimeout(1500);
      const d = Object.values(await mockSubs(page))[0];
      if (!d || d.mode !== 'solo' || d.groupId !== null) throw new Error('마지막 저장이 ' + JSON.stringify(d && { mode: d.mode, groupId: d.groupId }));
    });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await step('구독을 저장하는 중에 설정이 풀리면(초기화) 저장이 끝난 뒤 지운다', async () => {
      await open(page);
      await slowSave(page, 500);
      await page.click('#pushOnBtn');           // 저장 시작(아직 안 끝남)
      await page.waitForTimeout(100);
      await page.evaluate(() => { state.mode = null; state.startDate = null; state.view = 'main'; saveState(); render(); });
      await page.waitForTimeout(1500);
      const n = Object.keys(await mockSubs(page)).length;
      if (n) throw new Error('구독 문서가 남음: ' + n);
      if (await page.evaluate(() => !!Push.local().saved)) throw new Error('이 기기의 저장 표시가 남음');
    });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await step('인터넷이 끊겨 삭제가 끝나지 않아도 끄기·로그아웃 전 정리가 멈추지 않는다', async () => {
      await open(page); await turnOn(page);
      await page.evaluate(() => { Groups.deletePushSub = () => new Promise(() => {}); }); // 끝나지 않는 쓰기
      const t0 = Date.now();
      await page.evaluate(() => Push.forget());   // 로그아웃 전에 부르는 것
      const forgetMs = Date.now() - t0;
      if (forgetMs > 9000) throw new Error('forget이 ' + forgetMs + 'ms 걸림');
      if (!(await page.evaluate(() => window.__unsubscribed))) throw new Error('서버에서 못 지웠는데 브라우저 구독이 남음');
      // 다시 켠 뒤 설정에서 끄기
      await page.evaluate(() => { window.__unsubscribed = false; return Push.enable(pushCtx()); });
      await settings(page);
      const t1 = Date.now();
      await page.click('#pushOffBtn'); await page.waitForSelector('#pushOnBtn2', { timeout: 9000 });
      if (!(await page.evaluate(() => window.__unsubscribed))) throw new Error('구독 해제 안 됨');
      return `정리 ${forgetMs}ms, 끄기 ${Date.now() - t1}ms`;
    });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await step('이 기기의 구독 문서가 다른 계정 것이면 구독을 새로 받아 저장한다', async () => {
      await open(page);
      await page.evaluate(() => {
        const real = Groups.savePushSub; let n = 0;
        Groups.savePushSub = (id, d) => (++n === 1 ? Promise.reject(Object.assign(new Error('denied'), { code: 'permission-denied' })) : real(id, d));
        window.__saveCalls = () => n;
      });
      await turnOn(page);
      const r = await page.evaluate(() => ({ calls: window.__saveCalls(), unsub: !!window.__unsubscribed, failed: Push.failed() }));
      if (r.calls !== 2 || !r.unsub || r.failed) throw new Error(JSON.stringify(r));
      if (Object.keys(await mockSubs(page)).length !== 1) throw new Error('문서 없음');
    });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await step('구독 저장에 실패하면 설정에 알리고, 다시 연결하면 사라진다', async () => {
      await open(page);
      await page.evaluate(() => {
        window.__realSave = Groups.savePushSub;
        Groups.savePushSub = () => Promise.reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
      });
      await turnOn(page);
      await settings(page);
      await page.waitForSelector('#pushRetryBtn', { timeout: 5000 });
      if (Object.keys(await mockSubs(page)).length) throw new Error('실패했는데 문서가 있음');
      await page.evaluate(() => { Groups.savePushSub = window.__realSave; });
      await page.click('#pushRetryBtn');
      await page.waitForFunction(() => !document.querySelector('#pushRetryBtn') && document.querySelector('#pushOffBtn'), null, { timeout: 5000 });
      if (Object.keys(await mockSubs(page)).length !== 1) throw new Error('다시 연결했는데 문서 없음');
    });
    await ctx.close();
  }

  await browser.close();
  return out;
}

// 실제 sw.js가 앱 범위로 등록되고 활성화되는지 (Chromium)
async function realServiceWorker() {
  const out = { name: 'sw.js 등록', steps: [], errors: [] };
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: 'ko-KR' });
  const page = await ctx.newPage();
  try {
    await page.goto(BASE.replace('index.html', 'manifest.json'));
    const r = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.register('sw.js');
      const ready = await navigator.serviceWorker.ready;
      return { scope: reg.scope, active: !!ready.active, hasFetch: false };
    });
    if (!r.active || !/127\.0\.0\.1:\d+\/$/.test(r.scope)) throw new Error(JSON.stringify(r));
    out.steps.push('OK   sw.js가 앱 범위로 등록·활성화됨 → ' + r.scope);
  } catch (e) { out.steps.push('FAIL sw.js 등록: ' + String(e.message).split('\n')[0]); }
  await browser.close();
  return out;
}

(async () => {
  const server = await startServer();
  const results = [];
  try {
    results.push(await runEngine('android(Chromium)', chromium, devices['Pixel 7']));
    results.push(await runEngine('iphone(WebKit)', webkit, devices['iPhone 13']));
    results.push(await realServiceWorker());
  } finally { server.close(); }
  let fail = 0;
  for (const r of results) {
    console.log(`\n### ${r.name}`);
    for (const s of r.steps) { console.log(s); if (s.startsWith('FAIL')) fail++; }
    for (const e of r.errors) { console.log('ERR  ' + e); fail++; }
  }
  console.log(fail ? `\nPUSH E2E FAIL (${fail})` : '\nPUSH E2E PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
