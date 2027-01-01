// 알림 구독(pushSubs) 보안 규칙 테스트 — 에뮬레이터에서 실행:
//   firebase emulators:exec --project demo-memorize --only firestore,auth "node --test test/rules/push-subs-rules.test.js"
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, getDocs, collection, setDoc, updateDoc, deleteDoc, serverTimestamp } = require('firebase/firestore');

let env;
const ME = 'me-uid', OTHER = 'other-uid';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123:APA91bExample-_';
const KEYS = { p256dh: 'BPp-256-dh-public-key', auth: 'auth-secret' };

// 앱(push.js)이 문서 ID를 만드는 방법과 같아야 한다:
//   SHA-256( endpoint를 UTF-8로 인코딩한 바이트 ) → 16진 소문자 64자
//   브라우저: crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)) → 바이트마다 toString(16).padStart(2, '0')
const subId = endpoint => crypto.createHash('sha256').update(endpoint, 'utf8').digest('hex');

before(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  env = await initializeTestEnvironment({
    projectId: 'demo-memorize',
    firestore: { rules: fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8'), host, port: +port },
  });
});
after(async () => { if (env) await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const google = uid => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'google.com', identities: {} } }).firestore();
const emailUser = uid => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'password', identities: {} } }).firestore();
const anonymous = uid => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous', identities: {} } }).firestore();
const subRef = (db, endpoint = ENDPOINT) => doc(db, 'pushSubs', subId(endpoint));
const subData = (uid, over = {}) => ({ uid, mode: 'solo', groupId: null, endpoint: ENDPOINT, keys: { ...KEYS }, updatedAt: serverTimestamp(), ...over });
const seed = data => env.withSecurityRulesDisabled(ctx =>
  setDoc(doc(ctx.firestore(), 'pushSubs', subId(data.endpoint || ENDPOINT)), { ...subData(data.uid), updatedAt: new Date(), ...data }));
const readRaw = async (endpoint = ENDPOINT) => {
  let out;
  await env.withSecurityRulesDisabled(async ctx => { out = (await getDoc(doc(ctx.firestore(), 'pushSubs', subId(endpoint)))).data(); });
  return out;
};

// ── 만들기 ──
test('pushSubs: 본인 만들기 허용 (혼자 모드, groupId null)', async () => {
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME)));
});
test('pushSubs: 본인 만들기 허용 (조 모드, 조 코드) — merge로 써도 같다', async () => {
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { mode: 'group', groupId: 'TEST01' }), { merge: true }));
});
test('pushSubs: 문서 ID는 endpoint의 SHA-256 16진 소문자 — 대문자·다른 해시는 거부', async () => {
  const id = subId(ENDPOINT);
  assert.match(id, /^[0-9a-f]{64}$/);
  const db = google(ME);
  await assertSucceeds(setDoc(doc(db, 'pushSubs', id), subData(ME)));
  await assertFails(setDoc(doc(db, 'pushSubs', id.toUpperCase()), subData(ME)));
  await assertFails(setDoc(doc(db, 'pushSubs', subId(ENDPOINT + 'x')), subData(ME)));
  await assertFails(setDoc(doc(db, 'pushSubs', 'my-device'), subData(ME)));
});
test('pushSubs: 해시는 UTF-8 바이트 기준 (ASCII가 아닌 글자가 섞여도 TextEncoder 결과와 일치)', async () => {
  const endpoint = 'https://fcm.googleapis.com/fcm/send/한글-✓';
  await assertSucceeds(setDoc(subRef(google(ME), endpoint), subData(ME, { endpoint })));
});
test('pushSubs: 익명 계정 거부', async () => {
  await assertFails(setDoc(subRef(anonymous(ME)), subData(ME)));
});
test('pushSubs: Google이 아닌 로그인 방식은 거부 (앱은 Google 로그인만 쓴다)', async () => {
  await assertFails(setDoc(subRef(emailUser(ME)), subData(ME)));
});
test('pushSubs: 로그인하지 않으면 거부', async () => {
  await assertFails(setDoc(subRef(env.unauthenticatedContext().firestore()), subData(ME)));
});
test('pushSubs: 다른 uid로 쓰기 거부', async () => {
  await assertFails(setDoc(subRef(google(ME)), subData(OTHER)));
});
test('pushSubs: 허용 밖 필드 거부 (보냄 표시 포함)', async () => {
  await assertFails(setDoc(subRef(google(ME)), subData(ME, { lastSentAm: '2026-12-31' })));
  await assertFails(setDoc(subRef(google(ME)), subData(ME, { note: 'x' })));
});
test('pushSubs: mode·groupId 형식 오류 거부', async () => {
  const db = google(ME);
  await assertFails(setDoc(subRef(db), subData(ME, { mode: 'both' })));
  await assertFails(setDoc(subRef(db), subData(ME, { groupId: 'G'.repeat(41) })));
  await assertFails(setDoc(subRef(db), subData(ME, { groupId: 123 })));
  const noGroupId = subData(ME); delete noGroupId.groupId; // groupId는 혼자 모드여도 null로 꼭 넣어야 한다
  await assertFails(setDoc(subRef(db), noGroupId));
});
test('pushSubs: endpoint는 https://로 시작하고 2048자 이하', async () => {
  const db = google(ME);
  const http = 'http://fcm.googleapis.com/fcm/send/abc';
  await assertFails(setDoc(subRef(db, http), subData(ME, { endpoint: http })));
  const long = 'https://fcm.googleapis.com/' + 'a'.repeat(2048);
  await assertFails(setDoc(subRef(db, long), subData(ME, { endpoint: long })));
  const max = 'https://fcm.googleapis.com/'.padEnd(2048, 'a');
  await assertSucceeds(setDoc(subRef(db, max), subData(ME, { endpoint: max })));
});
test('pushSubs: keys는 문자열 p256dh·auth만', async () => {
  const db = google(ME);
  await assertFails(setDoc(subRef(db), subData(ME, { keys: { p256dh: KEYS.p256dh } })));
  await assertFails(setDoc(subRef(db), subData(ME, { keys: { ...KEYS, extra: 'x' } })));
  await assertFails(setDoc(subRef(db), subData(ME, { keys: { p256dh: 1, auth: KEYS.auth } })));
  await assertFails(setDoc(subRef(db), subData(ME, { keys: { p256dh: 'p'.repeat(201), auth: KEYS.auth } })));
  await assertFails(setDoc(subRef(db), subData(ME, { keys: { p256dh: KEYS.p256dh, auth: 'a'.repeat(101) } })));
  await assertFails(setDoc(subRef(db), subData(ME, { keys: 'x' })));
});
test('pushSubs: updatedAt은 서버 시각이어야 한다', async () => {
  await assertFails(setDoc(subRef(google(ME)), subData(ME, { updatedAt: new Date(2020, 0, 1) })));
});

test('pushSubs: 알림 시각 — 아침 5~11시, 저녁 17~22시, null(받지 않음), 필드 없음 허용', async () => {
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { amHour: 7, pmHour: 21 })));
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { amHour: 5, pmHour: 22 }), { merge: true }));
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { amHour: 11, pmHour: 17 }), { merge: true }));
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { amHour: null, pmHour: null }), { merge: true }));
  assert.strictEqual((await readRaw()).amHour, null);
  await assertSucceeds(setDoc(subRef(google(ME), ENDPOINT + 'x'), { ...subData(ME), endpoint: ENDPOINT + 'x' })); // 필드 없이
});
test('pushSubs: 알림 시각 — 범위 밖·정수가 아닌 값 거부', async () => {
  for (const bad of [{ amHour: 4 }, { amHour: 12 }, { amHour: 7.5 }, { amHour: '7' }, { amHour: true }, { pmHour: 16 }, { pmHour: 23 }, { pmHour: '21' }, { pmHour: 21.5 }]) {
    await assertFails(setDoc(subRef(google(ME)), subData(ME, bad)));
  }
  await seed({ uid: ME });
  await assertFails(setDoc(subRef(google(ME)), subData(ME, { amHour: 3 }), { merge: true }));
  await assertFails(updateDoc(subRef(google(ME)), { pmHour: 23, updatedAt: serverTimestamp() }));
});

// ── 고치기 ──
test('pushSubs: 본인 문서 mode·groupId 다시 쓰기 허용, 보냄 표시는 그대로 남는다', async () => {
  await seed({ uid: ME, lastSentAm: '2026-12-31' });
  await assertSucceeds(setDoc(subRef(google(ME)), subData(ME, { mode: 'group', groupId: 'TEST01' }), { merge: true }));
  const after = await readRaw();
  assert.strictEqual(after.mode, 'group');
  assert.strictEqual(after.lastSentAm, '2026-12-31');
});
test('pushSubs: 스크립트의 "보내는 중" 표시가 있어도 본인 필드는 고칠 수 있고, 그 표시는 앱이 바꿀 수 없다', async () => {
  const claim = { date: '2026-12-31', until: 1 };
  await seed({ uid: ME, sendingAm: claim, sendingPm: null });
  const db = google(ME);
  await assertSucceeds(setDoc(subRef(db), subData(ME, { amHour: 9 }), { merge: true }));
  assert.deepStrictEqual((await readRaw()).sendingAm, claim);
  await assertFails(setDoc(subRef(db), subData(ME, { sendingAm: null }), { merge: true }));
  await assertFails(updateDoc(subRef(db), { sendingPm: { date: '2026-12-31', until: 9e15 }, updatedAt: serverTimestamp() }));
});
test('pushLeases(정각 표식): 앱에서는 읽을 수도 쓸 수도 없다', async () => {
  await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), 'pushLeases', '2026-12-31T07'), { createdAt: 'x' }));
  const db = google(ME);
  await assertFails(getDoc(doc(db, 'pushLeases', '2026-12-31T07')));
  await assertFails(setDoc(doc(db, 'pushLeases', '2026-12-31T08'), { createdAt: 'x' }));
  await assertFails(deleteDoc(doc(db, 'pushLeases', '2026-12-31T07')));
});
test('pushSubs: 다른 계정 소유 문서는 가져올 수 없다 (전체를 다시 써도, uid만 바꿔도)', async () => {
  await seed({ uid: OTHER, lastSentAm: '2026-12-31' });
  await assertFails(setDoc(subRef(google(ME)), subData(ME), { merge: true }));
  // 주소를 몰라도 문서 ID만 알면 되는 부분 갱신 — 병합된 결과가 형식에 맞더라도 거부
  await assertFails(updateDoc(subRef(google(ME)), { uid: ME, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(subRef(google(ME)), { mode: 'group', groupId: 'TEST01', updatedAt: serverTimestamp() }));
  assert.strictEqual((await readRaw()).uid, OTHER);
});
test('pushSubs: 익명 계정은 덮어쓸 수 없다', async () => {
  await seed({ uid: OTHER });
  await assertFails(setDoc(subRef(anonymous(ME)), subData(ME), { merge: true }));
});
test('pushSubs: 앱은 보냄 표시를 바꾸거나 지울 수 없다', async () => {
  await seed({ uid: ME, lastSentAm: '2026-12-31' });
  const db = google(ME);
  await assertFails(setDoc(subRef(db), subData(ME, { lastSentAm: '2027-01-01' }), { merge: true }));
  await assertFails(updateDoc(subRef(db), { lastSentAm: 'x', updatedAt: serverTimestamp() }));
  // merge 없이 통째로 쓰면 보냄 표시가 지워지므로 거부된다 → 앱은 반드시 merge로 쓴다
  await assertFails(setDoc(subRef(db), subData(ME)));
  assert.strictEqual((await readRaw()).lastSentAm, '2026-12-31');
});
test('pushSubs: 고칠 때도 uid는 본인, updatedAt은 서버 시각', async () => {
  await seed({ uid: ME });
  const db = google(ME);
  await assertFails(updateDoc(subRef(db), { uid: OTHER, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(subRef(db), { mode: 'group', groupId: 'TEST01' }));
  await assertSucceeds(updateDoc(subRef(db), { mode: 'group', groupId: 'TEST01', updatedAt: serverTimestamp() }));
});
test('pushSubs: 고칠 때 endpoint를 다른 주소로 바꿀 수 없다 (문서 ID와 어긋남)', async () => {
  await seed({ uid: ME });
  await assertFails(updateDoc(subRef(google(ME)), { endpoint: ENDPOINT + 'x', updatedAt: serverTimestamp() }));
});

// ── 지우기 ──
test('pushSubs: 본인 문서 삭제 허용', async () => {
  await seed({ uid: ME });
  await assertSucceeds(deleteDoc(subRef(google(ME))));
});
test('pushSubs: 남의 문서 삭제 거부', async () => {
  await seed({ uid: OTHER });
  await assertFails(deleteDoc(subRef(google(ME))));
  await assertFails(deleteDoc(subRef(env.unauthenticatedContext().firestore())));
});

// ── 읽기 ──
test('pushSubs: 읽기(get·list) 거부 — 본인 문서도', async () => {
  await seed({ uid: ME });
  const db = google(ME);
  await assertFails(getDoc(subRef(db)));
  await assertFails(getDocs(collection(db, 'pushSubs')));
});
