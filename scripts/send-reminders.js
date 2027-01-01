#!/usr/bin/env node
// 아침·저녁 알림 보내기 — GitHub 예약 실행(.github/workflows/push-reminders.yml)에서 돈다.
//   node scripts/send-reminders.js [auto|am|pm] [--dry-run]
//   auto(기본): 기기마다 정한 시각에 맞는 기기에만 보낸다 — 예약 실행이 쓴다. 다음 정각이 가까우면 정각까지 기다렸다가 보낸다.
//   am|pm   : 지금이 그 시간대라고 보고, 그 시간대를 켜 둔 모든 기기에 보낸다 — 손으로 돌려 확인할 때.
// 환경 변수: FIREBASE_SERVICE_ACCOUNT(서비스 계정 키 JSON), VAPID_PRIVATE_KEY,
//           VAPID_PUBLIC_KEY(없으면 push-config.js에서 읽음), VAPID_SUBJECT(선택), SLOT·DRY_RUN(인자 대신 쓸 수 있음),
//           WAIT_MAX_MIN(정각 몇 분 전부터 기다릴지, 기본 30)
// 공개 저장소라 실행 기록도 공개된다: 건수만 출력하고 uid·이름·기기 주소·오류 원문은 절대 출력하지 않는다.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const ReminderLogic = require(path.join(ROOT, 'lib/reminder-logic.js'));

const MAX_SUBS = 2000;                 // 한 번에 처리하는 구독 상한
const MAX_TTL_SECONDS = 4 * 60 * 60;   // 푸시 유효 시간: 4시간 (그 안에 기기가 켜지지 않으면 버린다)
const SEND_TIMEOUT_MS = 15000;
const DEFAULT_SUBJECT = 'https://yongmiraen.github.io/bible-reading180/';
const SEND_CONCURRENCY = 16;           // 동시에 처리하는 구독 수 (푸시 서비스가 느릴 때 실행이 끝없이 길어지지 않게)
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
// hour(그 기기가 정한 시각)를 주면 "정한 시각 + 4시간"도 넘기지 않는다: 늦게 챙겨 보낸 알림이 한참 뒤에 도착하지 않게.
function ttlSeconds(now, hour) {
  const toMidnight = ReminderLogic.secondsToKstMidnight(now);
  let ttl = Math.min(MAX_TTL_SECONDS, toMidnight - 60);
  if (Number.isInteger(hour)) ttl = Math.min(ttl, hour * 3600 + MAX_TTL_SECONDS - (86400 - toMidnight));
  return ttl;
}

// ── 핵심 ── (네트워크·환경 변수와 무관: 의존성은 모두 주입받는다)
//   db       : Firestore (firebase-admin) — collection().limit().get(), doc(path).get()/update()/delete()/create(), runTransaction()만 쓴다
//   sendPush : (subscription, payload문자열, {TTL, urgency, topic}) → Promise. 실패하면 err.statusCode가 있는 오류
//   now      : Date / slot: 'auto'|'am'|'pm' / dryRun: 보내지도 쓰지도 않고 건수만 / log: 한 줄 출력 함수
//   data     : loadData() 결과 / enforceWindow: 예약 실행이면 true (시간대 창 밖이면 아무것도 안 함)
//   prepareOnly: 읽고 대상을 정하는 데까지만 하고 { deliver }를 돌려준다 — 정각에 맞춰 보낼 때 쓴다(runOnTheHour)
// 반환: { ok, counts, warnings, subs } — ok가 false면 실패로 끝내야 한다(보낼 대상이 있었는데 전부 실패).
// Firestore 읽기 오류는 그대로 던진다(호출한 쪽이 원문을 출력하지 않고 실패 처리).
async function runReminders({ db, sendPush, now, slot, dryRun, log, data, enforceWindow, maxSubs, clock: clockOpt, prepareOnly }) {
  if (slot !== 'am' && slot !== 'pm' && slot !== 'auto') throw new SafeError('시간대는 auto, am, pm 중 하나여야 합니다');
  const auto = slot === 'auto';
  log = log || (() => {});
  data = data || loadData();
  const limit = maxSubs || MAX_SUBS;
  const today = ReminderLogic.kstToday(now);
  const counts = {
    subs: 0, targets: 0, sent: 0,
    skippedNotNow: 0, skippedNothingDue: 0, skippedAlreadySent: 0, skippedInvalid: 0, skippedOverLimit: 0,
    skippedTooLate: 0, skippedGone: 0, skippedBusy: 0, cleaned: 0, failed: 0, markFailed: 0,
    maxLateMin: 0, // 보낸 알림 가운데 정한 시각보다 가장 늦은 것(분) — auto에서만 잰다
  };
  const warnings = [];
  // clock: 지금의 실제 시각. now는 "이 실행이 기준으로 삼는 때"(정각에 맞춰 보낼 때는 다가올 정각)라서 따로 둔다.
  // 따로 받지 않으면 now에서 흐른 시간만큼 앞으로 민 시각을 쓴다(읽고 보내는 데 걸린 시간을 놓치지 않게).
  const startedAt = Date.now();
  const clock = clockOpt || (() => new Date(now.getTime() + (Date.now() - startedAt)));
  const owner = crypto.randomUUID(); // 이 실행이 맡아 둔 기기를 알아보는 표시
  const timing = { first: null, last: null }; // 실제로 푸시 요청을 보낸 첫·마지막 시각
  const failedByStatus = {};
  const subsInfo = []; // 유효한 구독의 알림 시각·보냄 표시만 (다음 정각에 보낼 기기가 있는지 판단용)

  log(`[알림] ${today} ${auto ? '기기마다 정한 시각' : (slot === 'am' ? '아침' : '저녁') + `(${slot})`}${dryRun ? ' · 연습 실행(보내지 않음)' : ''}`);
  if (!auto && enforceWindow && !inSlotWindow(slot, now)) {
    log('예약 실행이 너무 늦게 시작되어 이번 시간대는 건너뜁니다.');
    return { ok: true, stale: true, counts, warnings, subs: subsInfo };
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

  // 1단계: 읽고 판단한다 — 이 기기에 지금 보낼 것이 있으면 보낼 내용을 돌려준다
  const prepare = async d => {
    const sub = d.data() || {};
    if (!isValidSub(sub)) { counts.skippedInvalid++; return null; }
    subsInfo.push({ amHour: sub.amHour, pmHour: sub.pmHour, lastSentAm: sub.lastSentAm, lastSentPm: sub.lastSentPm });
    // 이 기기에 지금 보낼 시간대. auto: 기기가 정한 시각 기준 / am·pm 지정: 그 시간대를 꺼 둔 기기만 뺀다
    const s = auto ? ReminderLogic.dueSlot(sub, now) : (ReminderLogic.slotHour(sub, slot) === null ? null : slot);
    if (!s) { counts.skippedNotNow++; return null; }
    // 보냄 표시는 시간대마다 따로 둔다(lastSentAm·lastSentPm = 보낸 날짜). 하나로 두면 아침에 보낸 뒤
    // 손으로 저녁을 돌렸을 때 아침 표시가 지워져 아침 알림이 한 번 더 간다.
    const sentField = ReminderLogic.SENT_FIELD[s];
    if (sub[sentField] === today) { counts.skippedAlreadySent++; return null; } // 뒤따르는 실행·재실행: 문서를 더 읽지 않는다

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
    if (!msg) { counts.skippedNothingDue++; return null; }
    counts.targets++;
    const hour = auto ? ReminderLogic.slotHour(sub, s) : null;
    return { id: d.id, sub, slot: s, sentField, msg, hour, late: hour === null ? 0 : minutesOfKstDay(now) - hour * 60 };
  };

  // 2단계: 보낸다
  const send = async item => {
    const { sub, sentField, msg, hour } = item;
    // 보내기 직전에 다시 본다: 자정이 코앞이거나, 읽는 사이 날짜가 넘어갔으면(어제 문구가 오늘 도착) 보내지 않는다
    const tooLate = at => ttlSeconds(at, hour) < 60 || ReminderLogic.kstToday(at) !== today;
    if (tooLate(clock())) { counts.skippedTooLate++; return; }

    const ref = db.doc(`pushSubs/${item.id}`);
    // 먼저 이 기기를 잠깐(2분) 맡아 둔다. 여러 실행이 동시에 돌아도 한 기기에는 한 번만 간다.
    // 맡는 순간 문서를 다시 읽어, 그사이 알림을 껐거나 시각을 바꿨으면 보내지 않는다.
    const claimField = CLAIM_FIELD[item.slot];
    const mine = cur => cur.uid === sub.uid && cur.endpoint === sub.endpoint;
    // 맡아 둔 것을 푼다 — 그사이 다른 실행이 이어받았으면(owner가 다름) 건드리지 않는다
    const release = () => settle(db, ref, (cur, tx) => {
      if (cur[claimField] && cur[claimField].owner === owner) tx.update(ref, { [claimField]: null });
    }).catch(() => { /* 2분 뒤 저절로 풀린다 */ });
    let claim;
    try {
      claim = await claimSend(db, ref, { sentField, claimField, today, item, recheck: auto, at: now, owner });
    } catch (_) {
      counts.failed++;
      failedByStatus['표시'] = (failedByStatus['표시'] || 0) + 1; // 맡아 두지 못함 → 보내지 않는다(다음 실행이 다시 시도)
      return;
    }
    if (claim === 'already') { counts.skippedAlreadySent++; return; } // 다른 실행이 이미 보냄
    if (claim === 'busy') { counts.skippedBusy++; return; }           // 다른 실행이 지금 보내는 중
    if (claim === 'gone') { counts.skippedGone++; return; }           // 그사이 알림을 끔·시각을 바꿈·다른 계정이 됨

    // 맡는 데 시간이 걸렸을 수 있다 → 실제 시각으로 날짜와 유효 시간을 다시 잡는다
    const sendAt = clock();
    if (tooLate(sendAt)) { counts.skippedTooLate++; await release(); return; }
    const ttl = ttlSeconds(sendAt, hour);
    const payload = JSON.stringify({
      title: msg.title,
      body: msg.body,
      url: msg.target === 'memorize' ? './?from=push&go=memorize' : './?from=push',
      tag: 'reminder',
      id: `${today}#${item.slot}`, // 같은 시간대에 한 번 더 가더라도 기기가 조용히 바꿔 끼운다
    });
    if (!timing.first) timing.first = sendAt;
    try {
      // urgency high: 휴대폰이 절전 상태여도 미루지 않고 전달하라는 뜻(보통이면 몇 분~몇십 분 미뤄질 수 있다).
      // topic: 기기가 꺼져 있어 아직 전달되지 않은 같은 시간대의 옛 알림이 있으면 새것으로 바꾼다.
      await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
        payload, { TTL: ttl, urgency: 'high', topic: `reminder-${item.slot}` });
    } catch (err) {
      const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 0;
      if (status === 404 || status === 410) {
        // 푸시 서비스가 "없는 구독"이라고 답함 → 구독 문서 정리. (문서 ID가 곧 주소의 해시라, 이 문서는 언제나 그 죽은 주소의 것이다)
        try { await ref.delete(); counts.cleaned++; return; } catch (_) { /* 정리 실패 → 아래에서 실패로 센다 */ }
      }
      counts.failed++;
      failedByStatus[status] = (failedByStatus[status] || 0) + 1;
      await release(); // 못 보냈으니 다음 실행이 다시 시도하게
      return;
    }
    timing.last = clock();
    counts.sent++;
    if (hour !== null) counts.maxLateMin = Math.max(counts.maxLateMin, minutesOfKstDay(sendAt) - hour * 60);
    // 보냈다는 표시. 그사이 문서가 지워졌거나(알림 끔) 다른 계정의 것이 됐으면 쓰지 않는다.
    // 못 쓰면 다음 실행이 한 번 더 보낼 수 있다 — 기기는 같은 id라 조용히 바꿔 끼운다.
    try {
      await settle(db, ref, (cur, tx) => {
        if (!mine(cur)) return;
        const patch = { [sentField]: today };
        if (cur[claimField] && cur[claimField].owner === owner) patch[claimField] = null;
        tx.update(ref, patch);
      });
    } catch (_) { counts.markFailed++; }
  };

  // 몇 건씩 동시에 처리한다
  const pool = async (items, fn, stopOnError) => {
    const queue = items.slice();
    let fatal = null;
    const worker = async () => {
      while (!(stopOnError && fatal) && queue.length) {
        try { await fn(queue.shift()); } catch (err) { fatal = fatal || err; }
      }
    };
    await Promise.all(Array.from({ length: SEND_CONCURRENCY }, worker));
    return fatal;
  };

  // Firestore 읽기 오류가 나면 새 구독을 더 잡지 않는다. 그때까지 준비된 것은 보내고 나서 오류를 던진다.
  const items = [];
  const fatal = await pool(docs, async d => { const it = await prepare(d); if (it) items.push(it); }, true);

  const deliver = async () => {
    // 지금 시각이 된 기기부터 보낸다(밀린 기기가 많아도 정각 몫이 그 뒤로 밀리지 않게)
    items.sort((a, b) => a.late - b.late);
    const sendErr = dryRun ? null : await pool(items, send, false);
    if (fatal) throw fatal;
    if (sendErr) throw sendErr; // 보내는 중 예상하지 못한 오류 — 성공으로 끝내지 않는다

    log(`구독 ${counts.subs} · 대상 ${counts.targets} · 보냄 ${counts.sent}`
      + ` · 건너뜀(지금 시각 아님·꺼 둠) ${counts.skippedNotNow}`
      + ` · 건너뜀(남은 일 없음) ${counts.skippedNothingDue}`
      + ` · 건너뜀(이미 보냄) ${counts.skippedAlreadySent}`
      + ` · 건너뜀(잘못된 구독) ${counts.skippedInvalid}`
      + ` · 정리 ${counts.cleaned} · 실패 ${counts.failed}`);
    if (counts.failed) {
      // 상태 코드와 건수만 (0 = 응답을 받지 못함: 시간 초과·연결 오류·암호화 오류, 표시 = 보냄 표시를 못 씀)
      log('실패 상태 코드: ' + Object.keys(failedByStatus).map(s => `${s}×${failedByStatus[s]}`).join(', '));
    }
    if (counts.skippedTooLate) log(`자정이 가까워 보내지 않은 구독 ${counts.skippedTooLate}건`);
    if (counts.skippedGone) log(`그사이 알림을 끄거나 시각을 바꿔서 보내지 않은 구독 ${counts.skippedGone}건`);
    if (counts.skippedBusy) log(`다른 실행이 보내는 중이라 건너뛴 구독 ${counts.skippedBusy}건`);
    if (auto && counts.sent && counts.maxLateMin > 0) log(`가장 늦게 간 알림: 정한 시각보다 ${counts.maxLateMin}분 늦음`);
    if (counts.markFailed) warnings.push(`보냈지만 보냄 표시를 못 쓴 구독 ${counts.markFailed}건 (다음 실행에서 한 번 더 갈 수 있음)`);
    // 대상은 있었는데 한 건도 못 보냄: 전부 "없는 구독"(정리됨)이었던 경우. 한두 건이면 앱을 지운 기기일 수 있고,
    // 여러 건이 한꺼번에 그러면 서명 키가 바뀌었는지 확인해야 한다.
    if (!dryRun && counts.targets > 0 && counts.sent === 0 && counts.failed === 0 && counts.cleaned > 0) {
      warnings.push(`보낼 대상 ${counts.targets}건이 모두 없는 구독이라 한 건도 보내지 못했습니다 (구독 문서 ${counts.cleaned}건 정리)`);
    }
    for (const w of warnings) log('주의: ' + w);
    if (counts.skippedOverLimit) log(`구독이 상한(${limit})을 넘어 일부는 처리하지 않았습니다. 상한을 올려야 합니다.`);

    return { ok: !(counts.failed > 0 && counts.sent === 0), counts, warnings, subs: subsInfo, timing };
  };

  return prepareOnly ? { counts, subs: subsInfo, deliver } : deliver();
}

// 이 기기에 보내는 일을 잠깐 맡는다 — 확인하고 쓰기를 한 묶음(트랜잭션)으로 한다.
//   'ok'     : 이번 실행이 맡음 (sendingAm/sendingPm = { date, until, owner } 를 남긴다. until이 지나면 저절로 풀린다)
//   'already': 오늘 그 시간대는 이미 보냄 / 'busy': 다른 실행이 맡아 보내는 중
//   'gone'   : 문서가 없거나(알림 끔), 다른 계정·다른 주소가 됐거나, 그사이 알림 시각을 바꿔 지금 보낼 때가 아님
// 보냄 표시(lastSentAm·lastSentPm)는 실제로 보낸 뒤에만 쓴다: 맡은 뒤 실행이 죽어도 그날 알림이 빠지지 않는다.
const CLAIM_FIELD = { am: 'sendingAm', pm: 'sendingPm' };
const CLAIM_MS = 120000;
function claimSend(db, ref, { sentField, claimField, today, item, recheck, at, owner }) {
  return db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) return 'gone';
    const cur = s.data() || {};
    if (cur.uid !== item.sub.uid || cur.endpoint !== item.sub.endpoint) return 'gone';
    if (recheck && ReminderLogic.dueSlot(cur, at) !== item.slot) return 'gone'; // 그사이 알림 시각을 바꿈
    if (cur[sentField] === today) return 'already';
    const c = cur[claimField];
    if (c && c.date === today && Number(c.until) > Date.now()) return 'busy';
    tx.update(ref, { [claimField]: { date: today, until: Date.now() + CLAIM_MS, owner } });
    return 'ok';
  });
}
// 문서가 아직 있으면 지금 내용을 보고 고친다(한 묶음으로). 문서가 없으면 아무것도 하지 않는다.
function settle(db, ref, fn) {
  return db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (s.exists) fn(s.data() || {}, tx);
  });
}
// 한국 시각으로 오늘 0시부터 지난 분
function minutesOfKstDay(date) {
  const k = new Date(date.getTime() + 9 * 3600000);
  return k.getUTCHours() * 60 + k.getUTCMinutes();
}

// ── 정각에 맞춰 보내기 ── (예약 실행이 쓰는 방식)
// GitHub 예약은 제때 돌지 않는다(몇 분~몇 시간 늦고, 빠지기도 한다). 그래서 실행이 "언제 시작됐는지"에 기대지 않고,
// 정각 전에 시작된 실행이 정각까지 기다렸다가 보낸다:
//   1) 지나간 시각 챙기기: 정한 시각이 이미 지났는데 아직 못 받은 기기에 바로 보낸다(3시간 안).
//      (정각이 코앞이어도 먼저 한다 — 다음 정각이면 3시간이 차서 마지막 기회인 기기가 있을 수 있다.)
//   2) 1)을 하는 사이 정각이 지나갔으면 곧바로 한 번 더 돌아 그 정각 몫을 보낸다.
//   3) 다음 정각이 leadMin분 안이고 그 시각을 고른 기기가 있으면, 그 정각을 맡는다는 표식을 남기고 기다린다.
//      표식(pushLeases/날짜T시)은 하나만 만들 수 있어서, 같은 정각을 두 실행이 함께 기다리지 않는다.
//      (표식은 "기다리는 실행을 하나로" 줄이는 장치일 뿐이다. 두 번 보내지 않는 것은 기기별 맡기(claimSend)가 보장한다.)
//   4) 정각 prepSec초 전에 구독·프로필을 읽어 보낼 내용을 만들어 두고, 정각이 되는 순간 보낸다.
//   nowFn: () => Date / sleep: ms => Promise (테스트에서 바꿔 끼운다)
const LEASES = 'pushLeases';
const DEFAULT_LEAD_MIN = 30;   // 정각 몇 분 전부터 기다릴 수 있는가 (예약 간격 20분보다 길어야 빈틈이 없다)
const MAX_LEAD_MIN = 35;       // 그 상한 — 워크플로의 제한 시간(45분) 안에 끝나야 한다
const PREP_SEC = 40;           // 정각 몇 초 전에 읽기 시작하는가
const pad2 = n => String(n).padStart(2, '0');

async function sleepUntil(targetMs, nowFn, sleep) {
  for (;;) {
    const left = targetMs - nowFn().getTime();
    if (left <= 0) return;
    await sleep(Math.min(left, 30000)); // 길게 한 번에 자지 않고 시계를 다시 본다(타이머 오차·시계 보정이 쌓이지 않게)
  }
}

// 이 정각을 맡는다는 표식. 이미 다른 실행이 맡았으면 false.
async function takeLease(db, stamp, now, boundary) {
  try { // 지난 정각의 표식 정리 (실패해도 괜찮다)
    const old = await db.collection(LEASES).limit(50).get();
    await Promise.all(old.docs.filter(d => d.id < stamp).map(d => db.doc(`${LEASES}/${d.id}`).delete().catch(() => {})));
  } catch (_) { /* 정리는 다음에 */ }
  try {
    await db.doc(`${LEASES}/${stamp}`).create({ createdAt: now.toISOString(), boundary: boundary.toISOString() });
    return true;
  } catch (err) {
    const code = err && err.code;
    if (code === 6 || code === 'already-exists') return false;
    throw err;
  }
}

const merge = (first, second) => ({
  ok: first.ok && second.ok, counts: second.counts, first: first.counts,
  warnings: [...(first.warnings || []), ...(second.warnings || [])],
});

async function runOnTheHour({ db, sendPush, nowFn, sleep, leadMin, prepSec, dryRun, log, data, maxSubs }) {
  log = log || (() => {});
  leadMin = Math.min(MAX_LEAD_MIN, leadMin === undefined ? DEFAULT_LEAD_MIN : leadMin);
  prepSec = prepSec === undefined ? PREP_SEC : prepSec;
  const common = { db, sendPush, slot: 'auto', dryRun, log, data, maxSubs, clock: nowFn };
  const t0 = nowFn();
  if (!ReminderLogic.windowOpen(t0, leadMin)) {
    log('[알림] 지금은 알림 시간대가 아니라 할 일이 없습니다.');
    return { ok: true, idle: true, counts: null, warnings: [] };
  }
  const target = ReminderLogic.nextHour(t0); // 시작할 때의 "다음 정각"

  // 1) 지나간 시각 챙기기
  const first = await runReminders({ ...common, now: t0 });

  // 2) 챙기는 사이 정각이 지나갔으면 그 정각 몫을 바로 보낸다
  if (nowFn().getTime() >= target.getTime()) {
    const late = await runReminders({ ...common, now: nowFn() });
    return merge(first, late);
  }

  // 3) 다음 정각
  const b = ReminderLogic.nextBoundary(first.subs, nowFn(), leadMin);
  if (!b) return first;
  const label = `${pad2(b.hour)}:00`;
  const waitMin = Math.max(1, Math.round((b.at.getTime() - nowFn().getTime()) / 60000));
  if (dryRun) {
    log(`다음 정각 ${label}까지 약 ${waitMin}분 — 실제 실행이면 기다렸다가 정각에 보냅니다.`);
    return first;
  }
  const stamp = `${ReminderLogic.kstToday(b.at)}T${pad2(b.hour)}`;
  if (!(await takeLease(db, stamp, nowFn(), b.at))) {
    log(`다음 정각 ${label}은 다른 실행이 맡고 있어 여기서 마칩니다.`);
    return first;
  }
  log(`다음 정각 ${label}에 맞춰 보내려고 약 ${waitMin}분 기다립니다.`);

  // 4) 정각 직전에 준비하고, 정각이 되는 순간 보낸다
  let second;
  try {
    await sleepUntil(b.at.getTime() - prepSec * 1000, nowFn, sleep);
    const prepared = await runReminders({ ...common, now: b.at, prepareOnly: true });
    await sleepUntil(b.at.getTime(), nowFn, sleep);
    second = await prepared.deliver();
  } catch (err) {
    // 정각 전에 실패했으면 표식을 지워, 뒤에 오는 실행이 이 정각을 다시 맡을 수 있게 한다
    if (nowFn().getTime() < b.at.getTime()) await db.doc(`${LEASES}/${stamp}`).delete().catch(() => {});
    throw err;
  }
  const sec = d => ((d.getTime() - b.at.getTime()) / 1000).toFixed(1);
  const { first: f, last: l } = second.timing || {};
  log(f ? `정각 ${label} 기준: 첫 알림 ${sec(f)}초 뒤, 마지막 알림 ${sec(l || f)}초 뒤에 보냄`
        : `정각 ${label}: 보낼 알림이 없었습니다.`);
  return { ...merge(first, second), boundaryAt: b.at, firstSendLagMs: f ? f.getTime() - b.at.getTime() : null };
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

// 정각 몇 분 전부터 기다릴 수 있는가 (환경 변수 WAIT_MAX_MIN, 0~35. 없거나 잘못된 값이면 기본값)
function leadMinutes(env) {
  const raw = (env.WAIT_MAX_MIN || '').trim();
  if (!/^\d{1,2}$/.test(raw)) return DEFAULT_LEAD_MIN;
  return Math.min(MAX_LEAD_MIN, Number(raw));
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
    ...(options.topic ? { topic: options.topic } : {}),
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
      if (slot === 'auto') {
        // 정각에 맞춰 보낸다. WAIT_MAX_MIN: 정각 몇 분 전부터 기다릴지(0이면 기다리지 않고 지나간 시각만 챙긴다)
        result = await runOnTheHour({
          db: fsdb.db, sendPush, dryRun, log, data, leadMin: leadMinutes(env),
          nowFn: () => new Date(), sleep: ms => new Promise(r => setTimeout(r, ms)),
        });
      } else {
        result = await runReminders({
          db: fsdb.db, sendPush, now: new Date(), slot, dryRun, log, data,
          enforceWindow: env.GITHUB_EVENT_NAME === 'schedule',
        });
      }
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
  runReminders, runOnTheHour, takeLease, sleepUntil, leadMinutes, loadData, loadWindowScript, readVapidPublicKey,
  isPushEndpoint, isValidSub, inSlotWindow, ttlSeconds, parseArgs, makeSendPush, main, SafeError, MAX_SUBS,
  DEFAULT_LEAD_MIN, MAX_LEAD_MIN, PREP_SEC,
};

if (require.main === module) {
  main(process.argv.slice(2), process.env, line => console.log(line)).then(code => { process.exitCode = code; });
}
