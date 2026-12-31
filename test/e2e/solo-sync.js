// 혼자 모드 읽음 체크의 클라우드 저장 — 다른 기기의 기록을 지우지 않는지 (모의 백엔드)
//   node test/e2e/solo-sync.js   (종료 코드 1 = 실패)
// 앱은 저장된 값으로 첫 화면을 먼저 그리므로, 프로필이 도착하기 전에도 체크할 수 있다.
// 그때 혼자 모드 기록을 통째로 덮어쓰면 다른 기기에서 체크한 날이 사라진다.
const { BASE, startServer, routeMocks, chromium } = require('./devices');
const { devices } = require('playwright');

const START = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10); // 오늘 = Day 11
const days = (...n) => Object.fromEntries(n.map(d => [d, true]));
const local = readDays => ({ plan: '180', mode: 'solo', startDate: START, groupName: '시험', readDays, view: 'main' });
const cloudSolo = readDays => ({ activeMode: 'solo', solo: { plan: '180', startDate: START, groupName: '시험', readDays } });

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();
  let failed = 0;
  // cloud: 클라우드 프로필(다른 기기가 써 둔 것), profileDelay: 프로필이 도착하기까지 걸리는 시간
  const open = async ({ state, cloud, profileDelay }) => {
    const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    await routeMocks(ctx);
    await ctx.addInitScript(`if (!localStorage.getItem('bible180_state_v2')) {
      localStorage.setItem('bible180_state_v2', ${JSON.stringify(JSON.stringify(state))});
      localStorage.setItem('__mockdb', ${JSON.stringify(JSON.stringify({ users: cloud ? { 'u-tester': cloud } : {}, groups: {}, members: {}, prayers: {}, comments: {} }))});
      ${profileDelay ? `localStorage.setItem('__mockProfileDelay', '${profileDelay}');` : ''}
    }`);
    const page = await ctx.newPage();
    page.on('pageerror', e => { failed++; console.log('  pageerror:', e.message); });
    await page.goto(BASE, { waitUntil: 'load' });
    await page.waitForSelector('#checkBtn', { timeout: 20000 });
    return { ctx, page };
  };
  const cloudDays = page => page.evaluate(() => { const u = JSON.parse(localStorage.getItem('__mockdb')).users['u-tester'] || {}; return Object.keys((u.solo || {}).readDays || {}).map(Number).sort((a, b) => a - b).join(','); });
  const localDays = page => page.evaluate(() => Object.keys(state.readDays).map(Number).sort((a, b) => a - b).join(','));
  const writes = page => page.evaluate(() => window.__mockStats.byOp.saveProfile || 0);
  const step = async (label, fn) => {
    try { const v = await fn(); console.log(`OK   ${label}${v ? ' → ' + v : ''}`); }
    catch (e) { failed++; console.log(`FAIL ${label}: ${String(e.message).split('\n')[0].slice(0, 220)}`); }
  };
  const expect = (label, got, want) => { if (got !== want) throw new Error(`${label}: ${got} (기대 ${want})`); };

  await step('프로필이 오기 전에 체크해도 다른 기기에서 읽은 날(6일)이 남는다', async () => {
    const { ctx, page } = await open({ state: local(days(1, 2, 3, 4, 5)), cloud: cloudSolo(days(1, 2, 3, 4, 5, 6)), profileDelay: 1500 });
    await page.click('#checkBtn');                       // 오늘(11일) 체크 — 프로필 도착 전
    expect('도착 전 클라우드 쓰기', await writes(page), 0);
    expect('도착 전 클라우드', await cloudDays(page), '1,2,3,4,5,6');
    await page.waitForFunction(() => Object.keys(state.readDays).length === 7, null, { timeout: 6000 });
    await page.waitForTimeout(300);
    expect('클라우드', await cloudDays(page), '1,2,3,4,5,6,11');
    expect('이 기기', await localDays(page), '1,2,3,4,5,6,11');
    await ctx.close();
  });

  await step('프로필이 오기 전의 읽음 취소도 병합 뒤에 유지된다', async () => {
    const { ctx, page } = await open({ state: local(days(1, 2, 3, 4, 5)), cloud: cloudSolo(days(1, 2, 3, 4, 5, 6)), profileDelay: 1500 });
    await page.evaluate(() => toggleRead(5));            // 5일 읽음 취소 — 프로필 도착 전
    await page.waitForFunction(() => !!state.readDays[6], null, { timeout: 6000 });
    await page.waitForTimeout(300);
    expect('클라우드', await cloudDays(page), '1,2,3,4,6');
    expect('이 기기', await localDays(page), '1,2,3,4,6');
    await ctx.close();
  });

  await step('프로필을 받은 뒤의 체크·취소는 그 날만 바꾼다 (이 기기가 아직 모르는 다른 기기의 체크 보존)', async () => {
    const { ctx, page } = await open({ state: local(days(1, 2)), cloud: cloudSolo(days(1, 2)) });
    await page.waitForTimeout(300);
    // 다른 기기가 7일을 체크했지만 이 기기에는 아직 전달되지 않은 상태
    await page.evaluate(() => { const db = JSON.parse(localStorage.getItem('__mockdb')); db.users['u-tester'].solo.readDays[7] = true; localStorage.setItem('__mockdb', JSON.stringify(db)); });
    await page.reload({ waitUntil: 'load' }); await page.waitForSelector('#checkBtn');
    await page.waitForFunction(() => !!state.readDays[7], null, { timeout: 6000 });
    await page.evaluate(() => { const db = JSON.parse(localStorage.getItem('__mockdb')); db.users['u-tester'].solo.readDays[8] = true; localStorage.setItem('__mockdb', JSON.stringify(db)); });
    // 모의 백엔드는 메모리의 사본을 쓰므로, 다시 열어 8일이 들어간 상태를 읽게 하되 이 기기에는 프로필을 늦게 준다
    await page.evaluate(() => localStorage.setItem('__mockProfileDelay', '1200'));
    await page.reload({ waitUntil: 'load' }); await page.waitForSelector('#checkBtn');
    await page.click('#checkBtn');                       // 11일 체크 (8일은 아직 모름)
    await page.evaluate(() => toggleRead(2));            // 2일 취소
    await page.waitForFunction(() => !!state.readDays[8], null, { timeout: 6000 });
    await page.waitForTimeout(300);
    expect('클라우드', await cloudDays(page), '1,7,8,11');
    expect('이 기기', await localDays(page), '1,7,8,11');
    // 이제 프로필을 받았으니 바로 그 날만 쓴다
    await page.evaluate(() => toggleRead(3));
    await page.waitForTimeout(200);
    expect('클라우드(바로 쓰기)', await cloudDays(page), '1,3,7,8,11');
    await ctx.close();
  });

  await step('solo가 없는 예전(평면) 프로필은 처음 한 번 통째로 저장해 solo를 만든다', async () => {
    const { ctx, page } = await open({ state: local(days(1)), cloud: { plan: '180', startDate: START, groupName: '시험', readDays: days(1, 2) } });
    await page.waitForFunction(() => !!state.readDays[2], null, { timeout: 6000 });
    await page.click('#checkBtn');
    await page.waitForTimeout(300);
    const solo = await page.evaluate(() => JSON.parse(localStorage.getItem('__mockdb')).users['u-tester'].solo);
    if (!solo || solo.startDate !== START || solo.plan !== '180') throw new Error('solo가 온전하지 않음: ' + JSON.stringify(solo));
    expect('클라우드', await cloudDays(page), '1,2,11');
    await ctx.close();
  });

  await browser.close(); server.close();
  console.log(failed ? `SOLO SYNC FAIL (${failed})` : 'SOLO SYNC PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
