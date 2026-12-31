// 기도제목·댓글 문서 ID 형식 규칙 — 에뮬레이터에서 실행:
//   firebase emulators:exec --project demo-memorize --only firestore,auth "node --test test/rules/prayer-id-rules.test.js"
// 문서 ID는 화면의 HTML 속성(data-id 등)에 들어간다. 조원이 SDK를 직접 불러 이상한 ID를 만들지 못하게 막는다.
const { test, before, after, beforeEach } = require('node:test');
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, setDoc, serverTimestamp } = require('firebase/firestore');

let env;
const GROUP = 'ABC234', ME = 'me-uid';

before(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  env = await initializeTestEnvironment({
    projectId: 'demo-memorize',
    firestore: { rules: fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8'), host, port: +port },
  });
});
after(async () => { if (env) await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'groups', GROUP), { name: '우리 조', startDate: '2026-11-01', owner: ME, createdAt: new Date() });
    await setDoc(doc(db, 'groups', GROUP, 'members', ME), { displayName: '나', plan: '180', readDays: {}, joinedAt: new Date(), updatedAt: new Date() });
    await setDoc(doc(db, 'groups', GROUP, 'prayers', 'existing1'), { authorUid: ME, authorName: '나', text: '기존 글', createdAt: new Date(), updatedAt: new Date() });
  });
});

const me = () => env.authenticatedContext(ME).firestore();
const prayer = () => ({ authorUid: ME, authorName: '나', text: '기도제목', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
const comment = () => ({ authorUid: ME, authorName: '나', text: '아멘', createdAt: serverTimestamp() });
const BAD_IDS = ['"><img src=x onerror=alert(1)>', "x' onclick='a", 'a b', '한글', 'a'.repeat(65)];

test('기도제목: 자동 생성 형태의 ID는 허용', async () => {
  await assertSucceeds(setDoc(doc(me(), 'groups', GROUP, 'prayers', 'Ab3dEf6hIj9kLm2nOp5q'), prayer()));
  await assertSucceeds(setDoc(doc(me(), 'groups', GROUP, 'prayers', 'a_b-1'), prayer()));
});

test('기도제목: 따옴표·꺾쇠·공백·한글·너무 긴 ID는 거부', async () => {
  for (const id of BAD_IDS) await assertFails(setDoc(doc(me(), 'groups', GROUP, 'prayers', id), prayer()));
});

test('댓글: 자동 생성 형태의 ID는 허용, 이상한 ID는 거부', async () => {
  await assertSucceeds(setDoc(doc(me(), 'groups', GROUP, 'prayers', 'existing1', 'comments', 'Zx9yWv8uTs7rQp6oNm5l'), comment()));
  for (const id of BAD_IDS) await assertFails(setDoc(doc(me(), 'groups', GROUP, 'prayers', 'existing1', 'comments', id), comment()));
});
