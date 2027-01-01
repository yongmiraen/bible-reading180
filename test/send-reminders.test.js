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
function fakeDb(initial, { failRead } = {}) {
  const docs = new Map(Object.entries(initial).map(([p, d]) => [p, structuredClone(d)]));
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
        async get() {
          ops.reads.push(p);
          if (failRead && failRead(p)) throw Object.assign(new Error(`읽기 실패 ${p}`), { code: 14 });
          const d = docs.get(p);
          return { exists: d !== undefined, data: () => structuredClone(d) };
        },
        async update(patch) {
          if (!docs.has(p)) throw Object.assign(new Error('NOT_FOUND'), { code: 5 }); // firebase-admin과 같은 코드
          ops.updates.push(p);
          docs.set(p, { ...docs.get(p), ...patch });
        },
        async delete() { ops.deletes.push(p); docs.delete(p); },
      };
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
  assert.deepStrictEqual(a.options, { TTL: 4 * 3600, urgency: 'normal' });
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
  assert.deepStrictEqual(pm.calls[0].options, { TTL: 3 * 3600 + 600 - 60, urgency: 'normal' }); // 한국 자정 전에 만료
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
  const db = mk();
  // 06:50 — 7시 기기, 그리고 5시 기기(앞의 실행이 빠졌다고 치면 3시간 안이라 챙김)
  const r1 = await run(db, { opts: { now: at('06:50'), slot: 'auto' } });
  assert.deepStrictEqual(sentTo(r1), ['u5', 'u7']);
  assert.deepStrictEqual({ notNow: r1.counts.skippedNotNow, targets: r1.counts.targets }, { notNow: 3, targets: 2 });
  assert.strictEqual(r1.calls[0].payload.id, `${TODAY}#am`);
  assert.match(r1.calls.find(c => c.subscription.endpoint === fcm('u7')).payload.title, /^오늘의 말씀/); // 아침 문구
  // 07:20 — 이미 보낸 기기는 건너뜀
  const r2 = await run(db, { opts: { now: at('07:20'), slot: 'auto' } });
  assert.deepStrictEqual({ sent: r2.counts.sent, already: r2.counts.skippedAlreadySent }, { sent: 0, already: 2 });
  // 08:50 — 9시 기기
  assert.deepStrictEqual(sentTo(await run(db, { opts: { now: at('08:50'), slot: 'auto' } })), ['u9']);
  // 17:50 — 저녁 18시 기기 (저녁 문구)
  const r4 = await run(db, { opts: { now: at('17:50'), slot: 'auto' } });
  assert.deepStrictEqual(sentTo(r4), ['uEve']);
  assert.strictEqual(r4.calls[0].payload.id, `${TODAY}#pm`);
  assert.strictEqual(r4.calls[0].payload.title, '오늘 말씀을 아직 안 읽었어요');
  // 20:50 — 나머지(기본 21시). 아침을 꺼 둔 uOff도 저녁은 받는다
  assert.deepStrictEqual(sentTo(await run(db, { opts: { now: at('20:50'), slot: 'auto' } })), ['u5', 'u7', 'u9', 'uOff']);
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
  assert.strictEqual((await run(db, { opts: { now: at('06:50'), slot: 'auto' } })).counts.sent, 1);
  assert.strictEqual((await run(db, { opts: { now: at('07:00'), slot: 'pm' } })).counts.sent, 1);   // 확인용 수동 실행
  const again = await run(db, { opts: { now: at('07:20'), slot: 'auto' } });                         // 아직 아침 창 안
  assert.deepStrictEqual({ sent: again.counts.sent, already: again.counts.skippedAlreadySent }, { sent: 0, already: 1 });
  assert.deepStrictEqual({ am: db.docs.get(p).lastSentAm, pm: db.docs.get(p).lastSentPm }, { am: TODAY, pm: TODAY });
  // 저녁 몫은 수동으로 이미 갔으므로 저녁 자동 실행도 건너뛴다
  assert.strictEqual((await run(db, { opts: { now: at('20:50'), slot: 'auto' } })).counts.sent, 0);
  // 다음 날 아침은 다시 보낸다
  assert.strictEqual((await run(db, { opts: { now: new Date('2027-01-01T06:50:00+09:00'), slot: 'auto' } })).counts.sent, 1);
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
  const details = await send({ endpoint: fcm('uidA'), keys: KEYS }, payload, { TTL: 14400, urgency: 'normal' });
  assert.strictEqual(details.method, 'POST');
  assert.strictEqual(details.endpoint, fcm('uidA'));
  assert.strictEqual(details.headers.TTL, 14400);
  assert.strictEqual(details.headers.Urgency, 'normal');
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
  const broken = fakeDb({ [p]: d, 'users/uidA': soloUser() });
  const origDoc = broken.doc.bind(broken);
  broken.doc = path => {
    const ref = origDoc(path);
    if (path.startsWith('pushSubs/')) ref.update = async () => { throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }); };
    return ref;
  };
  const r2 = await run(broken);
  assert.deepStrictEqual({ sent: r2.counts.sent, markFailed: r2.counts.markFailed }, { sent: 1, markFailed: 1 });
  assert.strictEqual(r2.warnings.length, 1);
  assert.strictEqual(r2.ok, true);
});
