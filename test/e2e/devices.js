// e2e 공통: 기기 목록, 로컬 정적 서버, 모의 Firebase/Groups 라우팅
const http = require('http');
const fs = require('fs');
const path = require('path');
const { webkit, chromium, devices } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const PORT = +process.env.E2E_PORT || 8765; // 체험용 서버 등과 겹치면 E2E_PORT로 바꾼다
// E2E_BASE를 주면 로컬 서버 대신 그 주소(배포된 사이트)를 연다. 예: E2E_BASE=https://<계정>.github.io/<저장소>/
// 이때도 Firebase와 groups.js는 모의로 바꿔 끼우므로 실제 데이터는 읽지도 쓰지도 않는다.
const REMOTE = (process.env.E2E_BASE || '').replace(/\/?(index\.html)?$/, '/');
const BASE = REMOTE.length > 1 ? REMOTE + 'index.html' : `http://127.0.0.1:${PORT}/index.html`;
const IS_REMOTE = REMOTE.length > 1;

const DEVICES = [
  { key: 'iphone', engine: webkit, dev: devices['iPhone 13'] },
  { key: 'iphoneSE', engine: webkit, dev: devices['iPhone SE'] },
  { key: 'android', engine: chromium, dev: devices['Pixel 7'] },
  { key: 'galaxyS', engine: chromium, dev: devices['Galaxy S9+'] },
  // PC (마우스, 터치 없음) — 설치된 실제 Chrome/Edge
  { key: 'pcChrome', engine: chromium, launch: { channel: 'chrome' }, dev: { viewport: { width: 1366, height: 768 } }, desktop: true },
  { key: 'pcEdge', engine: chromium, launch: { channel: 'msedge' }, dev: { viewport: { width: 1920, height: 1080 } }, desktop: true },
  { key: 'macSafari', engine: webkit, dev: devices['Desktop Safari'], desktop: true },
];

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
function startServer() {
  if (IS_REMOTE) return Promise.resolve({ close() {} });
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      const file = path.join(ROOT, url === '/' ? 'index.html' : url);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    }).listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

// 모의 백엔드 라우팅: firebase-app-compat → mock-firebase, 나머지 firebase 스크립트 → 빈 파일, groups.js → mock-groups
async function routeMocks(ctx) {
  await ctx.route(/gstatic\.com\/firebasejs\/.*-app-compat\.js/, r => r.fulfill({ path: path.join(__dirname, 'mock-firebase.js'), contentType: 'text/javascript' }));
  await ctx.route(/gstatic\.com\/firebasejs\//, r => r.fulfill({ body: '', contentType: 'text/javascript' }));
  const origin = BASE.replace(/index\.html$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await ctx.route(new RegExp(`^${origin}groups\\.js(\\?.*)?$`), r => r.fulfill({ path: path.join(__dirname, 'mock-groups.js'), contentType: 'text/javascript' }));
  await ctx.route(/formspree\.io/, r => r.fulfill({ status: 200, body: '{"ok":true}', contentType: 'application/json' }));
}

module.exports = { ROOT, PORT, BASE, DEVICES, startServer, routeMocks, webkit, chromium };
