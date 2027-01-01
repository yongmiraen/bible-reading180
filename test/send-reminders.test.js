// 알림 보내는 스크립트의 핵심(runReminders) — 가짜 Firestore·가짜 전송으로 검증 (node --test, 네트워크 없음)
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const S = require(path.join(ROOT, 'scripts/send-reminders.js'));
const ML = require(path.join(ROOT, 'lib/memorize-logic.js'));

const DATA = S.loadData();
const [W1A, W1B] = ML.listVerses(DATA.memorizeData).filter(v => v.topicIndex === 0).map(v => v.id);

const AM = new Date('2026-12-30T21:50:00Z'); // 한국 2026-12-31 06:50
const PM = new Date('2026-12-31T11:50:00Z'); // 한국 2026-12-31 20:50
const TODAY = '2026-12-31';
const START = '2026-12-20';                  // 오늘 = Day 12

// 실제 구독과 같은 모양의 키 (p256dh 65바이트, auth 16바이트)
function realKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
}
const KEYS = realKeys();
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const fcm = name => `https://fcm.googleapis.com/fcm/send/${name}-ENDPOINT-SECRET`;

// firebase-admin Firestore 중 스크립트가 쓰는 부분만 흉내 낸다
function fakeDb(initial, { failRead, failWrite } = {}) {
  const docs = new Map(Object.entries(initial).map(([p, d]) => [p, structuredClone(d)]));
  let txChain = Promise.resolve();
  const ops = { reads: [], updates: [], deletes: [] };
  return {
    docs, ops,
    collection(name) {
      return { limit(n) { return { async get() {
        const list = [...docs].filter(([p]) => p.startsWith(name + '/') && p.split('/').length === 2).slice(0, n);
        return { docs: list.map(([p, d]) => ({ id: p.split('/')[1], data: () => structuredClone(d) })) };
      } }; } };
    },
    doc(p) {
      return {
        path: p,
        async get() {
          ops.reads.push(p);
          if (failRead && failRead(p)) throw Object.assign(new Error(`읽기 실패 ${p}`), { code: 14 });
          const d = docs.get(p);
          return { exists: d !== undefined, data: () => structuredClone(d) };
        },
        async update(patch) {
          if (failWrite && failWrite(p, patch)) throw Object.assign(new Error(`쓰기 실패 ${p}`), { code: 14 });
          if (!docs.has(p)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 }); // firebase-admin과 같은 코드
          ops.updates.push(p);
          docs.set(p, { ...docs.get(p), ...patch });
        },
        async create(data) {
          if (docs.has(p)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 }); // firebase-admin과 같은 코드
          docs.set(p, structuredClone(data));
        },
        async delete() { ops.deletes.push(p); docs.delete(p); },
      };
    },
    // 한 번에 하나씩 차례로 돈다 (진짜 트랜잭션처럼 "확인하고 쓰기"가 한 묶음이 되게)
    runTransaction(fn) {
      const run = async () => {
        const writes = [];
        const tx = {
          get: async ref => { const d = docs.get(ref.path); return { exists: d !== undefined, data: () => structuredClone(d) }; },
          update: (ref, patch) => { writes.push([ref.path, patch]); },
        };
        const out = await fn(tx);
        for (const [path, patch] of writes) {
          if (failWrite && failWrite(path, patch)) throw Object.assign(new Error(`쓰기 실패 ${path}`), { code: 14 });
          if (!docs.has(path)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 });
          ops.updates.push(path);
          docs.set(path, { ...docs.get(path), ...patch });
        }
        return out;
      };
      const p = txChain.then(run, run);
      txChain = p.catch(() => {});
      return p;
    },
  };
}

// 구독 문서 한 건 (문서 ID = endpoint 해시)
function sub(uid, over = {}) {
  const endpoint = over.endpoint || fcm(uid);
  return [`pushSubs/${hash(endpoint)}`, { uid, mode: 'solo', groupId: null, endpoint, keys: { ...KEYS }, updatedAt: 'ts', ...over }];
}
const soloUser = (over = {}) => ({ displayName: '홍길동', solo: { plan: '180', startDate: START, readDays: {}, ...over } });

// 전송 흉내: endpoint에 들어 있는 표시에 따라 실패시킨다
function fakeSend() {
  const calls = [];
  const sendPush = async (subscription, payload, options) => {
    calls.push({ subscription, payload: JSON.parse(payload), options });
    const m = /status(\d+)/.exec(subscription.endpoint);
    if (m) throw Object.assign(new Error('push failed ' + subscription.endpoint), { statusCode: +m[1], endpoint: subscription.endpoint });
    if (subscription.endpoint.includes('timeout')) throw new Error('socket hang up ' + subscription.endpoint);
  };
  return { calls, sendPush };
}

async function run(db, over = {}) {
  const lines = [];
  const send = over.send || fakeSend();
  const result = await S.runReminders({
    db, sendPush: send.sendPush, now: AM, slot: 'am', dryRun: false, log: l => lines.push(l), data: DATA, ...over.opts,
  });
  return { ...result, lines, calls: send.calls };
}

function world() {
  return Object.fromEntries([
    // A: 혼자, 오늘 안 읽음 → 보냄
    sub('uidA'), ['users/uidA', soloUser()],
    // B: 혼자, 오늘 읽음, 암송 시작일 없음 → 남은 일 없음
    sub('uidB'), ['users/uidB', soloUser({ readDays: { 12: true } })],
    // C: 조 모드, 읽음, 이번 주 암송 1구절 남음 → 암송 알림
    sub('uidC', { mode: 'group', groupId: 'GRP001' }),
    ['users/uidC', { memorized: { [W1A]: '2026-12-30' }, solo: { plan: '180', startDate: START, readDays: {} } }],
    ['groups/GRP001', { name: '비밀조', startDate: START, memoStart: '2026-12-28' }],
    ['groups/GRP001/members/uidC', { displayName: '김조원', plan: '180', readDays: { 12: true } }],
    // D: 조 모드, 같은 조, 읽음·암송 다 함 → 남은 일 없음
    sub('uidD', { mode: 'group', groupId: 'GRP001' }),
    ['users/uidD', { memorized: { [W1A]: '2026-12-30', [W1B]: '2026-12-30' } }],
    ['groups/GRP001/members/uidD', { displayName: '박조원', plan: '180', readDays: { 12: true } }],
  ]);
}

test('대상 선정: 남은 일이 있는 기기에만 보내고 보냄 표시를 쓴다', async () => {
  const db = fakeDb(world());
  const r = await run(db);
  assert.deepStrictEqual(
    { subs: r.counts.subs, targets: r.counts.targets, sent: r.counts.sent, nothing: r.counts.skippedNothingDue, failed: r.counts.failed },
    { subs: 4, targets: 2, sent: 2, nothing: 2, failed: 0 });
  assert.strictEqual(r.ok, true);
  const byEndpoint = Object.fromEntries(r.calls.map(c => [c.subscription.endpoint, c]));
  const a = byEndpoint[fcm('uidA')], c = byEndpoint[fcm('uidC')];
  assert.deepStrictEqual(a.payload, { title: '오늘의 말씀 · Day 12', body: DATA.schedules['180'][11].l, url: './?from=push', tag: 'reminder', id: `${TODAY}#am` });
  assert.deepStrictEqual(c.payload, { title: '이번 주 암송', body: '「중심되신 그리스도」 2구절 중 1구절 남았어요', url: './?from=push&go=memorize', tag: 'reminder', id: `${TODAY}#am` });
  assert.deepStrictEqual(a.subscription, { endpoint: fcm('uidA'), keys: KEYS });
  assert.deepStrictEqual(a.options, { TTL: 4 * 3600, urgency: 'high', topic: 'reminder-am' });
  assert.strictEqual(db.docs.get(`pushSubs/${hash(fcm('uidA'))}`).lastSentAm, TODAY);
  assert.strictEqual(db.docs.get(`pushSubs/${hash(fcm('uidC'))}`).lastSentAm, TODAY);
  assert.strictEqual(db.docs.get(`pushSubs/${hash(fcm('uidB'))}`).lastSentAm, undefined);
  assert.deepStrictEqual(db.ops.deletes, []);
});

test('모드는 구독 문서의 값: 프로필의 activeMode가 달라도 그 기기의 모드로 판단한다', async () => {
  const w = world();
  w['users/uidC'].activeMode = 'solo'; // 프로필은 혼자라고 하지만 이 기기는 조 모드 → 조 기록으로는 읽음
  const r = await run(fakeDb(w));
  assert.strictEqual(r.calls.find(c => c.subscription.endpoint === fcm('uidC')).payload.title, '이번 주 암송');
});

test('다시 돌리면(예비 실행) 이미 보낸 기기에는 안 보내고 문서도 더 읽지 않는다', async () => {
  const db = fakeDb(world());
  await run(db);
  db.ops.reads.length = 0;
  const r = await run(db);
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, already: r.counts.skippedAlreadySent, nothing: r.counts.skippedNothingDue },
    { targets: 0, sent: 0, already: 2, nothing: 2 });
  assert.ok(!db.ops.reads.includes('users/uidA') && !db.ops.reads.includes('users/uidC'));
  assert.strictEqual(r.ok, true);
});

test('같은 날 저녁은 다시 보낸다 (보냄 표시는 시간대까지 같아야 건너뜀), 다음 날 아침도', async () => {
  const db = fakeDb(world());
  await run(db);
  const pm = await run(db, { opts: { now: PM, slot: 'pm' } });
  assert.strictEqual(pm.counts.sent, 2);
  assert.strictEqual(pm.calls.find(c => c.subscription.endpoint === fcm('uidA')).payload.title, '오늘 말씀을 아직 안 읽었어요');
  assert.strictEqual(db.docs.get(`pushSubs/${hash(fcm('uidA'))}`).lastSentPm, TODAY);
  assert.deepStrictEqual(pm.calls[0].options, { TTL: 3 * 3600 + 600 - 60, urgency: 'high', topic: 'reminder-pm' }); // 한국 자정 전에 만료
  const next = await run(db, { opts: { now: new Date(AM.getTime() + 86400000) } });
  assert.strictEqual(next.counts.sent, 4); // 다음 날은 Day 13 — 어제(Day 12)만 읽은 기기도 다시 대상
  assert.strictEqual(next.calls.find(c => c.subscription.endpoint === fcm('uidA')).payload.title, '오늘의 말씀 · Day 13');
});

test('404·410은 구독 문서를 지우고, 그 밖의 오류는 건수만 세고 계속한다', async () => {
  const w = world();
  for (const [uid, name] of [['uidE', 'status410'], ['uidF', 'status404'], ['uidG', 'status500'], ['uidH', 'timeout']]) {
    const [p, d] = sub(uid, { endpoint: fcm(name) });
    w[p] = d; w[`users/${uid}`] = soloUser();
  }
  const db = fakeDb(w);
  const r = await run(db);
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, cleaned: r.counts.cleaned, failed: r.counts.failed },
    { targets: 6, sent: 2, cleaned: 2, failed: 2 });
  assert.strictEqual(r.ok, true); // 일부라도 보냈으면 성공
  assert.deepStrictEqual(db.ops.deletes.sort(), [`pushSubs/${hash(fcm('status404'))}`, `pushSubs/${hash(fcm('status410'))}`].sort());
  assert.ok(!db.docs.has(`pushSubs/${hash(fcm('status410'))}`));
  // 실패한 기기는 문서가 그대로이고 보냄 표시가 없어 다음 실행(예비)에서 다시 시도된다
  assert.strictEqual(db.docs.get(`pushSubs/${hash(fcm('status500'))}`).lastSentAm, undefined);
  assert.ok(r.lines.some(l => l === '실패 상태 코드: 0×1, 500×1'));
  const again = await run(db);
  assert.deepStrictEqual({ targets: again.counts.targets, sent: again.counts.sent, failed: again.counts.failed, already: again.counts.skippedAlreadySent },
    { targets: 2, sent: 0, failed: 2, already: 2 });
});

test('보낼 대상이 있었는데 전부 실패하면 ok=false, 정리만 있었으면 ok=true', async () => {
  const [p1, d1] = sub('uidG', { endpoint: fcm('status403') });
  const allFail = await run(fakeDb({ [p1]: d1, 'users/uidG': soloUser() }));
  assert.strictEqual(allFail.ok, false);
  assert.deepStrictEqual({ targets: allFail.counts.targets, sent: allFail.counts.sent, failed: allFail.counts.failed }, { targets: 1, sent: 0, failed: 1 });

  const [p2, d2] = sub('uidE', { endpoint: fcm('status410') });
  const onlyCleaned = await run(fakeDb({ [p2]: d2, 'users/uidE': soloUser() }));
  assert.strictEqual(onlyCleaned.ok, true);
  // 실패는 아니지만 "한 건도 못 보냄"은 눈에 띄게 남긴다 (건수만)
  assert.strictEqual(onlyCleaned.warnings.length, 1);
  assert.match(onlyCleaned.warnings[0], /대상 1건.*정리/);
  assert.ok(onlyCleaned.lines.some(l => l.startsWith('주의: ')));
  assert.deepStrictEqual(allFail.warnings, []);

  const nothing = await run(fakeDb({}));
  assert.strictEqual(nothing.ok, true);
  assert.strictEqual(nothing.counts.subs, 0);
});

test('알려진 푸시 서비스가 아니거나 모양이 틀린 구독은 건너뛴다 (보내지도 읽지도 않음)', async () => {
  const w = {};
  const bad = [
    sub('uid1', { endpoint: 'https://evil.example.com/collect' }),
    sub('uid2', { endpoint: 'http://fcm.googleapis.com/fcm/send/x' }),
    sub('uid3', { endpoint: 'https://fcm.googleapis.com.evil.example/x' }),
    sub('uid4', { endpoint: 'https://127.0.0.1/x' }),
    sub('uid5', { endpoint: fcm('keys'), keys: { p256dh: 'short', auth: 'short' } }),
    sub('uid6', { endpoint: fcm('nokeys'), keys: null }),
    sub('uid/7', { endpoint: fcm('slash') }),
    sub('uid8', { endpoint: fcm('mode'), mode: 'both' }),
    sub('uid9', { endpoint: fcm('gid'), mode: 'group', groupId: 'A/members/B' }),
  ];
  for (const [p, d] of bad) { w[p] = d; if (!d.uid.includes('/')) w[`users/${d.uid}`] = soloUser(); }
  const db = fakeDb(w);
  const r = await run(db);
  assert.deepStrictEqual({ subs: r.counts.subs, invalid: r.counts.skippedInvalid, targets: r.counts.targets }, { subs: 9, invalid: 9, targets: 0 });
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual(db.ops.reads, []);
  assert.deepStrictEqual(db.ops.deletes, []); // 건너뛸 뿐 지우지 않는다
});

test('isPushEndpoint: 구글·애플·모질라·마이크로소프트의 https 주소만', () => {
  for (const ok of [
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://fcm.googleapis.com/wp/abc',
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://wns2-pn1p.notify.windows.com/w/?token=BQYAAAB',
  ]) assert.strictEqual(S.isPushEndpoint(ok), true, ok);
  for (const no of [
    'http://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x',
    'https://push.apple.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://notify.windows.com.evil.example/x',
    'https://example.com/?u=https://fcm.googleapis.com/', 'https://localhost/x', 'not a url', '', null, undefined, 123,
    'https://fcm.googleapis.com/' + 'a'.repeat(2048),
  ]) assert.strictEqual(S.isPushEndpoint(no), false, String(no).slice(0, 60));
});

test('연습 실행: 보내지 않고 아무것도 쓰지 않으며 대상 건수만 센다', async () => {
  const w = world();
  const [p, d] = sub('uidE', { endpoint: fcm('status410') });
  w[p] = d; w['users/uidE'] = soloUser();
  const db = fakeDb(w);
  const before = structuredClone([...db.docs]);
  const r = await run(db, { opts: { dryRun: true } });
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual(db.ops.updates, []);
  assert.deepStrictEqual(db.ops.deletes, []);
  assert.deepStrictEqual([...db.docs], before);
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, cleaned: r.counts.cleaned }, { targets: 3, sent: 0, cleaned: 0 });
  assert.strictEqual(r.ok, true);
  assert.ok(r.lines[0].includes('연습 실행'));
});

test('출력에는 건수만: uid·이름·조 코드·기기 주소·키·오류 원문이 없다', async () => {
  const w = world();
  for (const [uid, name] of [['uidE', 'status410'], ['uidG', 'status500'], ['uidH', 'timeout']]) {
    const [p, d] = sub(uid, { endpoint: fcm(name) });
    w[p] = d; w[`users/${uid}`] = soloUser();
  }
  const [bp, bd] = sub('uidBad', { endpoint: 'https://evil.example.com/collect' });
  w[bp] = bd;
  const db = fakeDb(w);
  const r = await run(db);
  const out = r.lines.join('\n');
  const secrets = ['uid', 'GRP001', '비밀조', '홍길동', '조원', 'ENDPOINT-SECRET', 'googleapis', 'evil.example', 'https://',
    KEYS.p256dh, KEYS.auth, 'push failed', 'socket hang up', ...[...db.docs.keys()].map(p => p.split('/')[1])];
  for (const s of secrets) assert.ok(!out.includes(s), `출력에 "${s}"가 있음:\n${out}`);
  assert.deepStrictEqual(r.lines, [
    '[알림] 2026-12-31 아침(am)',
    '구독 8 · 대상 5 · 보냄 2 · 건너뜀(지금 시각 아님·꺼 둠) 0 · 건너뜀(남은 일 없음) 2 · 건너뜀(이미 보냄) 0 · 건너뜀(잘못된 구독) 1 · 정리 1 · 실패 2',
    '실패 상태 코드: 0×1, 500×1',
  ]);
});

test('같은 문서는 한 번만 읽는다 (같은 계정의 두 기기, 같은 조의 두 조원)', async () => {
  const w = world();
  const [p, d] = sub('uidA', { endpoint: fcm('uidA-second-device') });
  w[p] = d;
  const db = fakeDb(w);
  const r = await run(db);
  assert.strictEqual(r.counts.sent, 3);
  const count = path => db.ops.reads.filter(x => x === path).length;
  assert.strictEqual(count('users/uidA'), 1);
  assert.strictEqual(count('groups/GRP001'), 1);
  assert.strictEqual(count('groups/GRP001/members/uidC'), 1);
});

test('조 모드인데 조가 없으면 조원 문서를 읽지 않고, 읽기·암송 모두 알리지 않는다', async () => {
  const [p, d] = sub('uidX', { mode: 'group', groupId: 'GONE01' });
  const db = fakeDb({ [p]: d, 'users/uidX': { ...soloUser(), memoStart: START, memorized: {} } });
  const r = await run(db);
  assert.deepStrictEqual({ targets: r.counts.targets, nothing: r.counts.skippedNothingDue }, { targets: 0, nothing: 1 });
  assert.deepStrictEqual(db.ops.reads.sort(), ['groups/GONE01', 'users/uidX']);
});

test('보낸 뒤 구독 문서가 사라졌으면(알림 끔) 되살리지 않는다', async () => {
  const db = fakeDb(world());
  const send = fakeSend();
  const inner = send.sendPush;
  send.sendPush = async (s, p, o) => { await inner(s, p, o); db.docs.delete(`pushSubs/${hash(s.endpoint)}`); };
  const r = await run(db, { send });
  assert.deepStrictEqual({ sent: r.counts.sent, markFailed: r.counts.markFailed }, { sent: 2, markFailed: 0 }); // 문서 없음은 실패로 세지 않는다
  assert.ok(!db.docs.has(`pushSubs/${hash(fcm('uidA'))}`));
  assert.strictEqual(r.ok, true);
});

test('Firestore를 못 읽으면 오류를 던진다 (구독 목록 / 개별 문서)', async () => {
  const db1 = fakeDb(world());
  db1.collection = () => ({ limit: () => ({ get: async () => { throw new Error('UNAVAILABLE'); } }) });
  await assert.rejects(run(db1), /UNAVAILABLE/);
  const db2 = fakeDb(world(), { failRead: p => p === 'users/uidA' });
  await assert.rejects(run(db2), /읽기 실패/);
});

test('구독이 상한을 넘으면 상한까지만 처리하고 알린다', async () => {
  const db = fakeDb(world());
  const r = await run(db, { opts: { maxSubs: 3 } });
  assert.deepStrictEqual({ subs: r.counts.subs, over: r.counts.skippedOverLimit }, { subs: 3, over: 1 });
  assert.ok(r.lines.some(l => l.includes('상한(3)')));
});

test('예약 실행이 시간대 창을 벗어날 만큼 늦으면 아무것도 하지 않는다 (수동 실행은 제한 없음)', async () => {
  const late = new Date('2026-12-31T15:30:00Z'); // 한국 2027-01-01 00:30 — 저녁 예약이 자정을 넘김
  const db = fakeDb(world());
  const r = await run(db, { opts: { now: late, slot: 'pm', enforceWindow: true } });
  assert.strictEqual(r.stale, true);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual(db.ops.updates, []);
  const manual = await run(db, { opts: { now: late, slot: 'pm', enforceWindow: false } });
  assert.strictEqual(manual.counts.sent, 4); // 날짜가 넘어가 Day 13 기준 — 네 기기 모두 안 읽음

  assert.strictEqual(S.inSlotWindow('am', AM), true);
  assert.strictEqual(S.inSlotWindow('am', new Date('2026-12-31T02:59:00Z')), true);   // 한국 11:59
  assert.strictEqual(S.inSlotWindow('am', new Date('2026-12-31T03:00:00Z')), false);  // 한국 12:00
  assert.strictEqual(S.inSlotWindow('pm', PM), true);
  assert.strictEqual(S.inSlotWindow('pm', new Date('2026-12-31T14:59:00Z')), true);   // 한국 23:59
  assert.strictEqual(S.inSlotWindow('pm', new Date('2026-12-31T15:00:00Z')), false);  // 한국 00:00
});

test('auto: 기기마다 정한 시각이 된 기기에만 보내고, 지나간 시각은 3시간까지 챙긴다', async () => {
  const mk = () => {
    const w = {};
    for (const [uid, over] of [['u7', {}], ['u9', { amHour: 9 }], ['u5', { amHour: 5 }], ['uOff', { amHour: null }], ['uEve', { amHour: null, pmHour: 18 }]]) {
      const [p, d] = sub(uid, over); w[p] = d; w[`users/${uid}`] = soloUser();
    }
    return fakeDb(w);
  };
  const sentTo = r => r.calls.map(c => /send\/(\w+)-/.exec(c.subscription.endpoint)[1]).sort();
  const at = hhmm => new Date(`2026-12-31T${hhmm}:00+09:00`);
  // 06:50 — 7시 기기는 아직(정각 전에는 보내지 않는다). 5시 기기만 챙긴다(앞의 실행이 빠졌다고 치면 3시간 안)
  assert.deepStrictEqual(sentTo(await run(mk(), { opts: { now: at('06:50'), slot: 'auto' } })), ['u5']);
  const db = mk();
  // 07:00 — 7시 기기, 그리고 못 받은 5시 기기
  const r1 = await run(db, { opts: { now: at('07:00'), slot: 'auto' } });
  assert.deepStrictEqual(sentTo(r1), ['u5', 'u7']);
  assert.deepStrictEqual({ notNow: r1.counts.skippedNotNow, targets: r1.counts.targets }, { notNow: 3, targets: 2 });
  assert.strictEqual(r1.calls[0].payload.id, `${TODAY}#am`);
  assert.match(r1.calls.find(c => c.subscription.endpoint === fcm('u7')).payload.title, /^오늘의 말씀/); // 아침 문구
  // 07:20 — 이미 보낸 기기는 건너뜀
  const r2 = await run(db, { opts: { now: at('07:20'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r2.counts.sent, already: r2.counts.skippedAlreadySent }, { sent: 0, already: 2 });
  // 09:00 — 9시 기기
  assert.deepStrictEqual(sentTo(await run(db, { opts: { now: at('09:00'), slot: 'auto' } })), ['u9']);
  // 18:00 — 저녁 18시 기기 (저녁 문구)
  const r4 = await run(db, { opts: { now: at('18:00'), slot: 'auto' } });
  assert.deepStrictEqual(sentTo(r4), ['uEve']);
  assert.strictEqual(r4.calls[0].payload.id, `${TODAY}#pm`);
  assert.strictEqual(r4.calls[0].payload.title, '오늘 말씀을 아직 안 읽었어요');
  // 21:00 — 나머지(기본 21시). 아침을 꺼 둔 uOff도 저녁은 받는다
  assert.deepStrictEqual(sentTo(await run(db, { opts: { now: at('21:00'), slot: 'auto' } })), ['u5', 'u7', 'u9', 'uOff']);
  // 03:00 — 아무에게도
  const r6 = await run(mk(), { opts: { now: at('03:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r6.counts.sent, notNow: r6.counts.skippedNotNow, reads: r6.calls.length }, { sent: 0, notNow: 5, reads: 0 });
  assert.ok(r6.lines.some(l => l.includes('건너뜀(지금 시각 아님·꺼 둠) 5')));
});

test('am·pm을 지정하면 시각과 상관없이 보내되, 그 시간대를 꺼 둔 기기는 뺀다', async () => {
  const w = {};
  for (const [uid, over] of [['u9', { amHour: 9 }], ['uOff', { amHour: null }]]) { const [p, d] = sub(uid, over); w[p] = d; w[`users/${uid}`] = soloUser(); }
  const r = await run(fakeDb(w)); // 06:50, slot am
  assert.deepStrictEqual({ sent: r.counts.sent, notNow: r.counts.skippedNotNow }, { sent: 1, notNow: 1 });
  assert.strictEqual(r.calls[0].subscription.endpoint, fcm('u9'));
});

test('아침에 보낸 뒤 손으로 저녁을 돌려도, 이어지는 자동 실행이 아침 알림을 다시 보내지 않는다', async () => {
  const [p, d] = sub('u7');
  const db = fakeDb({ [p]: d, 'users/u7': soloUser() });
  const at = hhmm => new Date(`2026-12-31T${hhmm}:00+09:00`);
  assert.strictEqual((await run(db, { opts: { now: at('07:00'), slot: 'auto' } })).counts.sent, 1);
  assert.strictEqual((await run(db, { opts: { now: at('07:05'), slot: 'pm' } })).counts.sent, 1);   // 확인용 수동 실행
  const again = await run(db, { opts: { now: at('07:20'), slot: 'auto' } });                         // 아직 아침 창 안
  assert.deepStrictEqual({ sent: again.counts.sent, already: again.counts.skippedAlreadySent }, { sent: 0, already: 1 });
  assert.deepStrictEqual({ am: db.docs.get(p).lastSentAm, pm: db.docs.get(p).lastSentPm }, { am: TODAY, pm: TODAY });
  // 저녁 몫은 수동으로 이미 갔으므로 저녁 자동 실행도 건너뛴다
  assert.strictEqual((await run(db, { opts: { now: at('21:00'), slot: 'auto' } })).counts.sent, 0);
  // 다음 날 아침은 다시 보낸다
  assert.strictEqual((await run(db, { opts: { now: new Date('2027-01-01T07:00:00+09:00'), slot: 'auto' } })).counts.sent, 1);
});

test('읽는 사이 자정을 넘겼으면 보내지 않는다 (어제 날짜의 문구가 오늘 도착하지 않게)', async () => {
  const [p, d] = sub('uidA');
  const db = fakeDb({ [p]: d, 'users/uidA': soloUser() });
  const r = await run(db, { opts: { now: new Date('2026-12-31T23:50:00+09:00'), slot: 'auto', clock: () => new Date('2027-01-01T00:00:30+09:00') } });
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, late: r.counts.skippedTooLate }, { targets: 1, sent: 0, late: 1 });
  assert.strictEqual(r.calls.length, 0);
  assert.strictEqual(db.docs.get(p).lastSentPm, undefined);
});

test('시간대가 auto·am·pm이 아니면 거부', async () => {
  await assert.rejects(run(fakeDb({}), { opts: { slot: 'noon' } }), S.SafeError);
});

// ── CLI 쪽 ──
test('parseArgs: 인자와 환경 변수', () => {
  assert.deepStrictEqual(S.parseArgs(['am'], {}), { slot: 'am', dryRun: false });
  assert.deepStrictEqual(S.parseArgs(['pm', '--dry-run'], {}), { slot: 'pm', dryRun: true });
  assert.deepStrictEqual(S.parseArgs(['--slot=pm'], {}), { slot: 'pm', dryRun: false });
  assert.deepStrictEqual(S.parseArgs([], { SLOT: 'am', DRY_RUN: 'true' }), { slot: 'am', dryRun: true });
  assert.deepStrictEqual(S.parseArgs([], { SLOT: 'pm', DRY_RUN: 'false' }), { slot: 'pm', dryRun: false });
  assert.deepStrictEqual(S.parseArgs(['pm'], { SLOT: 'am' }), { slot: 'pm', dryRun: false });
  assert.deepStrictEqual(S.parseArgs([], {}), { slot: 'auto', dryRun: false }); // 아무것도 안 주면 기기마다 정한 시각
  assert.deepStrictEqual(S.parseArgs(['auto', '--dry-run'], {}), { slot: 'auto', dryRun: true });
  assert.deepStrictEqual(S.parseArgs([], { SLOT: 'auto' }), { slot: 'auto', dryRun: false });
  assert.throws(() => S.parseArgs(['noon'], {}), S.SafeError);
  assert.throws(() => S.parseArgs([], { SLOT: 'noon' }), S.SafeError);
  assert.throws(() => S.parseArgs(['noon'], {}), S.SafeError);
  assert.throws(() => S.parseArgs([], { SLOT: 'both' }), S.SafeError);
});

test('공개 키: 환경 변수가 먼저, 없으면 push-config.js, 파일이 없으면 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-config-'));
  try {
    assert.strictEqual(S.readVapidPublicKey({}, dir), null);
    fs.writeFileSync(path.join(dir, 'push-config.js'), "// 공개 키\nwindow.PUSH_CONFIG = { vapidPublicKey: 'BFromFile' };\n");
    assert.strictEqual(S.readVapidPublicKey({}, dir), 'BFromFile');
    assert.strictEqual(S.readVapidPublicKey({ VAPID_PUBLIC_KEY: '' }, dir), 'BFromFile'); // 빈 변수는 없는 것
    assert.strictEqual(S.readVapidPublicKey({ VAPID_PUBLIC_KEY: ' BFromEnv\n' }, dir), 'BFromEnv');
    fs.writeFileSync(path.join(dir, 'push-config.js'), 'window.PUSH_CONFIG = {');
    assert.strictEqual(S.readVapidPublicKey({}, dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('실제 web-push 라이브러리가 받는 형식으로 요청을 만든다 (암호화·VAPID 서명·TTL, 네트워크 없이)', async () => {
  const webpush = await import('web-push');
  const vapidKeys = webpush.generateVAPIDKeys(); // 테스트 안에서만 쓰고 버리는 키
  const vapid = { subject: 'https://yongmiraen.github.io/bible-reading180/', publicKey: vapidKeys.publicKey, privateKey: vapidKeys.privateKey };
  // sendNotification 대신 같은 인자를 받는 generateRequestDetails로 바꿔 실제 전송만 뺀다
  const send = S.makeSendPush({ sendNotification: (s, p, o) => Promise.resolve(webpush.generateRequestDetails(s, p, o)) }, vapid);
  const payload = JSON.stringify({ title: '오늘의 말씀 · Day 12', body: '창 20-26장', url: './?from=push', tag: 'reminder' });
  const details = await send({ endpoint: fcm('uidA'), keys: KEYS }, payload, { TTL: 14400, urgency: 'high', topic: 'reminder-am' });
  assert.strictEqual(details.method, 'POST');
  assert.strictEqual(details.endpoint, fcm('uidA'));
  assert.strictEqual(details.headers.TTL, 14400);
  assert.strictEqual(details.headers.Urgency, 'high');      // 절전 중인 휴대폰에도 미루지 않고 전달
  assert.strictEqual(details.headers.Topic, 'reminder-am'); // 아직 전달되지 않은 같은 시간대의 옛 알림을 바꿔 끼움
  assert.strictEqual(details.headers['Content-Encoding'], 'aes128gcm');
  assert.match(details.headers.Authorization, /^vapid t=.+, k=.+/);
  assert.ok(Buffer.isBuffer(details.body) && details.body.length > payload.length);
  assert.ok(!details.body.toString('latin1').includes('Day 12')); // 암호화되어 있다
});

test('main: 설정이 빠졌으면 고정된 안내만 출력하고 1로 끝난다 (비밀값 조각이 섞이지 않게)', async () => {
  const runMain = async (argv, env) => { const lines = []; return { code: await S.main(argv, env, l => lines.push(l)), out: lines.join('\n') }; };

  const badSlot = await runMain(['noon'], {});
  assert.strictEqual(badSlot.code, 1);
  assert.match(badSlot.out, /사용법/);
  const badEnvSlot = await runMain([], { SLOT: 'noon' });
  assert.strictEqual(badEnvSlot.code, 1);
  assert.match(badEnvSlot.out, /시간대/);

  const noKeys = await runMain(['am'], { VAPID_PUBLIC_KEY: 'BPublic' });
  assert.strictEqual(noKeys.code, 1);
  assert.match(noKeys.out, /VAPID_PRIVATE_KEY/);

  const badVapid = await runMain(['am'], { VAPID_PUBLIC_KEY: 'BPublic', VAPID_PRIVATE_KEY: 'PRIVATE-KEY-VALUE' });
  assert.strictEqual(badVapid.code, 1);
  assert.ok(!badVapid.out.includes('PRIVATE-KEY-VALUE'));

  // 서비스 계정 JSON이 깨져 있어도 원문이 출력되지 않는다 (JSON.parse 오류 문구에는 원문 조각이 들어간다)
  const badJson = await runMain(['am', '--dry-run'], { FIREBASE_SERVICE_ACCOUNT: '{"private_key": "TOP-SECRET-KEY-BODY' });
  assert.strictEqual(badJson.code, 1);
  assert.match(badJson.out, /FIREBASE_SERVICE_ACCOUNT/);
  assert.ok(!badJson.out.includes('TOP-SECRET'));

  const badKey = await runMain(['am', '--dry-run'], { FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'p', client_email: 'a@b.c', private_key: 'TOP-SECRET-KEY-BODY' }) });
  assert.strictEqual(badKey.code, 1);
  assert.ok(!badKey.out.includes('TOP-SECRET'));
});

test('보내는 내용에 날짜·시간대 표시(id)가 들어간다 — 기기가 같은 알림을 구별하는 데 쓴다', async () => {
  const [p, d] = sub('uidA');
  const r = await run(fakeDb({ [p]: d, 'users/uidA': soloUser() }));
  assert.strictEqual(r.calls[0].payload.id, `${TODAY}#am`);
  assert.strictEqual(r.calls[0].payload.tag, 'reminder');
});

test('자정이 코앞이면 보내지 않는다 (다음 날 도착하면 Day가 어긋난다)', async () => {
  const [p, d] = sub('uidA');
  const late = new Date('2026-12-31T14:58:30Z'); // 한국 23:58:30 → 자정까지 90초, 유효 시간 30초
  const db = fakeDb({ [p]: d, 'users/uidA': soloUser() });
  const r = await run(db, { opts: { now: late, slot: 'pm' } });
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, late: r.counts.skippedTooLate }, { targets: 1, sent: 0, late: 1 });
  assert.strictEqual(r.calls.length, 0);
  assert.strictEqual(db.docs.get(p).lastSentPm, undefined);
  assert.strictEqual(r.ok, true);
  // 넉넉히 남았으면 유효 시간은 자정 1분 전까지
  const ok = await run(fakeDb({ [p]: d, 'users/uidA': soloUser() }), { opts: { now: new Date('2026-12-31T14:50:00Z'), slot: 'pm' } });
  assert.strictEqual(ok.counts.sent, 1);
  assert.ok(ok.calls[0].options.TTL > 400 && ok.calls[0].options.TTL <= 540, String(ok.calls[0].options.TTL));
});

test('보냄 표시: 그사이 지워진 문서는 정상, 그 밖의 쓰기 실패는 주의로 남긴다', async () => {
  const [p, d] = sub('uidA');
  // 보내는 사이 사용자가 알림을 끔 → 문서 없음(code 5)
  const gone = fakeDb({ [p]: d, 'users/uidA': soloUser() });
  const sendThenDelete = { calls: [], sendPush: async () => { gone.docs.delete(p); } };
  const r1 = await run(gone, { send: sendThenDelete });
  assert.deepStrictEqual({ sent: r1.counts.sent, markFailed: r1.counts.markFailed }, { sent: 1, markFailed: 0 });
  assert.deepStrictEqual(r1.warnings, []);
  assert.ok(!gone.docs.has(p)); // 되살리지 않는다
  // 쓰기 자체가 실패
  const broken = fakeDb({ [p]: d, 'users/uidA': soloUser() }, { failWrite: (path, patch) => 'lastSentAm' in patch });
  const r2 = await run(broken);
  assert.deepStrictEqual({ sent: r2.counts.sent, markFailed: r2.counts.markFailed }, { sent: 1, markFailed: 1 });
  assert.strictEqual(r2.warnings.length, 1);
  assert.strictEqual(r2.ok, true);
});

// ── 기기를 잠깐 맡아 두기 (동시에 도는 실행이 한 기기에 두 번 보내지 않게) ──
const at31 = hhmm => new Date(`2026-12-31T${hhmm}:00+09:00`);

test('다른 실행이 보내는 중인 기기는 건너뛰고, 맡아 둔 시간이 지났으면 이어받는다', async () => {
  const [p, d] = sub('u7');
  const busy = fakeDb({ [p]: { ...d, sendingAm: { date: TODAY, until: Date.now() + 60000 } }, 'users/u7': soloUser() });
  const r1 = await run(busy, { opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r1.counts.sent, busy: r1.counts.skippedBusy, calls: r1.calls.length }, { sent: 0, busy: 1, calls: 0 });
  assert.strictEqual(busy.docs.get(p).lastSentAm, undefined);
  // 맡은 실행이 죽은 경우: 시간이 지나면 다음 실행이 보낸다 (그날 알림이 빠지지 않는다)
  const stale = fakeDb({ [p]: { ...d, sendingAm: { date: TODAY, until: Date.now() - 1 } }, 'users/u7': soloUser() });
  const r2 = await run(stale, { opts: { now: at31('07:20'), slot: 'auto' } });
  assert.strictEqual(r2.counts.sent, 1);
  assert.deepStrictEqual({ sent: stale.docs.get(p).lastSentAm, claim: stale.docs.get(p).sendingAm }, { sent: TODAY, claim: null });
  // 어제 맡아 둔 표시는 상관없다
  const old = fakeDb({ [p]: { ...d, sendingAm: { date: '2026-12-30', until: Date.now() + 60000 } }, 'users/u7': soloUser() });
  assert.strictEqual((await run(old, { opts: { now: at31('07:00'), slot: 'auto' } })).counts.sent, 1);
});

test('두 실행이 동시에 돌아도 한 기기에는 한 번만 보낸다', async () => {
  const w = {};
  for (const uid of ['a1', 'a2', 'a3']) { const [p, d] = sub(uid); w[p] = d; w[`users/${uid}`] = soloUser(); }
  const db = fakeDb(w);
  const send = fakeSend();
  const opts = { now: at31('07:00'), slot: 'auto' };
  const [x, y] = await Promise.all([run(db, { send, opts }), run(db, { send, opts })]);
  assert.strictEqual(send.calls.length, 3);
  assert.strictEqual(x.counts.sent + y.counts.sent, 3);
  assert.strictEqual(new Set(send.calls.map(c => c.subscription.endpoint)).size, 3);
});

test('보내지 못하면 맡아 둔 것을 풀고 보냄 표시는 쓰지 않는다 → 다음 실행이 다시 보낸다', async () => {
  const [p, d] = sub('u7');
  const db = fakeDb({ [p]: d, 'users/u7': soloUser() });
  const failing = { calls: [], sendPush: async () => { throw Object.assign(new Error('x'), { statusCode: 503 }); } };
  const r1 = await run(db, { send: failing, opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r1.counts.sent, failed: r1.counts.failed, ok: r1.ok }, { sent: 0, failed: 1, ok: false });
  assert.deepStrictEqual({ sent: db.docs.get(p).lastSentAm, claim: db.docs.get(p).sendingAm }, { sent: undefined, claim: null });
  const r2 = await run(db, { opts: { now: at31('07:20'), slot: 'auto' } });
  assert.strictEqual(r2.counts.sent, 1);
  assert.ok(r2.lines.some(l => l === '가장 늦게 간 알림: 정한 시각보다 20분 늦음'));
});

test('준비한 뒤 보내기 전에 알림을 끄거나 시각을 바꾸면 보내지 않는다', async () => {
  const mk = () => { const [p, d] = sub('u7'); return { p, db: fakeDb({ [p]: d, 'users/u7': soloUser() }) }; };
  const prep = async (db, send) => S.runReminders({ db, sendPush: send.sendPush, now: at31('07:00'), slot: 'auto', dryRun: false, data: DATA, prepareOnly: true });
  // 시각을 9시로 바꿈
  const a = mk(), sa = fakeSend();
  const pa = await prep(a.db, sa);
  assert.strictEqual(pa.counts.targets, 1);
  a.db.docs.set(a.p, { ...a.db.docs.get(a.p), amHour: 9 });
  const ra = await pa.deliver();
  assert.deepStrictEqual({ sent: ra.counts.sent, gone: ra.counts.skippedGone, calls: sa.calls.length }, { sent: 0, gone: 1, calls: 0 });
  assert.strictEqual(a.db.docs.get(a.p).sendingAm, undefined);
  // 알림을 끔(문서 삭제)
  const b = mk(), sb = fakeSend();
  const pb = await prep(b.db, sb);
  b.db.docs.delete(b.p);
  const rb = await pb.deliver();
  assert.deepStrictEqual({ sent: rb.counts.sent, gone: rb.counts.skippedGone, calls: sb.calls.length }, { sent: 0, gone: 1, calls: 0 });
  assert.ok(!b.db.docs.has(b.p)); // 되살리지 않는다
  // 같은 기기에 다른 계정이 로그인함
  const c = mk(), sc = fakeSend();
  const pc = await prep(c.db, sc);
  c.db.docs.set(c.p, { ...c.db.docs.get(c.p), uid: 'someoneElse' });
  assert.strictEqual((await pc.deliver()).counts.skippedGone, 1);
  assert.strictEqual(sc.calls.length, 0);
});

test('맡아 두는 쓰기가 실패하면 보내지 않고 실패로 센다', async () => {
  const [p, d] = sub('u7');
  const db = fakeDb({ [p]: d, 'users/u7': soloUser() }, { failWrite: (path, patch) => 'sendingAm' in patch && patch.sendingAm });
  const r = await run(db, { opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r.counts.sent, failed: r.counts.failed, calls: r.calls.length, ok: r.ok }, { sent: 0, failed: 1, calls: 0, ok: false });
  assert.ok(r.lines.some(l => l === '실패 상태 코드: 표시×1'));
});

test('유효 시간: 늦게 챙겨 보낸 알림도 정한 시각 + 4시간을 넘겨 도착하지 않는다', async () => {
  const [p, d] = sub('u7');
  const ttlAt = async hhmm => (await run(fakeDb({ [p]: d, 'users/u7': soloUser() }), { opts: { now: at31(hhmm), slot: 'auto' } })).calls[0].options.TTL;
  assert.strictEqual(await ttlAt('07:00'), 4 * 3600);
  assert.strictEqual(await ttlAt('09:30'), 1.5 * 3600);   // 7시 + 4시간 = 11시까지
  assert.strictEqual(S.ttlSeconds(at31('21:00'), 21), 3 * 3600 - 60); // 저녁은 자정이 먼저
  assert.strictEqual(S.ttlSeconds(at31('09:30')), 4 * 3600);          // 시각을 모르면(손으로 돌린 am·pm) 자정까지만 본다
});

// ── 정각에 맞춰 보내기 (runOnTheHour) ── 시계와 잠자기를 가짜로 바꿔 끼운다
function hourRun(db, start, over = {}) {
  let t = Date.parse(start);
  if (over.clockHook) over.clockHook({ add: ms => { t += ms; } }); // 테스트가 "시간이 흘렀다"를 흉내 낼 때
  const sleeps = [], lines = [];
  const send = over.send || fakeSend();
  const sentAt = [];
  const sendPush = async (...a) => { sentAt.push(new Date(t).toISOString()); return send.sendPush(...a); };
  const p = S.runOnTheHour({
    db, sendPush, dryRun: false, data: DATA, log: l => lines.push(l),
    nowFn: () => new Date(t), sleep: async ms => { sleeps.push(ms); t += ms; },
    ...over.opts,
  });
  return p.then(r => ({ ...r, lines, sleeps, sentAt, calls: send.calls, now: () => new Date(t) }));
}
const K = hms => `2026-12-31T${hms}+09:00`;
const oneSub = (uid, over) => { const [p, d] = sub(uid, over); return { [p]: d, [`users/${uid}`]: soloUser() }; };

test('정각 전에 시작한 실행은 정각까지 기다렸다가, 정각이 되는 순간 보낸다', async () => {
  const db = fakeDb(oneSub('u7'));
  const r = await hourRun(db, K('06:40:00'));
  assert.strictEqual(r.calls.length, 1);
  assert.deepStrictEqual(r.sentAt, ['2026-12-30T22:00:00.000Z']);      // 한국 07:00:00 정각
  assert.strictEqual(r.firstSendLagMs, 0);
  assert.strictEqual(r.sleeps.reduce((a, b) => a + b, 0), 20 * 60000); // 20분 기다림
  assert.ok(Math.max(...r.sleeps) <= 30000);                          // 한 번에 길게 자지 않는다
  assert.ok(r.lines.some(l => l === '다음 정각 07:00에 맞춰 보내려고 약 20분 기다립니다.'));
  assert.ok(r.lines.some(l => l === '정각 07:00 기준: 첫 알림 0.0초 뒤, 마지막 알림 0.0초 뒤에 보냄'));
  assert.ok(db.docs.has('pushLeases/2026-12-31T07'));
  assert.strictEqual(db.docs.get(Object.keys(oneSub('u7'))[0]).lastSentAm, TODAY);
  assert.strictEqual(r.ok, true);
});

test('같은 정각을 이미 다른 실행이 맡았으면 기다리지 않고 마친다 (보내지도 않는다)', async () => {
  const db = fakeDb({ ...oneSub('u7'), 'pushLeases/2026-12-31T07': { createdAt: 'x' } });
  const r = await hourRun(db, K('06:50:00'));
  assert.deepStrictEqual({ calls: r.calls.length, sleeps: r.sleeps.length }, { calls: 0, sleeps: 0 });
  assert.ok(r.lines.some(l => l === '다음 정각 07:00은 다른 실행이 맡고 있어 여기서 마칩니다.'));
});

test('정각이 멀거나(30분 넘게) 그 시각을 고른 기기가 없으면 기다리지 않는다', async () => {
  const far = await hourRun(fakeDb(oneSub('u7')), K('06:20:00'));
  assert.deepStrictEqual({ calls: far.calls.length, sleeps: far.sleeps.length }, { calls: 0, sleeps: 0 });
  const nobody = fakeDb(oneSub('u9', { amHour: 9 }));
  const r = await hourRun(nobody, K('06:40:00'));
  assert.deepStrictEqual({ calls: r.calls.length, sleeps: r.sleeps.length }, { calls: 0, sleeps: 0 });
  assert.ok(![...nobody.docs.keys()].some(k => k.startsWith('pushLeases/')));
});

test('정각을 지나서 시작한 실행은 못 받은 기기에 바로 보낸다 (그리고 다음 정각이 멀면 끝낸다)', async () => {
  const r = await hourRun(fakeDb(oneSub('u7')), K('07:20:00'));
  assert.deepStrictEqual({ calls: r.calls.length, sleeps: r.sleeps.length }, { calls: 1, sleeps: 0 });
  assert.deepStrictEqual(r.sentAt, ['2026-12-30T22:20:00.000Z']);
});

test('밀린 기기를 챙긴 뒤, 가까운 정각도 맡아 기다린다', async () => {
  const db = fakeDb({ ...oneSub('u7'), ...oneSub('u8', { amHour: 8 }) });
  const r = await hourRun(db, K('07:40:00'));
  assert.deepStrictEqual(r.sentAt, ['2026-12-30T22:40:00.000Z', '2026-12-30T23:00:00.000Z']); // 7시 기기는 바로, 8시 기기는 정각에
  assert.deepStrictEqual({ first: r.first.sent, second: r.counts.sent }, { first: 1, second: 1 });
});

test('알림 시간대가 아니면 구독을 읽지도 않는다', async () => {
  const db = fakeDb(oneSub('u7'));
  db.collection = () => { throw new Error('읽으면 안 됨'); };
  for (const t of ['02:00:00', '14:30:00', '04:20:00']) {
    const r = await hourRun(db, K(t));
    assert.deepStrictEqual({ idle: r.idle, ok: r.ok, calls: r.calls.length }, { idle: true, ok: true, calls: 0 });
  }
});

test('정각이 코앞이어도 밀린 기기를 먼저 챙기고(마지막 기회일 수 있다), 정각 몫은 정각에 보낸다', async () => {
  const db = fakeDb({ ...oneSub('u7'), ...oneSub('u5', { amHour: 5 }) });
  const r = await hourRun(db, K('06:59:30'));
  assert.deepStrictEqual(r.sentAt, ['2026-12-30T21:59:30.000Z', '2026-12-30T22:00:00.000Z']); // 5시 기기는 바로, 7시 기기는 07:00:00에
  // 07:59:30 — 5시 기기는 8시 정각이면 3시간이 차서 대상에서 빠진다. 기다리지 않고 지금 보낸다.
  const last = await hourRun(fakeDb(oneSub('u5', { amHour: 5 })), K('07:59:30'));
  assert.deepStrictEqual(last.sentAt, ['2026-12-30T22:59:30.000Z']);
});

test('밀린 기기를 챙기다 정각을 넘기면, 다음 정각을 기다리지 않고 그 정각 몫을 곧바로 보낸다', async () => {
  const db = fakeDb({ ...oneSub('u7'), ...oneSub('u5', { amHour: 5 }) });
  let clockRef;
  const slow = fakeSend();
  const inner = slow.sendPush;
  slow.sendPush = async (...a) => { if (a[0].endpoint === fcm('u5')) clockRef.add(110000); return inner(...a); }; // 5시 기기를 보내는 데 110초
  const r = await hourRun(db, K('06:58:20'), { send: slow, clockHook: c => { clockRef = c; } });
  assert.deepStrictEqual(r.calls.map(c => c.subscription.endpoint), [fcm('u5'), fcm('u7')]);
  assert.strictEqual(r.sentAt[1], '2026-12-30T22:00:10.000Z');   // 07:00:10 — 8시까지 기다리지 않는다
  assert.strictEqual(r.sleeps.length, 0);
  assert.deepStrictEqual({ first: r.first.sent, second: r.counts.sent }, { first: 1, second: 1 });
});

test('준비가 오래 걸려 정각을 넘겨 보내면, 유효 시간과 늦은 정도를 실제 시각으로 잡는다', async () => {
  const [p, d] = sub('u22', { pmHour: 22 });
  const db = fakeDb({ [p]: d, 'users/u22': soloUser() });
  let clockRef;
  const origDoc = db.doc.bind(db);
  db.doc = path => { const ref = origDoc(path); const get = ref.get; if (path === 'users/u22') ref.get = async () => { clockRef.add(115000); return get(); }; return ref; };
  const r = await hourRun(db, K('21:59:10'), { clockHook: c => { clockRef = c; } });
  assert.deepStrictEqual(r.sentAt, ['2026-12-31T13:01:15.000Z']);                 // 22:01:15 (준비 시작 21:59:20 + 115초)
  assert.strictEqual(r.calls[0].options.TTL, 2 * 3600 - 75 - 60);                // 자정 1분 전까지 — 정각 기준(7140)이 아니라 실제 시각 기준
  assert.ok(r.lines.some(l => l === '가장 늦게 간 알림: 정한 시각보다 1분 늦음'));
  assert.ok(r.lines.some(l => l === '정각 22:00 기준: 첫 알림 75.0초 뒤, 마지막 알림 75.0초 뒤에 보냄'));
});

test('읽고 맡는 사이 자정을 넘기면 어제 알림을 보내지 않고, 맡아 둔 것도 푼다', async () => {
  const [p, d] = sub('u22', { pmHour: 22 });
  const db = fakeDb({ [p]: d, 'users/u22': soloUser() });
  let t = Date.parse(K('23:57:50'));
  const origTx = db.runTransaction.bind(db);
  let n = 0;
  db.runTransaction = fn => origTx(fn).then(v => { if (n++ === 0) t += 140000; return v; }); // 맡는 데 140초 → 00:00:10
  const send = fakeSend();
  const r = await S.runReminders({ db, sendPush: send.sendPush, now: new Date(t), slot: 'auto', dryRun: false, data: DATA, clock: () => new Date(t) });
  assert.deepStrictEqual({ calls: send.calls.length, late: r.counts.skippedTooLate, sent: r.counts.sent }, { calls: 0, late: 1, sent: 0 });
  assert.deepStrictEqual({ sent: db.docs.get(p).lastSentPm, claim: db.docs.get(p).sendingPm }, { sent: undefined, claim: null });
});

test('다른 실행이 이어받은 뒤에 끝난 실행은 그 실행의 "보내는 중" 표시를 건드리지 않는다', async () => {
  const mk = () => { const [p, d] = sub('u7'); return { p, db: fakeDb({ [p]: d, 'users/u7': soloUser() }) }; };
  const other = { date: TODAY, until: Date.now() + 60000, owner: 'other-run' };
  // 보내는 사이 다른 실행이 이어받음 → 실패해도 그 표시를 풀지 않는다
  const a = mk();
  const failing = { calls: [], sendPush: async () => { a.db.docs.set(a.p, { ...a.db.docs.get(a.p), sendingAm: other }); throw Object.assign(new Error('x'), { statusCode: 503 }); } };
  await run(a.db, { send: failing, opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual(a.db.docs.get(a.p).sendingAm, other);
  // 성공했으면 보냄 표시는 쓰되(사실이므로) 남의 표시는 그대로 둔다
  const b = mk();
  const ok = { calls: [], sendPush: async () => { b.db.docs.set(b.p, { ...b.db.docs.get(b.p), sendingAm: other }); } };
  await run(b.db, { send: ok, opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: b.db.docs.get(b.p).lastSentAm, claim: b.db.docs.get(b.p).sendingAm }, { sent: TODAY, claim: other });
  // 보내는 사이 그 기기에 다른 계정이 로그인함 → 새 계정의 문서에 보냄 표시를 쓰지 않는다
  const c = mk();
  const swap = { calls: [], sendPush: async () => { c.db.docs.set(c.p, { ...c.db.docs.get(c.p), uid: 'newUser', sendingAm: undefined }); } };
  const rc = await run(c.db, { send: swap, opts: { now: at31('07:00'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: rc.counts.sent, mark: c.db.docs.get(c.p).lastSentAm }, { sent: 1, mark: undefined });
});

test('정각 준비가 실패하면 실패로 끝내고, 정각 전이면 표식을 지워 뒤의 실행이 맡을 수 있게 한다', async () => {
  // 정각 40초 전, 구독 목록을 읽다가 실패 → 아직 정각 전이므로 표식을 지운다
  const db = fakeDb(oneSub('u7'));
  const orig = db.collection.bind(db);
  let n = 0;
  db.collection = name => (name === 'pushSubs' && ++n === 2) ? { limit: () => ({ get: async () => { throw new Error('UNAVAILABLE'); } }) } : orig(name);
  await assert.rejects(hourRun(db, K('06:40:00')), /UNAVAILABLE/);
  assert.ok(![...db.docs.keys()].some(k => k.startsWith('pushLeases/')));
  // 프로필 하나를 못 읽은 경우: 준비된 것은 정각에 보내고 나서 실패로 끝낸다 (정각이 지났으니 표식은 그대로 — 뒤의 실행이 못 받은 기기를 챙긴다)
  const db2 = fakeDb({ ...oneSub('u7'), ...oneSub('ok7') }, { failRead: p => p === 'users/u7' });
  const sent = [];
  const send = { calls: sent, sendPush: async s => { sent.push(s.endpoint); } };
  await assert.rejects(hourRun(db2, K('06:40:00'), { send }), /읽기 실패/);
  assert.ok(sent.length <= 1 && sent.every(e => e === fcm('ok7')));
});

test('보내는 중 예상하지 못한 오류가 나면 성공으로 끝내지 않는다', async () => {
  const [p, d] = sub('u7');
  const db = fakeDb({ [p]: d, 'users/u7': soloUser() });
  let n = 0;
  const clock = () => { if (n++ > 0) throw new Error('clock broke'); return at31('07:00'); };
  await assert.rejects(S.runReminders({ db, sendPush: fakeSend().sendPush, now: at31('07:00'), slot: 'auto', dryRun: false, data: DATA, clock }), /clock broke/);
});

test('밀린 기기가 많아도 지금 시각이 된 기기부터 보낸다', async () => {
  const w = {};
  for (let i = 0; i < 20; i++) Object.assign(w, oneSub('late' + i, { amHour: 5 + (i % 2) })); // 5시·6시 기기 20대 (못 받음)
  Object.assign(w, oneSub('onTime'));                                                          // 7시 기기
  const r = await run(fakeDb(w), { opts: { now: at31('07:00'), slot: 'auto' } });
  assert.strictEqual(r.calls.length, 21);
  assert.strictEqual(r.calls[0].subscription.endpoint, fcm('onTime'));
});

test('정각을 함께 기다린 두 실행이 동시에 보내도 한 번만 간다', async () => {
  const db = fakeDb(oneSub('u7'));
  const send = fakeSend();
  const [a, b] = await Promise.all([hourRun(db, K('06:59:30'), { send }), hourRun(db, K('06:59:40'), { send })]);
  assert.strictEqual(send.calls.length, 1);
  assert.strictEqual(a.counts.sent + b.counts.sent, 1);
});

test('연습 실행은 기다리지 않고, 기다렸을 정각만 알려 준다', async () => {
  const db = fakeDb(oneSub('u7'));
  const r = await hourRun(db, K('06:40:00'), { opts: { dryRun: true } });
  assert.deepStrictEqual({ calls: r.calls.length, sleeps: r.sleeps.length }, { calls: 0, sleeps: 0 });
  assert.ok(r.lines.some(l => l === '다음 정각 07:00까지 약 20분 — 실제 실행이면 기다렸다가 정각에 보냅니다.'));
  assert.ok(![...db.docs.keys()].some(k => k.startsWith('pushLeases/')));
});

test('정각 표식: 지난 정각의 표식은 지우고, 기다리지 않는 설정(0분)이면 만들지 않는다', async () => {
  const db = fakeDb({ ...oneSub('u7'), 'pushLeases/2026-12-30T21': { createdAt: 'x' }, 'pushLeases/2026-12-31T05': { createdAt: 'x' } });
  await hourRun(db, K('06:40:00'));
  assert.deepStrictEqual([...db.docs.keys()].filter(k => k.startsWith('pushLeases/')), ['pushLeases/2026-12-31T07']);
  const db2 = fakeDb(oneSub('u7'));
  const r = await hourRun(db2, K('06:40:00'), { opts: { leadMin: 0 } });
  assert.deepStrictEqual({ calls: r.calls.length, sleeps: r.sleeps.length }, { calls: 0, sleeps: 0 });
});

test('저녁 정각도 같다 (21시), 출력에는 건수와 시각만', async () => {
  const r = await hourRun(fakeDb(oneSub('u7')), K('20:45:00'));
  assert.deepStrictEqual(r.sentAt, ['2026-12-31T12:00:00.000Z']);
  assert.strictEqual(r.calls[0].payload.id, `${TODAY}#pm`);
  for (const l of r.lines) for (const secret of ['u7', 'ENDPOINT-SECRET', 'https://', '홍길동']) assert.ok(!l.includes(secret), l);
});

test('기다릴 시간 설정(WAIT_MAX_MIN): 0~35(실행 제한 시간 안에 끝나야 한다), 없거나 이상하면 기본 30', () => {
  assert.deepStrictEqual(['', '0', '5', '30', '35', '55', '99', 'abc', '-3'].map(v => S.leadMinutes({ WAIT_MAX_MIN: v })), [30, 0, 5, 30, 35, 35, 35, 30, 30]);
  assert.strictEqual(S.leadMinutes({}), 30);
});
