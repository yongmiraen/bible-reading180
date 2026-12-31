// 열림 시간 측정 — 휴대폰 조건(느린 CPU·모바일 망)에서 "아이콘을 누른 뒤 오늘 본문이 보일 때까지"
//   node test/e2e/perf.js            # 표로 출력
//   node test/e2e/perf.js --json     # JSON으로 출력
// GitHub Pages와 같게 gzip + ETag + Cache-Control로 내보낸다.
// Firebase SDK 4개는 실제 주소(gstatic)에서 받아 실행한다. groups.js만 모의(mock-groups.js)로 바꿔서
// 로그인된 사용자를 흉내 낸다 → 인증 복원·Firestore 연결 시간은 빠져 있다(실기기에서 확인할 것).
// Playwright의 route를 쓰면 브라우저 HTTP 캐시가 꺼지므로, 바꿔 끼우기는 서버에서 한다.
// 종료 코드: 본문이 보이기까지 PERF_BUDGET_MS(기본 5000)를 넘는 경우가 있으면 1
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { chromium, devices } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const PORT = +process.env.PERF_PORT || 8791;
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const BUDGET = +process.env.PERF_BUDGET_MS || 5000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

// 망 조건 (Chrome 개발자 도구 기준값)
const NETS = {
  'LTE 보통': { downloadThroughput: 9e6 / 8, uploadThroughput: 1.5e6 / 8, latency: 165 },
  '느린 망': { downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8, latency: 560 },
};
const CPU_SLOWDOWN = 4; // 중급 휴대폰 흉내

const gzCache = new Map();
function startServer(maxAge) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      const file = path.join(ROOT, url === '/' ? 'index.html' : url);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      let c = gzCache.get(file);
      if (!c) {
        let raw = fs.readFileSync(file);
        if (path.basename(file) === 'index.html') {
          raw = Buffer.from(raw.toString('utf8').replace('<script src="groups.js"></script>', '<script src="test/e2e/mock-groups.js"></script>'));
        }
        const gz = /\.(png)$/.test(file) ? null : zlib.gzipSync(raw, { level: 6 });
        c = { body: gz || raw, gz: !!gz, etag: '"' + crypto.createHash('md5').update(raw).digest('hex') + '"' };
        gzCache.set(file, c);
      }
      const head = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', etag: c.etag, 'cache-control': `max-age=${maxAge}` };
      if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, head); return res.end(); }
      if (c.gz) head['content-encoding'] = 'gzip';
      head['content-length'] = c.body.length;
      res.writeHead(200, head);
      res.end(c.body);
    }).listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

// 이미 설정을 마친 기기처럼 로컬 상태를 넣는다 (혼자 모드, 11일차)
function seedScript(mode) {
  const start = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
  const state = mode === 'group'
    ? { plan: '180', mode: 'group', groupId: 'TEST01', displayName: '테스터', readDays: {}, view: 'main', groupRef: { groupId: 'TEST01', displayName: '테스터' } }
    : { plan: '180', mode: 'solo', startDate: start, groupName: '측정', readDays: {}, view: 'main' };
  const mockdb = { users: {}, groups: { TEST01: { name: '측정조', startDate: start, owner: 'u-tester', createdAt: { seconds: 1 } } },
    members: { TEST01: { 'u-tester': { displayName: '테스터', plan: '180', readDays: {} } } }, prayers: {}, comments: {} };
  return `
    try {
      if (!localStorage.getItem('bible180_state_v2')) {
        localStorage.setItem('bible180_state_v2', ${JSON.stringify(JSON.stringify(state))});
        localStorage.setItem('__mockdb', ${JSON.stringify(JSON.stringify(mockdb))});
      }
    } catch (e) {}
    window.__perf = {};
    new MutationObserver(() => {
      if (!window.__perf.shell && document.querySelector('.passage-card')) window.__perf.shell = performance.now();
      if (!window.__perf.verse && document.querySelector('.passage-card .verse')) window.__perf.verse = performance.now();
    }).observe(document, { childList: true, subtree: true });
  `;
}

async function measure(browser, { net, mode, warm }) {
  const ctx = await browser.newContext({ ...devices['Galaxy S9+'], locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await ctx.addInitScript(seedScript(mode));
  const run = async () => {
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, ...NETS[net] });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN });
    let bytes = 0, reqs = 0;
    cdp.on('Network.loadingFinished', e => { bytes += e.encodedDataLength; reqs++; });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'commit', timeout: 180000 });
    await page.waitForFunction(() => window.__perf && window.__perf.verse, null, { timeout: 180000 });
    const p = await page.evaluate(() => window.__perf);
    await page.close();
    return { shell: Math.round(p.shell), verse: Math.round(p.verse), kb: Math.round(bytes / 1024), reqs, errors };
  };
  let r = await run();           // 처음 여는 경우 (캐시 없음)
  if (warm) r = await run();     // 다시 여는 경우 (캐시 있음, 만료돼서 서버에 확인)
  await ctx.close();
  return r;
}

(async () => {
  const asJson = process.argv.includes('--json');
  const server = await startServer(0); // max-age=0: "다시 열 때"는 매번 서버에 확인(304) — 10분 넘게 지난 뒤 여는 경우
  const browser = await chromium.launch();
  const rows = [];
  try {
      for (const mode of ['solo', 'group']) for (const net of Object.keys(NETS)) for (const warm of [false, true]) {
        const r = await measure(browser, { net, mode, warm });
        rows.push({ 모드: mode === 'solo' ? '혼자' : '조', 망: net, 경우: warm ? '다시 열기' : '처음 열기',
          '화면 틀(ms)': r.shell, '본문 보임(ms)': r.verse, '받은 양(KB)': r.kb, 요청수: r.reqs, 오류: r.errors.length ? r.errors.join(' / ').slice(0, 80) : '' });
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (asJson) console.log(JSON.stringify(rows, null, 1)); else console.table(rows);
  const over = rows.filter(r => (r['본문 보임(ms)'] || 0) > BUDGET);
  if (over.length) { console.error(`목표 ${BUDGET}ms 초과: ${over.length}건`); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
