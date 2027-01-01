// 알림 보내는 스크립트 — 실제 firebase-admin으로 Firestore 에뮬레이터에 붙여 검증 (전송만 가짜)
//   firebase emulators:exec --project demo-memorize --only firestore "node --test test/rules/send-reminders-emulator.test.js"
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const ROOT = path.join(__dirname, '..', '..');
const S = require(path.join(ROOT, 'scripts/send-reminders.js'));
const PROJECT = 'demo-memorize';
const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIRESTORE_EMULATOR_HOST = HOST;

const AM = new Date('2026-12-30T21:50:00Z'); // 한국 2026-12-31 06:50
const START = '2026-12-20';                  // 오늘 = Day 12
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const fcm = name => `https://fcm.googleapis.com/fcm/send/${name}-ENDPOINT-SECRET`;
const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
const KEYS = { p256dh: ecdh.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') };

let app, db;
const clear = () => fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
before(() => { app = initializeApp({ projectId: PROJECT }, 'send-reminders-test'); db = getFirestore(app); });
after(async () => { await clear(); if (app) await deleteApp(app); });

const subRef = name => db.doc(`pushSubs/${hash(fcm(name))}`);
const putSub = (name, uid, over = {}) => subRef(name).set({ uid, mode: 'solo', groupId: null, endpoint: fcm(name), keys: KEYS, updatedAt: new Date(), ...over });

beforeEach(async () => {
  await clear();
  // 혼자·안 읽음 / 혼자·읽음 / 조 모드·안 읽음 / 없어진 구독(410)
  await putSub('devA', 'uidA');
  await db.doc('users/uidA').set({ solo: { plan: '180', startDate: START, readDays: {} } });
  await putSub('devB', 'uidB');
  await db.doc('users/uidB').set({ solo: { plan: '180', startDate: START, readDays: { 12: true } } });
  await putSub('devC', 'uidC', { mode: 'group', groupId: 'GRP001' });
  await db.doc('users/uidC').set({ activeMode: 'group' });
  await db.doc('groups/GRP001').set({ name: '테스트조', startDate: START, owner: 'uidC' });
  await db.doc('groups/GRP001/members/uidC').set({ displayName: '김조원', plan: '365', readDays: { 11: true } });
  await putSub('status410', 'uidE');
  await db.doc('users/uidE').set({ solo: { plan: '180', startDate: START, readDays: {} } });
});

const fakeSend = calls => async (subscription, payload) => {
  calls.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
  if (subscription.endpoint.includes('status410')) throw Object.assign(new Error('gone'), { statusCode: 410 });
};
const runOnce = async (over = {}) => {
  const calls = [], lines = [];
  const r = await S.runReminders({ db, sendPush: fakeSend(calls), now: AM, slot: 'am', dryRun: false, log: l => lines.push(l), ...over });
  return { ...r, calls, lines };
};

test('에뮬레이터: 대상 선정 → 보냄 표시 기록 → 410 정리, 다시 돌리면 안 보냄', async () => {
  const first = await runOnce();
  assert.deepStrictEqual(
    { subs: first.counts.subs, targets: first.counts.targets, sent: first.counts.sent, nothing: first.counts.skippedNothingDue, cleaned: first.counts.cleaned, failed: first.counts.failed },
    { subs: 4, targets: 3, sent: 2, nothing: 1, cleaned: 1, failed: 0 });
  const titles = Object.fromEntries(first.calls.map(c => [c.endpoint, c.payload]));
  assert.strictEqual(titles[fcm('devA')].title, '오늘의 말씀 · Day 12');
  assert.strictEqual(titles[fcm('devC')].title, '오늘의 말씀 · Day 12'); // 조 시작일 + 조원 문서의 365일 일정
  assert.notStrictEqual(titles[fcm('devC')].body, titles[fcm('devA')].body);
  assert.strictEqual((await subRef('devA').get()).data().lastSentAm, '2026-12-31');
  assert.strictEqual((await subRef('devC').get()).data().lastSentAm, '2026-12-31');
  assert.strictEqual((await subRef('devB').get()).data().lastSentAm, undefined);
  assert.strictEqual((await subRef('status410').get()).exists, false);

  const second = await runOnce();
  assert.strictEqual(second.calls.length, 0);
  assert.deepStrictEqual({ subs: second.counts.subs, sent: second.counts.sent, already: second.counts.skippedAlreadySent, nothing: second.counts.skippedNothingDue },
    { subs: 3, sent: 0, already: 2, nothing: 1 });
});

test('에뮬레이터: 보냄 표시를 쓸 때 앱이 쓴 다른 필드는 그대로 남는다', async () => {
  await runOnce();
  const d = (await subRef('devA').get()).data();
  assert.deepStrictEqual({ uid: d.uid, mode: d.mode, groupId: d.groupId, endpoint: d.endpoint, keys: d.keys },
    { uid: 'uidA', mode: 'solo', groupId: null, endpoint: fcm('devA'), keys: KEYS });
});

test('에뮬레이터: 연습 실행은 보내지도 쓰지도 지우지도 않는다', async () => {
  const r = await runOnce({ dryRun: true });
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual({ targets: r.counts.targets, sent: r.counts.sent, cleaned: r.counts.cleaned }, { targets: 3, sent: 0, cleaned: 0 });
  assert.strictEqual((await subRef('devA').get()).data().lastSentAm, undefined);
  assert.strictEqual((await subRef('status410').get()).exists, true);
});

test('에뮬레이터: 명령줄 연습 실행 — 키 없이 붙고, 건수만 출력하고, 0으로 끝난다', async () => {
  const env = { ...process.env, FIRESTORE_EMULATOR_HOST: HOST, GCLOUD_PROJECT: PROJECT };
  for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'VAPID_PRIVATE_KEY', 'VAPID_PUBLIC_KEY', 'SLOT', 'DRY_RUN', 'GITHUB_EVENT_NAME']) delete env[k];
  const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts/send-reminders.js'), 'pm', '--dry-run'], { env, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(out.status, 0, out.stdout + out.stderr);
  const lines = out.stdout.trim().split(/\r?\n/);
  assert.match(lines[0], /^\[알림\] \d{4}-\d{2}-\d{2} 저녁\(pm\) · 연습 실행\(보내지 않음\)$/);
  assert.match(lines[1], /^구독 4 · 대상 \d+ · 보냄 0 · 건너뜀\(지금 시각 아님·꺼 둠\) 0 · 건너뜀\(남은 일 없음\) \d+ · 건너뜀\(이미 보냄\) 0 · 건너뜀\(잘못된 구독\) 0 · 정리 0 · 실패 0$/);
  assert.strictEqual(lines.length, 2);
  for (const s of ['uid', 'GRP001', 'ENDPOINT-SECRET', 'https://', '조원']) assert.ok(!(out.stdout + out.stderr).includes(s), s);
  assert.strictEqual((await subRef('devA').get()).data().lastSentAm, undefined);
});

test('에뮬레이터: 명령줄 실제 실행인데 푸시 키가 없으면 Firestore를 건드리기 전에 1로 끝난다', async () => {
  const env = { ...process.env, FIRESTORE_EMULATOR_HOST: HOST, GCLOUD_PROJECT: PROJECT, SLOT: 'am', VAPID_PUBLIC_KEY: '' };
  for (const k of ['VAPID_PRIVATE_KEY', 'DRY_RUN', 'GITHUB_EVENT_NAME']) delete env[k];
  const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts/send-reminders.js')], { env, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /^실패: /m);
  assert.strictEqual((await subRef('devA').get()).data().lastSentAm, undefined);
});
