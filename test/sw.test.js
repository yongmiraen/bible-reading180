// sw.js(알림 전용 서비스 워커) — 가짜 self로 실행해 push / notificationclick 처리를 확인
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
const SCOPE = 'https://example.github.io/bible-reading180/';

function load({ windows = [] } = {}) {
  const handlers = {}, shown = [], opened = [];
  const self = {
    registration: {
      scope: SCOPE,
      showNotification: (title, opts) => { shown.push({ title, opts }); return Promise.resolve(); },
      // 화면에 남아 있는 알림 = 지금까지 띄운 것 (같은 태그는 마지막 것만)
      getNotifications: ({ tag }) => Promise.resolve(shown.filter(n => n.opts.tag === tag).slice(-1).map(n => ({ data: n.opts.data }))),
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve(windows),
      openWindow: url => { opened.push(url); return Promise.resolve(); },
    },
    skipWaiting: () => {},
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  vm.runInNewContext(SRC, { self, URL });
  const fire = async (type, ev) => { let p; handlers[type]({ waitUntil: x => { p = x; }, ...ev }); await p; };
  return { handlers, shown, opened, fire };
}
const pushData = obj => ({ data: { json: () => obj } });

test('fetch 처리가 없다 (캐시로 예전 버전이 보이는 일이 없게)', () => {
  assert.strictEqual(load().handlers.fetch, undefined);
});

test('푸시를 받으면 내용 그대로 알림을 띄운다', async () => {
  const sw = load();
  await sw.fire('push', pushData({ title: '오늘의 말씀 · Day 12', body: '창 20-26장', url: './?from=push', tag: 'reminder' }));
  assert.strictEqual(sw.shown.length, 1);
  assert.strictEqual(sw.shown[0].title, '오늘의 말씀 · Day 12');
  assert.strictEqual(sw.shown[0].opts.body, '창 20-26장');
  assert.strictEqual(sw.shown[0].opts.tag, 'reminder');
  assert.strictEqual(sw.shown[0].opts.data.url, SCOPE + '?from=push');
});

test('같은 알림이 한 번 더 오면 소리 없이 바꿔 끼우고, 다른 시간대 알림은 다시 울린다', async () => {
  const sw = load();
  const am = { title: '오늘의 말씀 · Day 12', body: '창 20-26장', tag: 'reminder', id: '2026-12-31#am' };
  await sw.fire('push', pushData(am));
  await sw.fire('push', pushData(am));                              // 예비 실행에서 한 번 더
  await sw.fire('push', pushData({ ...am, id: '2026-12-31#pm' }));  // 저녁
  assert.deepStrictEqual(sw.shown.map(n => n.opts.renotify), [true, false, true]);
  assert.strictEqual(sw.shown.length, 3); // 어느 경우든 알림은 반드시 띄운다
  assert.strictEqual(sw.shown[0].opts.data.id, '2026-12-31#am');
});

test('표시(id)가 없는 푸시나 getNotifications가 없는 브라우저에서도 알림을 띄운다', async () => {
  const sw = load();
  await sw.fire('push', pushData({ title: 't', body: 'b' }));
  await sw.fire('push', pushData({ title: 't', body: 'b' }));
  assert.deepStrictEqual(sw.shown.map(n => n.opts.renotify), [true, true]);
});

test('내용이 없거나 깨진 푸시도 반드시 알림을 띄운다 (아이폰 구독 유지)', async () => {
  for (const ev of [{}, { data: null }, { data: { json: () => { throw new Error('bad'); } } }, pushData({ title: 3, body: null })]) {
    const sw = load();
    await sw.fire('push', ev);
    assert.strictEqual(sw.shown.length, 1);
    assert.ok(sw.shown[0].title && sw.shown[0].opts.body);
    assert.strictEqual(sw.shown[0].opts.data.url, SCOPE);
  }
});

test('앱 범위 밖 주소는 열지 않는다', async () => {
  for (const url of ['https://evil.example/', '//evil.example/x', 'javascript:alert(1)', '../other-app/']) {
    const sw = load();
    await sw.fire('push', pushData({ title: 't', body: 'b', url }));
    assert.strictEqual(sw.shown[0].opts.data.url, SCOPE, url);
  }
});

test('알림을 누르면: 열린 앱이 없으면 새로 연다', async () => {
  const sw = load();
  let closed = false;
  await sw.fire('notificationclick', { notification: { close: () => { closed = true; }, data: { url: SCOPE + '?from=push&go=memorize' } } });
  assert.ok(closed);
  assert.deepStrictEqual(sw.opened, [SCOPE + '?from=push&go=memorize']);
});

test('알림을 누르면: 열린 앱이 있으면 앞으로 가져오고 갈 화면을 알려준다', async () => {
  const msgs = []; let focused = false;
  const win = { url: SCOPE + 'index.html', focus: () => { focused = true; return Promise.resolve(); }, postMessage: m => msgs.push(m) };
  const other = { url: 'https://example.github.io/other/', focus: () => { throw new Error('다른 앱'); }, postMessage: () => {} };
  const sw = load({ windows: [other, win] });
  await sw.fire('notificationclick', { notification: { close: () => {}, data: { url: SCOPE + '?from=push' } } });
  assert.ok(focused);
  // sw.js가 다른 실행 컨텍스트에서 만든 객체라 JSON으로 비교한다
  assert.strictEqual(JSON.stringify(msgs), JSON.stringify([{ type: 'push-open', url: SCOPE + '?from=push' }]));
  assert.deepStrictEqual(sw.opened, []);
});
