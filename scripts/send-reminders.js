#!/usr/bin/env node
// 아침·저녁 알림 보내기 — GitHub 예약 실행(.github/workflows/push-reminders.yml)에서 돈다.
//   node scripts/send-reminders.js [auto|am|pm] [--dry-run]
//   auto(기본): 기기마다 정한 시각에 맞는 기기에만 보낸다 — 예약 실행이 쓴다.
//   am|pm   : 지금이 그 시간대라고 보고, 그 시간대를 켜 둔 모든 기기에 보낸다 — 손으로 돌려 확인할 때.
// 환경 변수: FIREBASE_SERVICE_ACCOUNT(서비스 계정 키 JSON), VAPID_PRIVATE_KEY,
//           VAPID_PUBLIC_KEY(없으면 push-config.js에서 읽음), VAPID_SUBJECT(선택), SLOT·DRY_RUN(인자 대신 쓸 수 있음)
// 공개 저장소라 실행 기록도 공개된다: 건수만 출력하고 uid·이름·기기 주소·오류 원문은 절대 출력하지 않는다.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const ReminderLogic = require(path.join(ROOT, 'lib/reminder-logic.js'));

const MAX_SUBS = 2000;                 // 한 번에 처리하는 구독 상한
const MAX_TTL_SECONDS = 4 * 60 * 60;   // 푸시 유효 시간: 4시간 (그 안에 기기가 켜지지 않으면 버린다)
const SEND_TIMEOUT_MS = 15000;
const DEFAULT_SUBJECT = 'https://yongmiraen.github.io/bible-reading180/';
const SEND_CONCURRENCY = 8;            // 동시에 처리하는 구독 수 (푸시 서비스가 느릴 때 실행이 끝없이 길어지지 않게)
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/; // uid·조 코드: 문서 경로에 넣어도 안전한 글자만

// 메시지를 그대로 출력해도 되는 오류. 그 밖의 오류는 원문에 주소·uid·키 조각이 섞일 수 있어 출력하지 않는다.
class SafeError extends Error {}

// ── 데이터 불러오기 ── (브라우저용 `window.X = ...` 파일을 가짜 window로 실행)
function loadWindowScript(file) {
  const win = {};
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window: win }, { filename: path.basename(file) });
  return JSON.parse(JSON.stringify(win)); // 다른 컨텍스트에서 만든 객체를 평범한 객체로
}

function loadData() {
  const schedule180 = loadWindowScript(path.join(ROOT, 'schedule-data.js')).SCHEDULE;
  const schedule365 = loadWindowScript(path.join(ROOT, 'schedule-data-365.js')).SCHEDULE_365;
  const memorizeData = loadWindowScript(path.join(ROOT, 'memorize-data.js')).MEMORIZE72;
  if (!Array.isArray(schedule180) || schedule180.length !== 180) throw new SafeError('schedule-data.js를 읽지 못했습니다');
  if (!Array.isArray(schedule365) || schedule365.length !== 365) throw new SafeError('schedule-data-365.js를 읽지 못했습니다');
  if (!memorizeData || !Array.isArray(memorizeData.sets)) throw new SafeError('memorize-data.js를 읽지 못했습니다');
  return { schedules: { 180: schedule180, 365: schedule365 }, memorizeData };
}

// 공개 키: 환경 변수가 먼저, 없으면 저장소 루트의 push-config.js (`window.PUSH_CONFIG = { vapidPublicKey: '...' }`)
function readVapidPublicKey(env, root) {
  if (env.VAPID_PUBLIC_KEY) return env.VAPID_PUBLIC_KEY.trim();
  const file = path.join(root || ROOT, 'push-config.js');
  if (!fs.existsSync(file)) return null;
  try {
    const cfg = loadWindowScript(file).PUSH_CONFIG;
    return cfg && typeof cfg.vapidPublicKey === 'string' && cfg.vapidPublicKey ? cfg.vapidPublicKey.trim() : null;
  } catch (_) {
    return null;
  }
}

// ── 구독 문서 검사 ──
// 알려진 푸시 서비스(구글·애플·모질라·마이크로소프트)의 https 주소만 보낸다.
// 구독 문서는 앱 사용자가 쓰는 값이라, 아무 주소로나 요청을 보내게 만드는 데 악용되지 않게 막는다.
function isPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  let u;
  try { u = new URL(endpoint); } catch (_) { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname;
  return h === 'fcm.googleapis.com'
    || h === 'updates.push.services.mozilla.com'
    || h.endsWith('.push.apple.com')
    || h.endsWith('.notify.windows.com');
}

function b64urlBytes(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_+/-]+=*$/.test(s)) return -1;
  return Buffer.from(s, 'base64url').length;
}

// 보낼 수 있는 구독 문서인가 (키 길이: p256dh 65바이트, auth 16바이트 — 틀리면 암호화 단계에서 매번 실패한다)
function isValidSub(sub) {
  if (!sub || typeof sub.uid !== 'string' || !ID_RE.test(sub.uid)) return false;
  if (sub.mode !== 'solo' && sub.mode !== 'group') return false;
  if (sub.groupId != null && (typeof sub.groupId !== 'string' || !ID_RE.test(sub.groupId))) return false;
  if (!isPushEndpoint(sub.endpoint)) return false;
  const k = sub.keys;
  return !!k && b64urlBytes(k.p256dh) === 65 && b64urlBytes(k.auth) === 16;
}

// 예약 실행이 몇 시간씩 밀렸을 때 날짜가 넘어간 알림을 보내지 않기 위한 창 (한국 시간)
//   아침: 04~11시, 저녁: 12~23시. 저녁 실행이 자정을 넘기면 "내일 저녁" 몫으로 기록돼 진짜 내일 저녁 알림이 빠진다.
function inSlotWindow(slot, now) {
  const h = ReminderLogic.kstHour(now);
  return slot === 'am' ? (h >= 4 && h < 12) : h >= 12;
}

// 푸시 유효 시간: 한국 시간 자정 1분 전까지. 자정이 코앞이면 0 이하 → 보내지 않는다(다음 날 도착하면 Day가 어긋난다).
function ttlSeconds(now) {
  return Math.min(MAX_TTL_SECONDS, ReminderLogic.secondsToKstMidnight(now) - 60);
}

// ── 핵심 ── (네트워크·환경 변수와 무관: 의존성은 모두 주입받는다)
//   db       : Firestore (firebase-admin) — collection().limit().get(), doc(path).get()/update()/delete()만 쓴다
//   sendPush : (subscription, payload문자열, {TTL, urgency}) → Promise. 실패하면 err.statusCode가 있는 오류
//   now      : Date / slot: 'auto'|'am'|'pm' / dryRun: 보내지도 쓰지도 않고 건수만 / log: 한 줄 출력 함수
//   data     : loadData() 결과 / enforceWindow: 예약 실행이면 true (시간대 창 밖이면 아무것도 안 함)
// 반환: { ok, counts } — ok가 false면 실패로 끝내야 한다(보낼 대상이 있었는데 전부 실패).
// Firestore 읽기 오류는 그대로 던진다(호출한 쪽이 원문을 출력하지 않고 실패 처리).
async function runReminders({ db, sendPush, now, slot, dryRun, log, data, enforceWindow, maxSubs, clock: clockOpt }) {
  if (slot !== 'am' && slot !== 'pm' && slot !== 'auto') throw new SafeError('시간대는 auto, am, pm 중 하나여야 합니다');
  const auto = slot === 'auto';
  log = log || (() => {});
  data = data || loadData();
  const limit = maxSubs || MAX_SUBS;
  const today = ReminderLogic.kstToday(now);
  const counts = {
    subs: 0, targets: 0, sent: 0,
    skippedNotNow: 0, skippedNothingDue: 0, skippedAlreadySent: 0, skippedInvalid: 0, skippedOverLimit: 0,
    skippedTooLate: 0, cleaned: 0, failed: 0, markFailed: 0,
  };
  const warnings = [];
  const startedAt = Date.now(); // 보내는 데 걸린 시간만큼 now를 앞으로 민다(자정 직전 판단용)
  const clock = clockOpt || (() => new Date(now.getTime() + (Date.now() - startedAt))); // clockOpt: 테스트용
  const failedByStatus = {};

  log(`[알림] ${today} ${auto ? '기기마다 정한 시각' : (slot === 'am' ? '아침' : '저녁') + `(${slot})`}${dryRun ? ' · 연습 실행(보내지 않음)' : ''}`);
  if (!auto && enforceWindow && !inSlotWindow(slot, now)) {
    log('예약 실행이 너무 늦게 시작되어 이번 시간대는 건너뜁니다.');
    return { ok: true, stale: true, counts };
  }

  const snap = await db.collection('pushSubs').limit(limit + 1).get();
  const docs = snap.docs.slice(0, limit);
  counts.subs = docs.length;
  counts.skippedOverLimit = snap.docs.length - docs.length; // 0 또는 1 = 상한을 넘겼다는 표시

  // 같은 문서는 한 번만 읽는다 (같은 계정의 여러 기기, 같은 조의 여러 조원)
  const cache = new Map();
  const read = p => {
    if (!cache.has(p)) cache.set(p, db.doc(p).get().then(s => (s.exists ? s.data() : null)));
    return cache.get(p);
  };

  const handle = async d => {
    const sub = d.data() || {};
    if (!isValidSub(sub)) { counts.skippedInvalid++; return; }
    // 이 기기에 지금 보낼 시간대. auto: 기기가 정한 시각 기준 / am·pm 지정: 그 시간대를 꺼 둔 기기만 뺀다
    const s = auto ? ReminderLogic.dueSlot(sub, now) : (ReminderLogic.slotHour(sub, slot) === null ? null : slot);
    if (!s) { counts.skippedNotNow++; return; }
    // 보냄 표시는 시간대마다 따로 둔다(lastSentAm·lastSentPm = 보낸 날짜). 하나로 두면 아침에 보낸 뒤
    // 손으로 저녁을 돌렸을 때 아침 표시가 지워져 아침 알림이 한 번 더 간다.
    const sentField = s === 'am' ? 'lastSentAm' : 'lastSentPm';
    const stamp = `${today}#${s}`;
    if (sub[sentField] === today) { counts.skippedAlreadySent++; return; } // 뒤따르는 실행·재실행: 문서를 더 읽지 않는다

    // 모드는 프로필의 activeMode가 아니라 구독 문서의 값 (그 기기에서 열리는 본문과 같은 Day가 되도록)
    const profile = await read(`users/${sub.uid}`);
    let group = null, member = null;
    if (sub.mode === 'group' && sub.groupId) {
      group = await read(`groups/${sub.groupId}`);
      if (group) member = await read(`groups/${sub.groupId}/members/${sub.uid}`);
    }
    const msg = ReminderLogic.buildReminder({
      slot: s, todayISO: today, sub, profile, group, member,
      schedules: data.schedules, memorizeData: data.memorizeData,
    });
    if (!msg) { counts.skippedNothingDue++; return; }

    counts.targets++;
    if (dryRun) return;
    // 보내기 직전에 다시 본다: 자정이 코앞이거나, 읽는 사이 날짜가 넘어갔으면(어제 문구가 오늘 도착) 보내지 않는다
    const sendAt = clock();
    const ttl = ttlSeconds(sendAt);
    if (ttl < 60 || ReminderLogic.kstToday(sendAt) !== today) { counts.skippedTooLate++; return; }

    const ref = db.doc(`pushSubs/${d.id}`);
    const payload = JSON.stringify({
      title: msg.title,
      body: msg.body,
      url: msg.target === 'memorize' ? './?from=push&go=memorize' : './?from=push',
      tag: 'reminder',
      id: stamp, // 같은 시간대에 한 번 더 가면(보냄 표시를 못 쓴 경우 등) 기기가 조용히 바꿔 끼운다
    });
    try {
      await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
        payload, { TTL: ttl, urgency: 'normal' });
    } catch (err) {
      const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 0;
      if (status === 404 || status === 410) {
        // 푸시 서비스가 "없는 구독"이라고 답함 → 구독 문서 정리
        try { await ref.delete(); counts.cleaned++; return; } catch (_) { /* 정리 실패 → 아래에서 실패로 센다 */ }
      }
      counts.failed++;
      failedByStatus[status] = (failedByStatus[status] || 0) + 1;
      return;
    }
    counts.sent++;
    // update는 문서가 그사이 지워졌으면(알림 끔) 실패한다 — 지워진 문서를 되살리지 않는다
    try { await ref.update({ [sentField]: today }); } catch (err) {
      const code = err && err.code;
      if (code !== 5 && code !== 'not-found') counts.markFailed++; // 5 = 문서 없음: 그사이 알림을 끈 것이라 정상
    }
  };

  // 몇 건씩 동시에 처리한다. Firestore 읽기 오류가 나면 새 구독을 더 잡지 않고, 진행 중인 것이 끝난 뒤 오류를 던진다.
  const queue = docs.slice();
  let fatal = null;
  const worker = async () => {
    while (!fatal && queue.length) {
      try { await handle(queue.shift()); } catch (err) { fatal = fatal || err; }
    }
  };
  await Promise.all(Array.from({ length: SEND_CONCURRENCY }, worker));
  if (fatal) throw fatal;

  log(`구독 ${counts.subs} · 대상 ${counts.targets} · 보냄 ${counts.sent}`
    + ` · 건너뜀(지금 시각 아님·꺼 둠) ${counts.skippedNotNow}`
    + ` · 건너뜀(남은 일 없음) ${counts.skippedNothingDue}`
    + ` · 건너뜀(이미 보냄) ${counts.skippedAlreadySent}`
    + ` · 건너뜀(잘못된 구독) ${counts.skippedInvalid}`
    + ` · 정리 ${counts.cleaned} · 실패 ${counts.failed}`);
  if (counts.failed) {
    // 상태 코드와 건수만 (0 = 응답을 받지 못함: 시간 초과·연결 오류·암호화 오류)
    log('실패 상태 코드: ' + Object.keys(failedByStatus).map(s => `${s}×${failedByStatus[s]}`).join(', '));
  }
  if (counts.skippedTooLate) log(`자정이 가까워 보내지 않은 구독 ${counts.skippedTooLate}건`);
  if (counts.markFailed) warnings.push(`보냈지만 보냄 표시를 못 쓴 구독 ${counts.markFailed}건 (예비 실행에서 한 번 더 갈 수 있음)`);
  // 대상은 있었는데 한 건도 못 보냄: 전부 "없는 구독"(정리됨)이었던 경우. 한두 건이면 앱을 지운 기기일 수 있고,
  // 여러 건이 한꺼번에 그러면 서명 키가 바뀌었는지 확인해야 한다.
  if (!dryRun && counts.targets > 0 && counts.sent === 0 && counts.failed === 0 && counts.cleaned > 0) {
    warnings.push(`보낼 대상 ${counts.targets}건이 모두 없는 구독이라 한 건도 보내지 못했습니다 (구독 문서 ${counts.cleaned}건 정리)`);
  }
  for (const w of warnings) log('주의: ' + w);
  if (counts.skippedOverLimit) log(`구독이 상한(${limit})을 넘어 일부는 처리하지 않았습니다. 상한을 올려야 합니다.`);

  return { ok: !(counts.failed > 0 && counts.sent === 0), counts, warnings };
}

// ── 실행 환경 연결 (CLI) ──

function parseArgs(argv, env) {
  let slot = (env.SLOT || '').trim().toLowerCase();
  let dryRun = /^(1|true|yes)$/i.test((env.DRY_RUN || '').trim());
  for (const a of argv) {
    if (a === '--dry-run') dryRun = true;
    else if (a === 'am' || a === 'pm' || a === 'auto') slot = a;
    else if (a.startsWith('--slot=')) slot = a.slice(7).toLowerCase();
    else throw new SafeError('사용법: node scripts/send-reminders.js [auto|am|pm] [--dry-run]');
  }
  if (!slot) slot = 'auto';
  if (slot !== 'am' && slot !== 'pm' && slot !== 'auto') throw new SafeError('시간대는 auto, am, pm 중 하나여야 합니다');
  return { slot, dryRun };
}

// Firestore 연결. 에뮬레이터(FIRESTORE_EMULATOR_HOST)면 키 없이 프로젝트 ID만으로 연결한다(테스트용).
function initFirestore(env) {
  const { initializeApp, cert, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  let app;
  if (env.FIRESTORE_EMULATOR_HOST) {
    app = initializeApp({ projectId: env.GCLOUD_PROJECT || env.FIREBASE_PROJECT_ID || 'demo-memorize' }, 'send-reminders');
  } else {
    let key;
    try { key = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT || ''); } catch (_) { key = null; } // 원문 조각이 오류에 섞이지 않게
    if (!key || typeof key.project_id !== 'string' || !key.client_email || !key.private_key) {
      throw new SafeError('FIREBASE_SERVICE_ACCOUNT 비밀값이 없거나 서비스 계정 키(JSON) 형식이 아닙니다');
    }
    try {
      app = initializeApp({ credential: cert(key), projectId: key.project_id }, 'send-reminders');
    } catch (_) {
      throw new SafeError('서비스 계정 키로 Firebase를 초기화하지 못했습니다');
    }
  }
  return { db: getFirestore(app), close: () => deleteApp(app) };
}

// web-push 라이브러리로 실제 전송. vapid = { subject, publicKey, privateKey }
function makeSendPush(webpush, vapid) {
  return (subscription, payload, options) => webpush.sendNotification(subscription, payload, {
    TTL: options.TTL,
    urgency: options.urgency,
    timeout: SEND_TIMEOUT_MS,
    vapidDetails: vapid,
  });
}

// 오류에서 출력해도 안전한 것만 뽑는다: 짧은 코드(숫자·영문 대문자 이름)
function safeErrorCode(err) {
  const c = err && (err.code !== undefined ? err.code : err.status);
  return (typeof c === 'number' || (typeof c === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(c))) ? String(c) : '알 수 없음';
}

async function main(argv, env, log) {
  let close = null;
  try {
    const { slot, dryRun } = parseArgs(argv, env);
    const data = loadData();

    let sendPush = async () => { throw new SafeError('연습 실행에서는 보내지 않습니다'); };
    if (!dryRun) {
      const publicKey = readVapidPublicKey(env);
      const privateKey = (env.VAPID_PRIVATE_KEY || '').trim();
      if (!publicKey) throw new SafeError('푸시 공개 키가 없습니다 (VAPID_PUBLIC_KEY 또는 push-config.js)');
      if (!privateKey) throw new SafeError('VAPID_PRIVATE_KEY 비밀값이 없습니다');
      const webpush = await import('web-push'); // ESM 전용 패키지
      const vapid = { subject: (env.VAPID_SUBJECT || DEFAULT_SUBJECT).trim(), publicKey, privateKey };
      try {
        webpush.getVapidHeaders('https://fcm.googleapis.com', vapid.subject, publicKey, privateKey, 'aes128gcm');
      } catch (_) {
        throw new SafeError('푸시 서명 키(공개 키·개인 키) 또는 VAPID_SUBJECT 형식이 올바르지 않습니다');
      }
      sendPush = makeSendPush(webpush, vapid);
    }

    const fsdb = initFirestore(env);
    close = fsdb.close;
    let result;
    try {
      result = await runReminders({
        db: fsdb.db, sendPush, now: new Date(), slot, dryRun, log, data,
        enforceWindow: env.GITHUB_EVENT_NAME === 'schedule',
      });
    } catch (err) {
      if (err instanceof SafeError) throw err;
      throw new SafeError(`Firestore를 읽지 못했습니다 (오류 코드: ${safeErrorCode(err)})`);
    }
    // GitHub 실행 기록 맨 위에 노란 표시로 보이게 한다 (건수만 담긴 문장)
    if (env.GITHUB_ACTIONS) for (const w of result.warnings || []) log('::warning::' + w);
    if (!result.ok) throw new SafeError('보낼 대상이 있었지만 모두 실패했습니다');
    return 0;
  } catch (err) {
    log('실패: ' + (err instanceof SafeError ? err.message : '예상하지 못한 오류 (원문은 출력하지 않습니다)'));
    return 1;
  } finally {
    if (close) await close().catch(() => {});
  }
}

module.exports = {
  runReminders, loadData, loadWindowScript, readVapidPublicKey, isPushEndpoint, isValidSub,
  inSlotWindow, ttlSeconds, parseArgs, makeSendPush, main, SafeError, MAX_SUBS,
};

if (require.main === module) {
  main(process.argv.slice(2), process.env, line => console.log(line)).then(code => { process.exitCode = code; });
}
