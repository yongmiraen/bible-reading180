// 성경 통독 앱 (180일) — Firebase 그룹 동기화 포함
// 데이터: window.BIBLE, window.SCHEDULE, window.BOOK_NAMES, window.Groups

// Firebase Analytics 이벤트 기록 (Groups 초기화 후 사용 가능)
function logEvent(name, params) {
  try {
    if (window.firebase && firebase.app().options) {
      firebase.analytics().logEvent(name, params || {});
    }
  } catch(e) {}
}

let TOTAL_DAYS = 180;
let SCHEDULE = window.SCHEDULE;
const STORAGE_KEY = 'bible180_state_v2';
const SITE_URL = location.origin + location.pathname;
function inviteLink(code) { return `${SITE_URL}?join=${code}`; }
const FEEDBACK_ENDPOINT = 'https://formspree.io/f/mdajorvp';

// === 장별 마지막 절 ===
// bible/meta.js(생성물)가 책 순서와 장별 마지막 절을 준다. 본문 전체를 받아 세지 않는다.
const BIBLE_META = window.BIBLE_META || { books: [], chapters: {} };
const CHAPTER_LENGTHS = {};
for (const b of BIBLE_META.books) {
  (BIBLE_META.chapters[b] || []).forEach((n, i) => { CHAPTER_LENGTHS[b + ':' + (i + 1)] = n; });
}

// 번역본 라벨
const VERSION_LABEL = { GAE: '개역개정', SAENEW: '새번역', NIV: 'NIV', ESV: 'ESV' };
const VERSION_TAG   = { GAE: '개역',     SAENEW: '새번역',  NIV: 'NIV', ESV: 'ESV' };
const VERSION_ORDER = ['GAE', 'SAENEW', 'NIV', 'ESV'];
function bibleDict(v) { return (window.BIBLES && window.BIBLES[v]) || {}; }

// === 성경암송 72구절: 등록된 구절 id (정규화·집계 기준) ===
const MEMO_IDS = new Set((window.MemorizeLogic && window.MEMORIZE72)
  ? window.MemorizeLogic.listVerses(window.MEMORIZE72).map(v => v.id) : []);

// === 본문 지연 로드 (책 단위) ===
// 성경 전체(번역본마다 4~6MB)를 받지 않고, 지금 보는 날에 필요한 책만 받는다: bible/<번역>/<NN>.js
// 책 파일은 window.BIBLES[번역]에 절을 합치고 window.BIBLE_LOADED['번역/책']을 표시한다.
const _bookLoads = {};   // 받는 중인 것: { 'GAE/창': Promise }
const _bookFailed = {};  // 받다가 실패한 것 — 자동으로 다시 받지 않는다(다시 그리기 → 재시도 → 실패의 반복 방지)
function isBookLoaded(v, book) { return !!(window.BIBLE_LOADED && window.BIBLE_LOADED[v + '/' + book]); }
function bookFile(v, book) {
  const i = BIBLE_META.books.indexOf(book);
  return i < 0 ? null : `bible/${v}/${String(i + 1).padStart(2, '0')}.js`;
}
// urgent: 지금 화면에 필요한 책(우선순위 높임). 미리 받기는 기본(낮음) 우선순위로 둔다.
function loadBook(v, book, urgent) {
  const id = v + '/' + book;
  if (isBookLoaded(v, book)) return Promise.resolve();
  if (_bookLoads[id]) return _bookLoads[id];
  const src = bookFile(v, book);
  // 책 목록(bible/meta.js)을 못 받았거나 일정에 모르는 책이 있는 경우. 실패로 표시해 두지 않으면
  // 다시 그리기 → 다시 받기 → 실패가 끝없이 반복된다.
  if (!src) { _bookFailed[id] = true; return Promise.reject(new Error('알 수 없는 책: ' + book)); }
  delete _bookFailed[id];
  _bookLoads[id] = new Promise((resolve, reject) => {
    // index.html의 시작 스크립트가 이미 받기 시작한 파일이면 그 태그를 이어서 쓴다(두 번 받지 않게)
    const boot = window.__bookBoot && window.__bookBoot[src];
    if (boot) delete window.__bookBoot[src];
    // 이어서 쓸 수 있는 것은 "아직 받는 중"인 태그뿐이다. 이미 끝났는데(load) 데이터가 없으면
    // 기다려도 load가 다시 오지 않으므로(끝없는 로딩) 버리고 새로 받는다.
    let s = boot && !boot.hasAttribute('data-failed') && !boot.hasAttribute('data-done') ? boot : null;
    if (boot && !s) boot.remove();
    const fresh = !s;
    if (fresh) { s = document.createElement('script'); s.src = src; s.async = true; if (urgent) s.fetchPriority = 'high'; }
    s.addEventListener('load', () => (isBookLoaded(v, book) ? resolve() : reject(new Error(id + ' 데이터 없음'))));
    s.addEventListener('error', () => { s.remove(); reject(new Error(id + ' 로드 실패')); });
    if (fresh) document.head.appendChild(s);
  }).then(() => { delete _bookLoads[id]; }, e => {
    delete _bookLoads[id];
    _bookFailed[id] = true;
    throw e;
  });
  return _bookLoads[id];
}
// 본문을 그리는 데 필요한 번역본: 개역개정은 항상(절 순서·소제목의 기준), 그리고 지금 보는 번역본
function versionsNeeded(view) { return [...new Set(['GAE', ...view])]; }
function rangeBooks(ranges) { return [...new Set((ranges || []).map(r => r[0]))]; }
// 필요한 (번역본, 책) 중 아직 없는 것을 받기 시작하고, 다 받으면 다시 그린다.
// 반환: { loading: [받는 중인 번역본], failed: [실패한 번역본] }
let _bookToastAt = 0;
function ensureBooks(view, books) {
  const loading = new Set(), failed = new Set(), jobs = [];
  for (const v of versionsNeeded(view)) for (const b of books) {
    if (isBookLoaded(v, b)) continue;
    if (_bookFailed[v + '/' + b]) { failed.add(v); continue; }
    loading.add(v);
    jobs.push(loadBook(v, b, true));
  }
  if (jobs.length) {
    Promise.all(jobs).then(() => renderFromSync(), () => {
      if (Date.now() - _bookToastAt > 3000) { // 여러 책이 한꺼번에 실패해도 안내는 한 번
        _bookToastAt = Date.now();
        toast('본문을 불러오지 못했어요. 인터넷 연결을 확인해주세요.');
      }
      renderFromSync();
    });
  }
  return { loading: [...loading], failed: [...failed] };
}
function areBooksLoaded(view, books) {
  return versionsNeeded(view).every(v => books.every(b => isBookLoaded(v, b)));
}
// 실패한 책 다시 받기 ("다시 시도" 버튼, 인터넷이 돌아왔을 때)
function retryFailedBooks() {
  if (!Object.keys(_bookFailed).length) return;
  for (const id of Object.keys(_bookFailed)) delete _bookFailed[id];
  renderFromSync();
}
document.addEventListener('click', e => {
  if (!e.target.closest('.passage-retry')) return;
  // 책 목록(bible/meta.js) 자체를 못 받았으면 책 파일 이름을 알 수 없다 → 페이지를 새로 받는다
  if (!BIBLE_META.books.length) { location.reload(); return; }
  retryFailedBooks();
});
window.addEventListener('online', retryFailedBooks);
// 날짜(일차)에 필요한 책을 조용히 미리 받는다. 실패해도 알리지 않는다(그 날을 열 때 다시 받는다).
function prefetchDay(n, urgent) {
  const entry = n >= 1 && n <= TOTAL_DAYS ? getDay(n) : null;
  if (!entry || !entry.r) return;
  const view = sortVersions(normalizeBibleView(state.bibleView));
  for (const v of versionsNeeded(view)) for (const b of rangeBooks(entry.r)) {
    if (!isBookLoaded(v, b) && !_bookFailed[v + '/' + b]) loadBook(v, b, urgent).catch(() => { delete _bookFailed[v + '/' + b]; });
  }
}
function sortVersions(arr) {
  return [...arr].sort((a,b) => VERSION_ORDER.indexOf(a) - VERSION_ORDER.indexOf(b));
}

// === 상태 ===
const defaultState = () => ({
  plan: null,           // '180' | '365' | null
  mode: null,           // 'solo' | 'group' | null
  startDate: null,      // solo mode
  groupName: '',        // solo mode (라벨용)
  groupId: null,        // group mode (초대 코드)
  displayName: '',      // group mode 본인 이름
  readDays: {},
  viewDay: null,
  view: 'main',
  bibleView: ['GAE'],   // 선택된 번역 배열 (1~2개). 가능: 'GAE','SAENEW','NIV'
  highlights: {},       // { "창1:3": "yellow", "시23:1": "pink", ... }
  memos: {},            // { "창4:2": "메모 텍스트", ... } — 개인용, 전역
  soloStash: { plan: '180', startDate: null, groupName: '', readDays: {} },
  groupRef: null,        // { groupId, displayName } | null
  memorized: {},         // 성경암송: { "고후5:17": "2026-11-23", ... } — 원본은 users/{uid}.memorized
  memoStartSolo: null,   // 혼자 모드 암송 시작일 'YYYY-MM-DD' (users/{uid}.memoStart)
});

// 이전 버전 호환: 문자열이면 배열로 변환
function normalizeBibleView(v) {
  if (Array.isArray(v)) return v.length ? v.slice(0, 2) : ['GAE'];
  if (v === 'BOTH') return ['GAE', 'SAENEW'];
  if (v === 'GAE' || v === 'SAENEW' || v === 'NIV') return [v];
  return ['GAE'];
}

function applyPlan(plan) {
  if (plan === '365') {
    SCHEDULE = window.SCHEDULE_365;
    TOTAL_DAYS = 365;
  } else {
    SCHEDULE = window.SCHEDULE;
    TOTAL_DAYS = 180;
  }
}

function convertReadDays(readDays, fromPlan, toPlan) {
  const s365 = window.SCHEDULE_365;
  const converted = {};

  if (fromPlan === '180' && toPlan === '365') {
    for (const dayStr in readDays) {
      if (!readDays[dayStr]) continue;
      const day180 = +dayStr;
      const matching = s365.filter(d => d.src === day180);
      matching.forEach(d => { converted[d.d] = true; });
    }
  } else if (fromPlan === '365' && toPlan === '180') {
    const srcGroups = {};
    s365.forEach(d => {
      if (!srcGroups[d.src]) srcGroups[d.src] = [];
      srcGroups[d.src].push(d.d);
    });
    for (const src in srcGroups) {
      const days365 = srcGroups[src];
      const allRead = days365.every(d => readDays[d]);
      if (allRead) converted[+src] = true;
    }
  }

  return converted;
}

let state = loadState();
applyPlan(state.plan);
let volatile = {
  groupData: null,      // {name, startDate, owner, createdAt}
  members: [],          // [{uid, displayName, readDays, ...}]
  syncStatus: 'idle',   // 'idle' | 'syncing' | 'error'
  authReady: false,
  needsLogin: false,    // Google 로그인 게이트 표시 여부
  userId: null,
  // 기도제목
  prayers: [],          // [{id, authorUid, authorName, text, createdAt, updatedAt}]
  prayerUnsub: null,
  comments: {},         // { prayerId: [{id, authorUid, authorName, text, createdAt}] }
  commentUnsubs: {},    // { prayerId: unsub }
  openComments: {},     // { prayerId: true }
  editingPrayer: null,  // 인라인 수정 중인 prayerId
  memorizedConfirmed: false, // 서버가 확인한 암송 원본을 한 번이라도 받았는지 (조 생성·참가 때 사본 포함 여부)
};
let pendingInviteCode = null;
let lastInviteCode = null;
let soloUnsub = null;

// === 조 정보 캐시 (이 기기에만) ===
// 조 모드는 조 시작일을 알아야 오늘이 몇 일차인지 계산할 수 있다. 앱을 열 때마다 서버 응답을
// 기다리지 않도록 마지막으로 받은 조 정보를 저장해 두고, 같은 조면 그 값으로 먼저 그린다.
// 서버에서 새 값이 오면 바로 덮어쓴다.
const GROUP_CACHE_KEY = 'bible180_group_cache_v1';
function cachedGroupData(groupId) {
  try {
    const c = JSON.parse(localStorage.getItem(GROUP_CACHE_KEY));
    if (c && groupId && c.groupId === groupId && c.data && /^\d{4}-\d{2}-\d{2}$/.test(c.data.startDate || '')) return c.data;
  } catch (e) {}
  return null;
}
function cacheGroupData(groupId, g) {
  if (!groupId || !g) return;
  const data = { name: g.name || '', startDate: g.startDate || null, owner: g.owner || null };
  if (g.memoStart) data.memoStart = g.memoStart;
  try {
    const next = JSON.stringify({ groupId, data });
    if (localStorage.getItem(GROUP_CACHE_KEY) !== next) localStorage.setItem(GROUP_CACHE_KEY, next);
  } catch (e) {}
}
function clearGroupCache() { try { localStorage.removeItem(GROUP_CACHE_KEY); } catch (e) {} }
// 화면에 쓰이는 조 정보만 뽑은 비교용 키
function groupDataKey(g) { return g ? JSON.stringify([g.name || '', g.startDate || null, g.owner || null, g.memoStart || null]) : ''; }
if (state.mode === 'group' && state.groupId) volatile.groupData = cachedGroupData(state.groupId);

// 오늘 볼 책을 로그인 확인·동기화보다 먼저 받기 시작한다 (스크립트가 실행되는 즉시)
const _hadBootHint = !!window.__bookBoot;
try { prefetchDay(getViewDay(), true); } catch (e) {}
// 첫 화면을 그리기 직전에: 시작 스크립트가 미리 받던 오늘 책이 곧 도착할 것 같으면 잠깐 기다렸다가
// 본문까지 한 번에 그린다(틀만 그렸다가 통째로 다시 그리면 느린 휴대폰에서 그만큼 늦어진다).
// 미리 받던 것이 없으면(처음 여는 기기) 기다리지 않고 틀부터 보여 준다.
let _earlyRenderKey = null;
function waitBootBooks(ms) {
  try {
    if (!_hadBootHint || (state.view && state.view !== 'main')) return Promise.resolve();
    const entry = getDay(getViewDay());
    const view = sortVersions(normalizeBibleView(state.bibleView));
    const jobs = [];
    for (const v of versionsNeeded(view)) for (const b of rangeBooks(entry && entry.r)) {
      if (_bookLoads[v + '/' + b]) jobs.push(_bookLoads[v + '/' + b].catch(() => {}));
    }
    if (!jobs.length) return Promise.resolve();
    return Promise.race([Promise.all(jobs), new Promise(r => setTimeout(r, ms))]);
  } catch (e) { return Promise.resolve(); }
}

// Google 로그인 여부
function isGoogleLinked() {
  const info = Groups.getUserInfo ? Groups.getUserInfo() : null;
  return !!(info && !info.isAnonymous && info.googleEmail);
}

// === 혼자 모드: 읽음 체크는 그 날 하나만 클라우드에 쓴다 ===
// solo를 통째로 덮어쓰면, 아직 못 받은 다른 기기의 체크가 지워진다(프로필이 도착하기 전·캐시가 옛것일 때).
//   _profileSeen  프로필을 한 번이라도 받았는가 — 받기 전의 체크는 모아 두었다가 받은 뒤(병합 뒤)에 보낸다
//   _cloudHasSolo 클라우드 프로필에 solo가 있는가 — 없으면(구버전 평면 문서·새 문서) 통째 저장으로 만든다
let _profileSeen = false, _cloudHasSolo = false;
const _soloTogglePending = {};
function pushSoloReadDay(day, read) {
  if (!isGoogleLinked() || !volatile.userId) return;
  if (!_profileSeen) { _soloTogglePending[day] = read; return; }
  if (_cloudHasSolo && Groups.setSoloReadDay) {
    Promise.resolve(Groups.setSoloReadDay(volatile.userId, day, read)).then(ok => {
      if (ok === false) pushSoloData({ readDays: state.readDays });
    });
  } else {
    pushSoloData({ readDays: state.readDays });
    _cloudHasSolo = true; // 방금 solo를 만들었다
  }
}
// 프로필을 받아 병합을 마친 뒤에 부른다
function noteProfile(data) {
  _profileSeen = true;
  if (data && data.solo && typeof data.solo === 'object') _cloudHasSolo = true;
  const days = Object.keys(_soloTogglePending);
  if (!days.length) return;
  const pending = days.map(d => [d, _soloTogglePending[d]]);
  for (const d of days) delete _soloTogglePending[d];
  if (state.mode !== 'solo') return;
  // 병합(합집합)이 되살렸을 수 있는 "읽음 취소"까지 다시 적용한다
  for (const [d, read] of pending) { if (read) state.readDays[d] = true; else delete state.readDays[d]; }
  saveState();
  for (const [d, read] of pending) pushSoloReadDay(+d, read);
}

// 구버전(평면) 프로필 문서를 solo 형태로 정규화
function normalizeFlatSolo(data) {
  if (!data) return null;
  if (data.solo) return data.solo;
  if (data.plan || data.startDate || data.readDays) {
    return { plan: data.plan, startDate: data.startDate || null, groupName: data.groupName || '', readDays: data.readDays || {} };
  }
  return null;
}

// 프로필 구독이 없으면 건다 — 조 만들기·참가·초대 건너뛰기·초기화 등 어느 경로에서도 이것만 부른다
function ensureProfileSub() {
  if (!soloUnsub && volatile.userId && isGoogleLinked()) subscribeSolo();
}

// 프로필 Firestore 구독 — 혼자·조 모드 모두 유지 (암송 원본·형광펜·메모는 모드와 무관한 개인 데이터)
function subscribeSolo() {
  if (soloUnsub) { soloUnsub(); soloUnsub = null; }
  if (!volatile.userId || !isGoogleLinked()) return;
  soloUnsub = Groups.watchProfile(volatile.userId, (data, meta) => {
    meta = meta || { fromCache: false, hasPendingWrites: false };
    const memoChanged = applyMemorizedFromCloud(data, meta);
    if (!meta.fromCache && !meta.hasPendingWrites) scheduleReconcile('profile');
    if (!data) { noteProfile(null); if (memoChanged) { saveState(); renderFromSync(); } return; }
    let changed = memoChanged;
    // 조 모드에서는 다른 기기의 조 포인터 변경을 적용하지 않는다(현재 조와 어긋나지 않게)
    if (state.mode !== 'group' && data.groupRef !== undefined && JSON.stringify(data.groupRef) !== JSON.stringify(state.groupRef)) {
      state.groupRef = data.groupRef; changed = true;
    }
    if (data.highlights && JSON.stringify(data.highlights) !== JSON.stringify(state.highlights)) {
      state.highlights = data.highlights; changed = true;
    }
    if (data.memos && JSON.stringify(data.memos) !== JSON.stringify(state.memos)) {
      state.memos = data.memos; changed = true;
    }
    const cs = normalizeFlatSolo(data);
    if (cs) {
      const baseRead = state.mode === 'solo' ? state.readDays : (state.soloStash && state.soloStash.readDays);
      const mergedRead = window.StateLogic.mergeReadDays(baseRead, cs.readDays);
      if (state.mode === 'solo') {
        if (cs.plan && cs.plan !== state.plan) { state.plan = cs.plan; applyPlan(cs.plan); changed = true; }
        if (cs.startDate && cs.startDate !== state.startDate) { state.startDate = cs.startDate; changed = true; }
        if (cs.groupName !== undefined && cs.groupName !== state.groupName) { state.groupName = cs.groupName; changed = true; }
        if (JSON.stringify(mergedRead) !== JSON.stringify(state.readDays)) { state.readDays = mergedRead; changed = true; }
        state.soloStash = { plan: state.plan, startDate: state.startDate, groupName: state.groupName, readDays: { ...mergedRead } };
      } else {
        // 조 모드: 클라우드에 값이 없으면 기존 보관값을 지키고(빈 값으로 덮지 않게), 읽음은 합집합
        const prev = state.soloStash || {};
        state.soloStash = {
          plan: cs.plan || prev.plan || '180',
          startDate: cs.startDate || prev.startDate || null,
          groupName: cs.groupName !== undefined ? cs.groupName : (prev.groupName || ''),
          readDays: mergedRead,
        };
      }
    }
    noteProfile(data);
    if (changed) { saveState(); renderFromSync(); }
    else { saveState(); }
  });
}

// === 성경암송: 외운 기록 ===
// 프로필 스냅샷 → state.memorized. 서버 확인값이면 그대로 교체(다른 기기에서 해제한 것도 반영),
// 캐시값이면 병합만(아직 확인 안 된 빈 값으로 지우지 않게). 반환: 바뀌었는지
function applyMemorizedFromCloud(data, meta) {
  const L = window.MemorizeLogic;
  if (!L) return false;
  const confirmed = meta && !meta.fromCache;
  const cloud = L.normalizeMemorized(data && data.memorized, MEMO_IDS);
  const next = confirmed ? cloud : Object.assign({}, state.memorized, cloud);
  let changed = !L.sameMemorized(next, state.memorized);
  state.memorized = next;
  if (confirmed) {
    volatile.memorizedConfirmed = true;
    const raw = data && data.memoStart;
    const ms = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null; // 형식이 다르면 무시
    if (ms !== state.memoStartSolo) { state.memoStartSolo = ms; changed = true; }
  }
  return changed;
}

// 현재 조의 내 조원 문서 사본을 원본에 맞춘다(서버 트랜잭션). 한 번에 하나, 실패 시 5s·30s·120s 재시도.
const RECONCILE_BACKOFF = [5000, 30000, 120000];
const _reconcile = { running: false, again: false, attempt: 0, timer: null, blocked: false };
function scheduleReconcile(reason) {
  const gid = (state.groupRef && state.groupRef.groupId) || state.groupId;
  if (!gid || !volatile.userId || !isGoogleLinked() || !Groups.reconcileMemorized || _reconcile.blocked === gid) return;
  if (_reconcile.running) { _reconcile.again = true; return; }
  _reconcile.running = true;
  clearTimeout(_reconcile.timer);
  Groups.reconcileMemorized(gid, volatile.userId, MEMO_IDS).then(() => {
    _reconcile.attempt = 0;
  }, e => {
    if (e && e.code === 'permission-denied') { _reconcile.blocked = gid; return; } // 이 조만, 로그인·권한이 바뀔 때까지 중단
    const wait = RECONCILE_BACKOFF[Math.min(_reconcile.attempt, RECONCILE_BACKOFF.length - 1)];
    _reconcile.attempt++;
    _reconcile.timer = setTimeout(() => scheduleReconcile('retry'), wait);
  }).finally(() => {
    _reconcile.running = false;
    if (_reconcile.again) { _reconcile.again = false; scheduleReconcile('again'); }
  });
}
window.addEventListener('online', () => { _reconcile.attempt = 0; scheduleReconcile('online'); });
if (window.Groups && Groups.onAuthChange) Groups.onAuthChange(() => { _reconcile.blocked = null; });

// 새 조원 문서에 넣을 암송 사본: 서버가 확인한 원본을 받은 뒤에만 (아니면 생략 → 맞춰 쓰기가 채움)
function memorizedForNewMember() {
  if (!volatile.memorizedConfirmed || !window.MemorizeLogic) return undefined;
  return window.MemorizeLogic.normalizeMemorized(state.memorized, MEMO_IDS);
}

// 외웠어요 체크/해제: 화면은 바로 바꾸고, 원본 저장이 실패하면 되돌린다.
async function toggleMemorized(id) {
  if (!MEMO_IDS.has(id)) return { ok: false, code: 'unknown-id' };
  const was = state.memorized[id] || null;
  const date = was ? null : todayLocalISO();
  state.memorized = Object.assign({}, state.memorized);
  if (date) state.memorized[id] = date; else delete state.memorized[id];
  saveState();
  renderFromSync();
  // 새로 외우면 이전 복습 일정은 버리고 처음부터 (다른 기기에서 해제했던 구절 포함)
  if (date && typeof memoClearReview === 'function') memoClearReview(id);
  if (!volatile.userId || !isGoogleLinked()) {
    if (!date && typeof memoClearReview === 'function') memoClearReview(id);
    return { ok: true };
  }
  const r = await Groups.setMemorized(volatile.userId, id, date);
  // 해제는 저장이 확정된 뒤에만 복습 일정을 지운다 (실패해 되돌리면 일정도 그대로)
  if (r && r.ok && !date && typeof memoClearReview === 'function') memoClearReview(id);
  if (!r || !r.ok) {
    state.memorized = Object.assign({}, state.memorized);
    if (was) state.memorized[id] = was; else delete state.memorized[id];
    saveState();
    renderFromSync();
    toast('저장하지 못했어요. 인터넷 연결을 확인해주세요');
  }
  return r;
}

// 프로필 저장 (혼자 컨텍스트 + 전역 highlights + 메타). 어느 모드에서든 호출 가능.
function pushSoloData(patch) {
  if (!isGoogleLinked() || !volatile.userId) return;
  patch = patch || {};
  // groupRef는 값이 있을 때만 쓴다. (프로필을 아직 못 불러온 새 기기 등에서 null로 덮어써
  // 클라우드의 조 정보를 지우는 것을 방지. 조 나가기·전체 초기화는 명시적으로 null을 쓴다.)
  const profilePatch = { activeMode: state.mode };
  if (state.groupRef) profilePatch.groupRef = state.groupRef;
  if (patch.highlights !== undefined) profilePatch.highlights = patch.highlights;
  if (patch.memos !== undefined) profilePatch.memos = patch.memos;
  const soloKeys = ['plan', 'startDate', 'groupName', 'readDays'];
  const hasSolo = soloKeys.some(k => patch[k] !== undefined);
  if (hasSolo) {
    const base = state.mode === 'group'
      ? (state.soloStash || { plan: '180', startDate: null, groupName: '', readDays: {} })
      : { plan: state.plan, startDate: state.startDate, groupName: state.groupName, readDays: state.readDays };
    const solo = { ...base };
    for (const k of soloKeys) if (patch[k] !== undefined) solo[k] = patch[k];
    profilePatch.solo = solo;
  }
  Promise.resolve(Groups.saveProfile(volatile.userId, profilePatch)).then(ok => {
    if (ok === false) toast('클라우드 저장에 실패했어요. 잠시 후 다시 시도해주세요.');
  });
}

// 형광펜·메모: 바뀐 절만 저장 (전체 맵을 매번 보내지 않음). 실패하면 전체 저장으로 대체.
function pushMapKeys(field, refs) {
  if (!isGoogleLinked() || !volatile.userId) return;
  const map = state[field] || {};
  const entries = refs.map(r => [r, map[r] != null ? map[r] : null]);
  const fallback = () => pushSoloData({ [field]: map });
  if (!Groups.setProfileMapKeys) return fallback();
  Promise.resolve(Groups.setProfileMapKeys(volatile.userId, field, entries))
    .then(ok => { if (!ok) fallback(); }, fallback);
}

function loadState() {
  let s;
  try { s = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch (e) {}
  if (!s || typeof s !== 'object') {
    try {
      const old = JSON.parse(localStorage.getItem('bible180_state_v1'));
      if (old && typeof old === 'object') {
        s = Object.assign({}, old);
        if (s.startDate) s.mode = 'solo';
      }
    } catch (e) {}
  }
  const merged = Object.assign(defaultState(), s || {});
  const migrated = window.StateLogic.migrateState(merged);
  Object.assign(merged, migrated);
  merged.bibleView = normalizeBibleView(merged.bibleView);
  if (!merged.plan && merged.mode) merged.plan = '180';
  return merged;
}

// 저장 공간이 가득 찼거나 막혀 있어도(개인정보 보호 모드 등) 앱이 멈추지 않게 한다. 안내는 한 번만.
let _saveWarned = false;
function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.error('saveState', e);
    if (!_saveWarned) {
      _saveWarned = true;
      setTimeout(() => { try { toast('이 기기에 저장하지 못했어요. 저장 공간을 확인해주세요.'); } catch (err) {} }, 0);
    }
  }
}

// === 날짜/일수 계산 ===
function todayLocalISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function effectiveStartDate() {
  if (state.mode === 'group' && volatile.groupData) return volatile.groupData.startDate;
  return state.startDate;
}

function effectiveTitle() {
  if (state.mode === 'group' && volatile.groupData) return volatile.groupData.name;
  return state.groupName;
}

function calcCurrentDay() {
  const sd = effectiveStartDate();
  if (!sd) return null;
  const start = new Date(sd + 'T00:00:00');
  const today = new Date(todayLocalISO() + 'T00:00:00');
  // round: 서머타임 전환일엔 하루가 23/25시간이라 floor면 하루 어긋남
  return Math.round((today - start) / 86400000) + 1;
}

// N일차의 실제 날짜 (시작일 기준)
const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];
function dateOfDay(n) {
  const sd = effectiveStartDate();
  if (!sd || !n) return null;
  const d = new Date(sd + 'T00:00:00');
  d.setDate(d.getDate() + n - 1);
  return d;
}
function fmtDayDate(n, short) {
  const d = dateOfDay(n);
  if (!d) return '';
  return short
    ? `${d.getMonth() + 1}/${d.getDate()} ${WEEKDAY_KO[d.getDay()]}`
    : `${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEKDAY_KO[d.getDay()]})`;
}

// 본문 글자 크기 (px). 설정한 적 없으면 18px.
const FONT_SIZES = [16, 18, 20, 22, 24, 28];
function verseFontSize() {
  const v = +state.fontSize;
  return FONT_SIZES.includes(v) ? v : 18;
}

function getViewDay() {
  return state.viewDay != null ? state.viewDay : calcCurrentDay();
}

function getDay(n) { return SCHEDULE.find(d => d.d === n); }

// === 본문 ===
function chapterMax(book, ch) { return CHAPTER_LENGTHS[book + ':' + ch] || 0; }
function chapterLabel(book, ch) { return (book === '시') ? `${ch}편` : `${ch}장`; }

// 각 절을 순회하면서 모든 번역본+소제목을 콜백에 전달
function eachVerseInRange(range, cb) {
  const [book, sc, sv, ec, ev] = range;
  const dicts = { GAE: bibleDict('GAE'), SAENEW: bibleDict('SAENEW'), NIV: bibleDict('NIV'), ESV: bibleDict('ESV') };
  const subs = window.SUBTITLES || {};
  for (let ch = sc; ch <= ec; ch++) {
    let s, e;
    if (ch === sc && ch === ec) { s = sv; e = ev || chapterMax(book, ch); }
    else if (ch === sc) { s = sv; e = chapterMax(book, ch); }
    else if (ch === ec) { s = 1; e = ev || chapterMax(book, ch); }
    else { s = 1; e = chapterMax(book, ch); }
    const known = chapterMax(book, ch);
    if (!e) e = 200;
    for (let v = s; v <= e; v++) {
      const key = `${book}${ch}:${v}`;
      let gae = (dicts.GAE[key] || '').trim();
      if (!gae) {
        // 장 끝을 넘었으면 종료. 장 중간에 빠진 절(예: 행24:7, 계12:18)은
        // 데이터 관례(마17:21 등)대로 "(없음)"으로 표시하고 계속 진행한다.
        if (!known || v > known) break;
        gae = '(없음)';
      }
      cb(book, ch, v, {
        GAE: gae,
        SAENEW: (dicts.SAENEW[key] || '').trim(),
        NIV: (dicts.NIV[key] || '').trim(),
        ESV: (dicts.ESV[key] || '').trim(),
        sub: subs[key] || null,
      });
    }
  }
}

function renderRangesHTML(ranges) {
  const view = sortVersions(normalizeBibleView(state.bibleView));
  const isCompare = view.length > 1;
  const parts = [];
  const books = rangeBooks(ranges);
  const need = ensureBooks(view, books);
  // 개역개정(절 순서의 기준)이 아직 없으면 본문을 그릴 수 없다 → 안내만
  if (!books.every(b => isBookLoaded('GAE', b))) {
    return need.failed.length
      ? `<div class="passage-wait" role="alert"><p>본문을 불러오지 못했어요.<br>인터넷 연결을 확인해주세요.</p><button class="primary passage-retry">다시 시도</button></div>`
      : `<div class="passage-wait" aria-live="polite"><div class="boot-spinner" aria-hidden="true"></div><p>본문을 불러오는 중…</p></div>`;
  }
  if (need.loading.length) {
    parts.push(`<p class="bible-toggle-hint">⏳ ${need.loading.map(v => VERSION_LABEL[v]).join(', ')} 본문을 불러오는 중…</p>`);
  } else if (need.failed.length) {
    parts.push(`<p class="bible-toggle-hint" role="alert">${need.failed.map(v => VERSION_LABEL[v]).join(', ')} 본문을 불러오지 못했어요. <button class="passage-retry link-btn">다시 시도</button></p>`);
  }
  for (const range of ranges) {
    const book = range[0];
    const fullBook = BOOK_NAMES[book] || book;
    parts.push(`<div class="passage-block"><h3 class="book-title">${fullBook}</h3>`);
    let curCh = null, chBuf = [], chHeader = null;
    let lastSubKey = null;
    eachVerseInRange(range, (b, ch, v, d) => {
      if (ch !== curCh) {
        if (chBuf.length) parts.push(`<div class="chapter"><h4 class="ch-title">${chHeader}</h4>${chBuf.join('')}</div>`);
        chBuf = []; curCh = ch; chHeader = chapterLabel(b, ch);
        lastSubKey = null;
      }
      // 소제목 (한국어 번역에만 있음) — 연속 중복 제거
      if (d.sub) {
        const koVers = view.filter(x => x === 'GAE' || x === 'SAENEW');
        let subKey = null, subHtml = null;
        if (koVers.length === 1) {
          const s = d.sub[koVers[0]];
          if (s) {
            subKey = koVers[0] + '\n' + s;
            subHtml = `<div class="subtitle">${escapeHtml(s)}</div>`;
          }
        } else if (koVers.length === 2) {
          const a = d.sub.GAE, c = d.sub.SAENEW;
          if (a || c) {
            subKey = (a||'') + '|' + (c||'');
            const subLines = [];
            if (a) subLines.push(`<span class="sub-line gae">${escapeHtml(a)}</span>`);
            if (c) subLines.push(`<span class="sub-line saenew">${escapeHtml(c)}</span>`);
            subHtml = `<div class="subtitle compare">${subLines.join('')}</div>`;
          }
        }
        if (subKey && subKey !== lastSubKey) {
          chBuf.push(subHtml);
          lastSubKey = subKey;
        }
      }
      // 본문
      if (isCompare) {
        const verseLines = view.map(ver => {
          const text = d[ver];
          if (!text) return '';
          return `<p class="ver-line ${ver.toLowerCase()}"><span class="ver-tag">${VERSION_TAG[ver]}</span>${escapeHtml(text)}</p>`;
        }).filter(Boolean).join('');
        const refC = `${b}${ch}:${v}`;
        const hlC = state.highlights[refC];
        const memoC = state.memos[refC] ? `<button class="verse-memo-badge" data-ref="${refC}" title="메모 보기">📝</button>` : '';
        chBuf.push(`<div class="verse-compare" data-ref="${refC}"${hlC?` data-hl="${hlC}"`:``}><span class="vnum">${v}</span>${verseLines}${memoC}</div>`);
      } else {
        const text = d[view[0]] || d.GAE;
        const refS = `${b}${ch}:${v}`;
        const hlS = state.highlights[refS];
        const memoS = state.memos[refS] ? `<button class="verse-memo-badge" data-ref="${refS}" title="메모 보기">📝</button>` : '';
        chBuf.push(`<p class="verse" data-ref="${refS}"${hlS?` data-hl="${hlS}"`:``}><span class="vnum">${v}</span>${escapeHtml(text)}${memoS}</p>`);
      }
    });
    if (chBuf.length) parts.push(`<div class="chapter"><h4 class="ch-title">${chHeader}</h4>${chBuf.join('')}</div>`);
    parts.push('</div>');
  }
  return parts.join('');
}

function rangesToText(ranges) {
  const view = sortVersions(normalizeBibleView(state.bibleView));
  const isCompare = view.length > 1;
  const lines = [];
  for (const range of ranges) {
    const book = range[0];
    const fullBook = BOOK_NAMES[book] || book;
    let curCh = null;
    eachVerseInRange(range, (b, ch, v, d) => {
      if (ch !== curCh) {
        if (lines.length) lines.push('');
        lines.push(`〈${fullBook} ${chapterLabel(b, ch)}〉`);
        curCh = ch;
      }
      if (isCompare) {
        view.forEach((ver, i) => {
          const text = d[ver];
          if (!text) return;
          const prefix = i === 0 ? `${v}. ` : '   ';
          lines.push(`${prefix}[${VERSION_TAG[ver]}] ${text}`);
        });
      } else {
        const text = d[view[0]] || d.GAE;
        lines.push(`${v}. ${text}`);
      }
    });
    lines.push('');
  }
  return lines.join('\n').trim();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

// Microsoft Fluent Emoji 3D — MIT 라이선스
// 이름은 폴더명 그대로, 파일은 소문자+언더스코어
const FLUENT_BASE = 'https://cdn.jsdelivr.net/gh/microsoft/fluentui-emoji@main/assets/';
function emoji3d(name, sizeClass = 'md', alt = '') {
  const file = name.toLowerCase().replace(/ /g, '_') + '_3d.png';
  const url = FLUENT_BASE + encodeURIComponent(name) + '/3D/' + file;
  return `<img class="emoji-3d ${sizeClass}" src="${url}" alt="${escapeHtml(alt)}" loading="lazy">`;
}

function relativeTime(ts) {
  if (!ts) return '';
  let date;
  try { date = ts.toDate ? ts.toDate() : (ts.seconds ? new Date(ts.seconds*1000) : new Date(ts)); }
  catch (e) { return ''; }
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 0) return '방금 전';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return '방금 전';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  const days = Math.floor(hr / 24);
  if (days < 7) return `${days}일 전`;
  if (days < 30) return `${Math.floor(days/7)}주 전`;
  return `${Math.floor(days/30)}달 전`;
}

function countReadDays(readDays, total) {
  if (!readDays) return 0;
  const max = total || TOTAL_DAYS;
  return Object.keys(readDays).filter(k => readDays[k] && +k >= 1 && +k <= max).length;
}

// === 진도 토글 (자동 동기화) ===
function toggleRead(day) {
  const wasRead = !!state.readDays[day];
  if (wasRead) delete state.readDays[day];
  else state.readDays[day] = true;
  saveState();
  toast(wasRead ? `Day ${day} 읽음 표시를 취소했어요` : `Day ${day} 읽음 완료 ✓`);
  if (!wasRead) logEvent('mark_read', { day, mode: state.mode });
  if (state.mode === 'group' && state.groupId) {
    volatile.syncStatus = 'syncing';
    // 그 날 하나만 갱신한다. 읽음 기록 전체를 덮어쓰면 다른 기기에서 방금 체크한 날이 지워질 수 있다.
    (Groups.setReadDay ? Groups.setReadDay(state.groupId, day, !wasRead) : Groups.setReadDays(state.groupId, state.readDays))
      .then(() => { volatile.syncStatus = 'idle'; render(); })
      .catch(e => { volatile.syncStatus = 'error'; console.error('sync', e); render(); });
  } else if (state.mode === 'solo') {
    pushSoloReadDay(day, !wasRead);
  }
  // 버튼·진도바를 즉시 갱신 (혼자 모드는 동기화 스냅샷이 변경 없음으로 판단해 다시 그리지 않음)
  render();
}

// === 그룹 구독 ===
function subscribeToGroup() {
  if (!state.groupId) return;
  volatile.membersGroup = null; // 같은 조를 다시 구독해도 첫 스냅샷에서 암송 사본을 맞추도록
  if (_reconcile.blocked === state.groupId) _reconcile.blocked = null; // 재참가 등으로 권한이 바뀌었을 수 있음
  Groups.subscribeGroup(state.groupId,
    (groupData) => {
      if (!groupData) {
        toast('이 조는 더 이상 존재하지 않아요');
        exitGroup();
        return;
      }
      // 저장해 둔 조 정보로 이미 그렸고 서버 값도 같으면 다시 그리지 않는다
      const same = groupDataKey(volatile.groupData) === groupDataKey(groupData);
      volatile.groupData = groupData;
      cacheGroupData(state.groupId, groupData);
      if (!same) renderFromSync();
    },
    (members) => {
      const before = state.plan + JSON.stringify(state.readDays);
      const firstForGroup = volatile.membersGroup !== state.groupId;
      volatile.membersGroup = state.groupId;
      volatile.members = members;
      if (firstForGroup) scheduleReconcile('members'); // 조원 데이터 준비 → 내 암송 사본 맞추기
      const me = members.find(m => m.uid === volatile.userId);
      if (me) {
        // 조의 plan을 권위값으로: 들어온 멤버 plan과 다르면 적용
        if (me.plan && me.plan !== state.plan) {
          state.plan = me.plan;
          applyPlan(me.plan);
        }
        if (me.readDays) {
          const filtered = {};
          for (const k in me.readDays) {
            if (me.readDays[k] && +k >= 1 && +k <= TOTAL_DAYS) filtered[k] = true;
          }
          state.readDays = filtered;
        }
        saveState();
      }
      // 다른 조원의 체크만 바뀐 경우, 조원 정보를 보여주는 화면(목록·조원·기도)이 아니면
      // 본문 전체를 다시 그릴 필요가 없다.
      const mineChanged = before !== state.plan + JSON.stringify(state.readDays);
      if (mineChanged || ['list', 'members', 'prayer', 'memorize'].includes(state.view)) renderFromSync();
    }
  );
}

// === 동기화발 다시 그리기 ===
// 실시간 구독 콜백은 화면 전체를 innerHTML로 다시 그리므로, 사용자가 입력칸에
// 글을 쓰는 중이면 미뤘다가 입력칸을 벗어날 때 반영한다(쓰던 글·키보드 보호).
let _pendingSyncRender = false;
function isUserTyping() {
  const ae = document.activeElement;
  const app = document.getElementById('app');
  if (!ae || !app || !app.contains(ae)) return false;
  if (ae.tagName === 'TEXTAREA') return true;
  // date 포함: 조장이 암송 시작일을 고르는 중에 동기화로 다시 그려 값이 사라지지 않게
  return ae.tagName === 'INPUT' && /^(text|email|search|tel|url|date|)$/.test(ae.type || '');
}
function renderFromSync() {
  if (isUserTyping()) { _pendingSyncRender = true; return; }
  render();
}
// === 뒤로가기(Android 뒤로 버튼 / iOS 스와이프) ===
// 하위 화면에 들어갈 때 history 항목을 쌓아, 뒤로가기가 앱 종료가 아닌 이전 화면으로 가게 한다.
const VIEW_DEPTH = { list: 1, settings: 1, members: 1, prayer: 1, memorize: 1, feedback: 2 };
const VIEW_PARENT = { feedback: 'settings' };
let _ignorePop = 0;
function isSetUp() {
  return !volatile.needsLogin && state.plan && state.mode &&
    (state.mode === 'solo' ? !!state.startDate : !!state.groupId);
}
function syncHistory() {
  const want = isSetUp() ? (VIEW_DEPTH[state.view] || 0) : 0;
  const hs = history.state || {};
  const cur = hs.depth || 0;
  try {
    if (want > cur) {
      for (let d = cur + 1; d <= want; d++) {
        history.pushState({ depth: d, view: d === want ? state.view : VIEW_PARENT[state.view] }, '');
      }
    } else if (want < cur) {
      _ignorePop++;
      history.go(want - cur); // 앱 안의 '돌아가기' 버튼으로 나온 경우 쌓인 항목 정리
    } else if (want > 0 && hs.view !== state.view) {
      history.replaceState({ depth: want, view: state.view }, '');
    }
  } catch (e) {}
}
window.addEventListener('popstate', (e) => {
  if (_ignorePop > 0) { _ignorePop--; return; }
  const yt = document.getElementById('yt-overlay');
  if (yt) yt.remove();
  const memo = document.getElementById('memo-modal');
  if (memo) memo.classList.remove('show');
  const depth = (e.state && e.state.depth) || 0;
  const target = depth === 0 ? 'main' : ((e.state && e.state.view) || 'main');
  if (state.view === target) return;
  state.view = target;
  saveState();
  render();
});

// === 날짜 변경(자정) 감지 ===
let _lastToday = todayLocalISO();
function pinShownDayAcrossMidnight() {
  const t = todayLocalISO();
  if (t === _lastToday) return;
  _lastToday = t;
  if (state.view !== 'main' || !isSetUp()) return;
  if (state.viewDay == null && _mainDay != null) {
    // 읽는 도중 자정이 지남 → 보던 날을 고정(스크롤 유지), '오늘로' 버튼만 생김
    state.viewDay = _mainDay;
    _mainDayAutoPinned = true;
    saveState();
    _lastPageKey = currentPageKey();
    renderFromSync();
  }
}
setInterval(() => { if (!document.hidden) pinShownDayAcrossMidnight(); }, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !volatile.authReady) return;
  const t = todayLocalISO();
  const dayChanged = t !== _lastToday;
  _lastToday = t;
  // 다시 열었을 때: 자정 때문에 고정했던 날은 풀고 새 '오늘'로
  if (_mainDayAutoPinned) { state.viewDay = null; _mainDayAutoPinned = false; saveState(); renderFromSync(); }
  else if (dayChanged) renderFromSync();
});

document.addEventListener('focusout', () => {
  if (!_pendingSyncRender) return;
  setTimeout(() => {
    if (_pendingSyncRender && !isUserTyping()) render();
  }, 0);
});

// === 혼자 ↔ 조 전환 ===
function persistActiveMode() {
  if (!volatile.userId || !isGoogleLinked()) return;
  const patch = { activeMode: state.mode };
  if (state.groupRef) patch.groupRef = state.groupRef;
  Groups.saveProfile(volatile.userId, patch);
}

function switchToSolo() {
  if (state.mode === 'solo') return;
  Groups.unsubscribe();
  state.groupRef = state.groupId ? { groupId: state.groupId, displayName: state.displayName } : state.groupRef;
  const s = state.soloStash || { plan: '180', startDate: null, groupName: '', readDays: {} };
  state.mode = 'solo';
  state.plan = s.plan || '180';
  state.startDate = s.startDate || null;
  state.groupName = s.groupName || '';
  state.readDays = { ...(s.readDays || {}) };
  state.groupId = null;
  state.displayName = '';
  state.viewDay = null;
  state.view = 'main';
  applyPlan(state.plan);
  saveState();
  persistActiveMode();
  subscribeSolo();
  render();
}

function switchToGroup() {
  if (state.mode === 'group') return;
  // 프로필 구독은 끊지 않는다(암송 원본·형광펜·메모는 조 모드에서도 동기화)
  state.soloStash = { plan: state.plan, startDate: state.startDate, groupName: state.groupName, readDays: { ...state.readDays } };
  if (state.groupRef && state.groupRef.groupId) {
    state.mode = 'group';
    state.groupId = state.groupRef.groupId;
    state.displayName = state.groupRef.displayName || '';
    state.readDays = {};
    state.viewDay = null;
    state.view = 'main';
    saveState();
    persistActiveMode();
    if (!volatile.groupData) volatile.groupData = cachedGroupData(state.groupId);
    subscribeToGroup();
    ensureProfileSub();
    scheduleReconcile('switch-group');
    render();
  } else {
    state.mode = 'group';
    state.groupId = null;
    state.view = 'main';
    saveState();
    render();
  }
}

// 조가 삭제된 경우: 조 관련 필드만 정리 (형광펜·메모·혼자 진도는 보존)
function exitGroup() {
  Groups.unsubscribe();
  state.groupId = null;
  state.groupRef = null;
  state.displayName = '';
  state.readDays = {};
  state.mode = null;
  state.view = 'main';
  state.viewDay = null;
  saveState();
  volatile.groupData = null;
  volatile.members = [];
  clearGroupCache();
  if (volatile.userId && isGoogleLinked()) Groups.saveProfile(volatile.userId, { activeMode: null, groupRef: null });
  render();
}

// 중복 조원 정리 (best-effort): 이전 UID의 조원 문서 진도를 내 문서에 병합 후 삭제
async function reconcileDuplicateMember(oldUid) {
  try {
    const code = (state.groupRef && state.groupRef.groupId) || state.groupId;
    if (!code || !oldUid || !volatile.userId || oldUid === volatile.userId) return;
    const oldMember = await Groups.getMemberOnce(code, oldUid);
    if (!oldMember) return;
    const myMember = await Groups.getMemberOnce(code, volatile.userId);
    const mergedRead = window.StateLogic.mergeReadDays(
      myMember ? myMember.readDays : {}, oldMember.readDays
    );
    await Groups.setReadDays(code, mergedRead);
    await Groups.removeMember(code, oldUid);
    if (volatile.userId) {
      Groups.saveProfile(volatile.userId, { previousUids: firebase.firestore.FieldValue.arrayUnion(oldUid) });
    }
    toast('이전 기록을 정리했어요');
  } catch (e) { console.warn('reconcile skipped:', e.message || e); }
}

// === 초기화 ===
async function init() {
  const params = new URLSearchParams(location.search);
  // 초대 코드: URL 우선, 없으면 로그인 reload를 위해 sessionStorage에 보존해둔 값 사용
  const joinCode = params.get('join') || sessionStorage.getItem('pendingInvite');
  if (joinCode) {
    pendingInviteCode = joinCode.toUpperCase();
    sessionStorage.setItem('pendingInvite', pendingInviteCode);
    history.replaceState(null, '', location.pathname);
  }
  // 알림을 눌러 들어온 경우 (?from=push[&go=memorize])
  if (applyPushOpen(location.search)) history.replaceState(null, '', location.pathname);

  try {
    const user = await Groups.authReady;
    volatile.userId = user.uid;
    volatile.authReady = true;
  } catch (e) {
    console.error('Auth failed', e);
    document.getElementById('app').innerHTML =
      `<div class="setup" style="text-align:center"><h1>📖 성경 통독</h1>
        <p class="lead" role="alert">서버에 연결하지 못했어요.<br>인터넷 연결을 확인한 뒤 다시 시도해주세요.</p>
        <button class="primary" onclick="location.reload()">다시 시도</button>
        <p class="hint">시크릿(개인정보보호) 탭이라면 일반 탭에서 열어주세요</p></div>`;
    return;
  }

  // 구글 로그인 게이트 — 모든 사용자 시작 시 Google 로그인 필수
  // (PC/모바일에서 같은 사람으로 인식되어야 조장 권한·진도가 유지됨)
  if (!isGoogleLinked()) {
    volatile.needsLogin = true;
    render();
    return;
  }
  volatile.needsLogin = false;

  // 이미 설정을 마친 기기는 프로필을 기다리지 않고 저장된 값으로 바로 그린다(열림 속도).
  // 프로필·조 정보가 도착하면 아래 흐름이 바뀐 부분만 다시 그린다.
  if (!pendingInviteCode && isSetUp()) {
    await waitBootBooks(400);
    _earlyRenderKey = JSON.stringify(state);
    render();
  }

  // 클라우드 프로필 로드 → 마지막 화면/조/혼자 복원 (기기 간)
  // 4초 안에 안 오면 일단 진행하되, 늦게 도착한 프로필도 반영한다(느린 모바일 망).
  // 리스너는 init 끝(구독 시작 후)에 해제 → 같은 문서를 다시 구독할 때 읽기 중복 없음.
  let profileUnsub = null, profileTimedOut = false;
  const first = await new Promise((resolve) => {
    let done = false;
    profileUnsub = Groups.watchProfile(volatile.userId, (d, meta) => {
      if (!done) { done = true; resolve({ d, meta }); return; }
      if (profileTimedOut) {
        profileTimedOut = false;
        const wasSetUp = isSetUp();
        applyCloudProfile(d, meta);
        noteProfile(d);
        if (profileUnsub) { profileUnsub(); profileUnsub = null; }
        if (!wasSetUp && isSetUp()) {
          if (state.mode === 'group' && state.groupId) subscribeToGroup();
          ensureProfileSub();
          render();
        }
      }
    });
    setTimeout(() => { if (!done) { done = true; profileTimedOut = true; resolve({ d: null, meta: null }); } }, 4000);
  });
  const rawCloud = first.d;
  applyCloudProfile(rawCloud, first.meta);
  if (!profileTimedOut) noteProfile(rawCloud);
  // 늦게 올 프로필을 기다리는 중이 아니면, 아래 구독이 시작된 뒤 리스너 해제
  setTimeout(() => { if (!profileTimedOut && profileUnsub) { profileUnsub(); profileUnsub = null; } }, 0);
  initAfterProfile();
}

function applyCloudProfile(rawCloud, meta) {
  try {
    let cloudForMerge = rawCloud;
    if (rawCloud && !rawCloud.solo) {
      const flatSolo = normalizeFlatSolo(rawCloud);
      if (flatSolo) cloudForMerge = Object.assign({}, rawCloud, { solo: flatSolo });
    }
    const merged = window.StateLogic.mergeProfile(state.soloStash, cloudForMerge);
    state.soloStash = merged.solo;
    state.groupRef = state.groupRef || merged.groupRef;
    if (rawCloud && rawCloud.highlights) state.highlights = rawCloud.highlights;
    if (rawCloud && rawCloud.memos) state.memos = rawCloud.memos;
    // 암송: 서버가 확인한 첫 값이면 그대로 교체(다른 기기에서 해제한 구절을 바로 반영), 캐시·시간 초과면 병합만
    applyMemorizedFromCloud(rawCloud, meta && !meta.fromCache && !meta.hasPendingWrites ? meta : { fromCache: true });

    const locallySetUp = (state.mode === 'group' && state.groupId) || (state.mode === 'solo' && state.startDate);
    const cloudActiveMode = rawCloud && rawCloud.activeMode ? rawCloud.activeMode : merged.activeMode;
    if (!locallySetUp) {
      // 이 기기엔 세팅 없음 → 클라우드 기준 복원 (없으면 위저드)
      if (cloudActiveMode === 'group' && state.groupRef && state.groupRef.groupId) {
        state.mode = 'group';
        state.groupId = state.groupRef.groupId;
        state.displayName = state.groupRef.displayName || '';
        // 플랜은 조원 문서가 도착하면 그 값으로 바뀐다. 그 전까지 180일로 두어 "플랜 선택" 화면이 먼저 뜨지 않게 한다.
        if (!state.plan) { state.plan = '180'; applyPlan('180'); }
      } else if (merged.solo && merged.solo.startDate) {
        state.mode = 'solo';
        state.plan = merged.solo.plan;
        state.startDate = merged.solo.startDate;
        state.groupName = merged.solo.groupName;
        state.readDays = { ...(merged.solo.readDays || {}) };
        applyPlan(state.plan);
      }
    } else if (state.mode === 'solo') {
      // 이미 솔로 세팅됨 → 클라우드 솔로 데이터 병합 반영
      if (merged.solo.plan) { state.plan = merged.solo.plan; applyPlan(state.plan); }
      if (merged.solo.startDate) state.startDate = merged.solo.startDate;
      if (merged.solo.groupName !== undefined) state.groupName = merged.solo.groupName;
      state.readDays = { ...(merged.solo.readDays || state.readDays) };
    }
    saveState();
  } catch (e) { console.error('profile load', e); }
}

function initAfterProfile() {

  // 로그인으로 UID가 바뀌었던 경우, 이전 UID의 중복 조원 정리 시도
  try {
    const prevUid = sessionStorage.getItem('prevUid');
    sessionStorage.removeItem('prevUid');
    if (prevUid && prevUid !== volatile.userId && ((state.groupRef && state.groupRef.groupId) || state.groupId)) {
      reconcileDuplicateMember(prevUid);
    }
  } catch (e) {}

  // 프로필(암송 원본·형광펜·메모·혼자 진도) 구독은 모드·화면과 무관하게 유지 (초대 화면 포함)
  ensureProfileSub();

  if (pendingInviteCode) {
    state.view = 'join-from-link';
    render();
    return;
  }

  if (state.mode === 'group' && state.groupId) subscribeToGroup();
  // 프로필을 받았는데 바뀐 것이 없으면, 방금 그린 화면을 통째로 다시 그리지 않는다
  if (_earlyRenderKey !== null && _earlyRenderKey === JSON.stringify(state)) return;
  render();
}

// 🙏 기도 탭 라우팅 (전역 1회 등록). 저장된 값으로 먼저 그린 첫 화면에서도 바로 눌리도록 init보다 먼저 건다.
document.addEventListener('click', (e) => {
  if (e.target.closest('#prayerBtn')) {
    state.view = 'prayer'; saveState(); render();
  }
});

window.addEventListener('DOMContentLoaded', init);

// === 라우터 ===
// 지금 그리는 화면의 식별자. 같으면 "같은 화면을 다시 그리는 것"으로 본다.
function currentPageKey() {
  return [
    volatile.needsLogin ? 'login' : (state.view || 'main'),
    state.mode || '',
    state.groupId || '',
    state.plan || '',
    state.viewDay == null ? '' : state.viewDay,
  ].join('|');
}
let _lastPageKey = null;

function render() {
  const app = document.getElementById('app');
  _pendingSyncRender = false;

  if (!volatile.authReady) {
    app.innerHTML = '<div class="setup"><h1>📖 성경 통독</h1><p class="lead">불러오는 중...</p></div>';
    return;
  }

  // 본문 화면이 아니면(로그인·처음 설정·목록·설정 등) 기다릴 본문이 없으니 글꼴을 바로 켠다
  if (volatile.needsLogin || !isSetUp() || (state.view && state.view !== 'main')) enableWebFont();
  pushSync();

  if (state.view === 'prayer') capturePrayerDrafts();

  // 클라우드 동기화 등으로 같은 화면을 다시 그릴 때는 읽던 위치를 유지한다.
  const pageKey = currentPageKey();
  const samePage = pageKey === _lastPageKey;
  const prevScrollY = window.scrollY;
  _lastPageKey = pageKey;
  syncHistory();

  if (volatile.needsLogin) {
    app.innerHTML = renderLoginGate();
    bindLoginGate();
    return;
  }

  // 기도 탭을 벗어나면 구독 정리
  if (state.view !== 'prayer') cleanupPrayerSubs();

  if (!state.plan) {
    app.innerHTML = renderPlanSelect();
    bindPlanSelect();
    return;
  }

  if (state.view === 'join-from-link' && pendingInviteCode) {
    app.innerHTML = renderJoinForm(pendingInviteCode, true);
    bindJoinForm(true);
    return;
  }

  if (!state.mode) {
    app.innerHTML = renderModeSelect();
    bindModeSelect();
    return;
  }

  if (state.mode === 'solo' && !state.startDate) {
    app.innerHTML = renderSoloSetup();
    bindSoloSetup();
    return;
  }

  if (state.mode === 'group' && !state.groupId) {
    if (state.view === 'group-create') {
      app.innerHTML = renderCreateForm();
      bindCreateForm();
    } else if (state.view === 'group-join') {
      app.innerHTML = renderJoinForm('', false);
      bindJoinForm(false);
    } else {
      app.innerHTML = renderGroupChoice();
      bindGroupChoice();
    }
    return;
  }

  if (state.view === 'invite-share') {
    app.innerHTML = renderInviteShare();
    bindInviteShare();
    return;
  }
  if (state.view === 'list') {
    app.innerHTML = renderList();
    bindList();
    // 처음 들어올 때만 '오늘'로 이동. 동기화로 다시 그릴 땐 보던 위치 유지.
    if (samePage) window.scrollTo(0, prevScrollY);
    else scrollToToday();
    return;
  }
  if (state.view === 'settings') {
    app.innerHTML = renderSettings();
    bindSettings();
    return;
  }
  if (state.view === 'members') {
    app.innerHTML = renderMembers();
    bindMembers();
    return;
  }
  if (state.view === 'prayer') {
    if (state.mode !== 'group' || !state.groupId) { state.view = 'main'; saveState(); }
    else {
      app.innerHTML = renderPrayer();
      bindPrayer();
      ensurePrayerSub();
      return;
    }
  }
  if (state.view === 'memorize' && typeof renderMemorize === 'function') {
    app.innerHTML = renderMemorize();
    bindMemorize();
    if (samePage) window.scrollTo(0, prevScrollY);
    else window.scrollTo(0, 0);
    return;
  }
  if (state.view === 'feedback') {
    app.innerHTML = renderFeedback();
    bindFeedback();
    return;
  }

  app.innerHTML = renderMain();
  bindMain();
  if (samePage) window.scrollTo(0, prevScrollY);
  else window.scrollTo(0, 0);
  saveBootHint();
  schedulePrefetchNeighbors();
  // 본문이 보였거나(또는 본문이 없는 날) 받지 못한 경우에 글꼴을 켠다. 받는 중이면 다 받은 뒤 다시 그릴 때 켠다.
  if (!document.querySelector('#app .boot-spinner')) enableWebFont();
}

// 다음에 앱을 열 때 index.html의 시작 스크립트가 바로 받을 수 있게, 오늘·내일 볼 책 파일을 적어 둔다.
const BOOT_HINT_KEY = 'bible180_boot_hint_v1';
function localISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function saveBootHint() {
  try {
    const today = calcCurrentDay();
    if (today == null) return;
    const view = sortVersions(normalizeBibleView(state.bibleView));
    const filesOf = n => {
      const entry = n >= 1 && n <= TOTAL_DAYS ? getDay(n) : null;
      if (!entry || !entry.r) return [];
      const out = [];
      for (const v of versionsNeeded(view)) for (const b of rangeBooks(entry.r)) { const f = bookFile(v, b); if (f) out.push(f); }
      return out;
    };
    const now = new Date(), next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const hint = JSON.stringify({ [localISO(now)]: filesOf(today), [localISO(next)]: filesOf(today + 1) });
    if (localStorage.getItem(BOOT_HINT_KEY) !== hint) localStorage.setItem(BOOT_HINT_KEY, hint);
  } catch (e) {}
}

// 웹 글꼴(Pretendard)은 첫 화면이 보인 뒤에 켠다 — index.html의 #webfont 참고
let _webFontOn = false;
function enableWebFont() {
  if (_webFontOn) return;
  _webFontOn = true;
  const l = document.getElementById('webfont');
  if (l) l.media = 'all';
}

// 본문 화면이 뜬 뒤 한가할 때 앞뒤 날의 책을 미리 받아 둔다 → 이전/다음 날로 넘길 때 기다리지 않는다.
// 데이터 절약 모드에서는 하지 않는다.
let _prefetchTimer = null;
function schedulePrefetchNeighbors() {
  clearTimeout(_prefetchTimer);
  if (navigator.connection && navigator.connection.saveData) return;
  _prefetchTimer = setTimeout(() => {
    const d = _mainDay;
    if (!d) return;
    prefetchDay(d + 1);
    prefetchDay(d - 1);
  }, 2500);
}

// === 헤더 ===
// 해당 날의 챕터 목록 (드라마바이블 영상 있는 것만)
function getDayChapters(entry) {
  if (!window.DRAMA_BIBLE || !entry.r) return [];
  const seen = new Set();
  const chapters = [];
  for (const range of entry.r) {
    const [book, sc, , ec] = range;
    const fullBook = BOOK_NAMES[book] || book;
    for (let ch = sc; ch <= ec; ch++) {
      const key = `${book}${ch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const videoId = window.DRAMA_BIBLE[key];
      if (videoId) chapters.push({ key, label: `${fullBook} ${chapterLabel(book, ch)}`, videoId });
    }
  }
  return chapters;
}

// 사복음서 교재일(132-146): 책별로 챕터 묶기
const GOSPEL_BOOK_NAMES = { 마: '마태복음', 막: '마가복음', 눅: '누가복음', 요: '요한복음' };
const GOSPEL_BOOK_ORDER = ['마', '막', '눅', '요'];

function isGospelHarmonyDay(entry) {
  return entry.l && entry.l.startsWith('사복음서');
}

function getGospelDayBooks(entry) {
  if (!window.DRAMA_BIBLE || !entry.r) return null;
  const books = {};
  const seen = new Set();
  for (const range of entry.r) {
    const [book, sc, , ec] = range;
    if (!GOSPEL_BOOK_ORDER.includes(book)) continue;
    if (!books[book]) books[book] = [];
    const fullBook = BOOK_NAMES[book] || book;
    for (let ch = sc; ch <= ec; ch++) {
      const key = `${book}${ch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const videoId = window.DRAMA_BIBLE[key];
      if (videoId) books[book].push({ key, label: `${fullBook} ${chapterLabel(book, ch)}`, videoId });
    }
  }
  const hasAny = Object.values(books).some(chs => chs.length > 0);
  return hasAny ? books : null;
}

function renderListenBtn(entry) {
  if (!entry.r || entry.r.length === 0) return '';
  if (!window.DRAMA_BIBLE) return '';

  if (isGospelHarmonyDay(entry)) {
    const books = getGospelDayBooks(entry);
    if (!books) return '';
    const bookLabel = GOSPEL_BOOK_ORDER.filter(b => books[b] && books[b].length)
      .map(b => GOSPEL_BOOK_NAMES[b]).join(' · ');
    return `<button class="listen-btn" onclick="openGospelPlayer()">🎧 드라마바이블 (${bookLabel})</button>`;
  }

  const chapters = getDayChapters(entry);
  if (!chapters.length) return '';
  return `<button class="listen-btn" onclick="openPlayer()">🎧 드라마바이블로 듣기 (${chapters.length}개 챕터)</button>`;
}

// 현재 날의 챕터 저장 (팝업에서 사용)
let _playerChapters = [];
let _gospelBooks = {};     // 사복음서 모드: {마:[...], 막:[...], 눅:[...], 요:[...]}
let _gospelMode = false;

window.openPlayer = function() {
  const day = getViewDay();
  const entry = getDay(day);
  if (!entry) return;
  _gospelMode = false;
  logEvent('open_drama_bible', { day });
  _playerChapters = getDayChapters(entry);
  if (!_playerChapters.length) { toast('해당 본문의 영상을 찾을 수 없어요'); return; }
  if (_playerChapters.length === 1) {
    renderPlayerOverlay(_playerChapters[0].videoId, _playerChapters[0].label, 0);
  } else {
    renderPlayerOverlay(null, null, -1);  // 챕터 선택 화면
  }
};

window.openGospelPlayer = function() {
  const day = getViewDay();
  const entry = getDay(day);
  if (!entry) return;
  _gospelMode = true;
  logEvent('open_drama_bible', { day });
  _gospelBooks = getGospelDayBooks(entry) || {};
  if (!Object.keys(_gospelBooks).length) { toast('해당 본문의 영상을 찾을 수 없어요'); return; }
  window.renderGospelBookOverlay();
};

window.renderGospelBookOverlay = function renderGospelBookOverlay() {
  let overlay = document.getElementById('yt-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'yt-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) window.closePlayer(); };
    document.body.appendChild(overlay);
  }
  const booksHtml = GOSPEL_BOOK_ORDER
    .filter(b => _gospelBooks[b] && _gospelBooks[b].length)
    .map(b => {
      const chs = _gospelBooks[b];
      return `<button class="yt-book-btn" onclick="selectGospelBook('${b}')">
        <span class="yt-book-name">${GOSPEL_BOOK_NAMES[b]}</span>
        <span class="yt-book-count">${chs.length}개 챕터</span>
      </button>`;
    }).join('');
  overlay.innerHTML = `
    <div class="yt-sheet">
      <div class="yt-header">
        <span class="yt-title">드라마바이블</span>
        <button class="yt-close" onclick="closePlayer()">✕</button>
      </div>
      <div class="yt-book-list">${booksHtml}</div>
    </div>`;
}

window.selectGospelBook = function(bookKey) {
  _playerChapters = _gospelBooks[bookKey] || [];
  if (!_playerChapters.length) return;
  if (_playerChapters.length === 1) {
    renderPlayerOverlay(_playerChapters[0].videoId, _playerChapters[0].label, 0, true);
  } else {
    renderPlayerOverlay(null, null, -1, true);
  }
};

window.closePlayer = function() {
  const el = document.getElementById('yt-overlay');
  if (el) el.remove();
};

window.playChapter = function(idx) {
  const ch = _playerChapters[idx];
  if (!ch) return;
  renderPlayerOverlay(ch.videoId, ch.label, idx, _gospelMode);
};

function renderPlayerOverlay(videoId, label, activeIdx, showBack) {
  let overlay = document.getElementById('yt-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'yt-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) window.closePlayer(); };
    document.body.appendChild(overlay);
  }

  const chipsHtml = _playerChapters.map((ch, i) =>
    `<button class="yt-ch-btn ${i===activeIdx?'playing':''}" onclick="playChapter(${i})">${ch.label}</button>`
  ).join('');

  const backBtn = showBack
    ? `<button class="yt-back" onclick="renderGospelBookOverlay()">◀ 복음서 선택</button>`
    : '';

  overlay.innerHTML = `
    <div class="yt-sheet">
      <div class="yt-header">
        ${backBtn}
        <span class="yt-title">${videoId ? label : '드라마바이블'}</span>
        <button class="yt-close" onclick="closePlayer()">✕</button>
      </div>
      ${_playerChapters.length > 1 ? `<div class="yt-chapters">${chipsHtml}</div>` : ''}
      ${videoId ? `
        <div class="yt-iframe-wrap">
          <iframe src="https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1&rel=0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowfullscreen></iframe>
        </div>` : `<p style="padding:16px;color:var(--muted);text-align:center">챕터를 선택해주세요</p>`}
    </div>`;
}

function renderBibleToggle() {
  const sel = new Set(normalizeBibleView(state.bibleView));
  const chip = (ver) => `<button class="${sel.has(ver)?'active':''} ver-${ver.toLowerCase()}" data-ver="${ver}" aria-pressed="${sel.has(ver)}">${sel.has(ver)?'✓ ':''}${VERSION_LABEL[ver]}</button>`;
  const hint = sel.size === 1
    ? '하나 더 누르면 나란히 비교해요 <span style="white-space:nowrap">(최대 2개)</span>'
    : '2개 비교 중 · <span style="white-space:nowrap">다시 누르면 해제</span>';
  return `
    <div class="bible-toggle chip" role="group" aria-label="번역 선택">
      ${chip('GAE')}${chip('SAENEW')}${chip('NIV')}${chip('ESV')}
    </div>
    <div class="bible-toggle-hint">${hint}</div>`;
}

// 본문 글자 크기 조절 + (처음 한 번) 형광펜 안내
function renderReaderTools() {
  const fs = verseFontSize();
  const i = FONT_SIZES.indexOf(fs);
  return `
    <div class="reader-tools">
      <span class="rt-label">글자 크기</span>
      <button class="rt-btn" data-fs="-1" aria-label="본문 글자 작게" ${i <= 0 ? 'disabled' : ''}>가<small>−</small></button>
      <span class="rt-val" aria-live="polite">${fs}</span>
      <button class="rt-btn" data-fs="1" aria-label="본문 글자 크게" ${i >= FONT_SIZES.length - 1 ? 'disabled' : ''}>가<small>+</small></button>
    </div>
    ${state.hlHintSeen ? '' : `
    <div class="hl-hint">
      <span>💡 절을 누르면 <b>형광펜</b>과 <b>개인 메모</b>를 쓸 수 있어요</span>
      <button class="hl-hint-close" aria-label="안내 닫기">✕</button>
    </div>`}`;
}
// 형광펜·메모를 한 번 쓰거나 안내를 닫으면 다시 보이지 않게 (기기에 저장)
function markHlHintSeen() {
  if (state.hlHintSeen) return;
  state.hlHintSeen = true;
  saveState();
  const h = document.querySelector('.hl-hint');
  if (h) h.remove();
}

function renderModeToggle() {
  if (!isGoogleLinked()) return '';
  const solo = state.mode === 'solo';
  return `
    <div class="mode-toggle" role="group" aria-label="사용 방식">
      <button class="mode-toggle-btn ${solo?'active':''}" id="toggleSolo" aria-pressed="${solo}">🙂 혼자</button>
      <button class="mode-toggle-btn ${!solo?'active':''}" id="toggleGroup" aria-pressed="${!solo}">👥 조</button>
    </div>`;
}

function bindModeToggle() {
  const s = document.getElementById('toggleSolo');
  const g = document.getElementById('toggleGroup');
  if (s) s.onclick = () => switchToSolo();
  if (g) g.onclick = () => switchToGroup();
}

function renderHeader() {
  const title = effectiveTitle();
  return `
    <header>
      <div class="header-title">
        <h1>📖 성경 통독</h1>
        ${title ? `<div class="group-name">${escapeHtml(title)}</div>` : ''}
      </div>
      <div class="header-actions">
        ${state.mode === 'group' ? `<button class="icon-btn" id="prayerBtn" aria-label="기도제목"><span class="ib-ico" aria-hidden="true">🙏</span><span class="ib-txt">기도</span></button>` : ''}
        ${state.mode === 'group' ? `<button class="icon-btn" id="membersBtn" aria-label="조원 진도"><span class="ib-ico" aria-hidden="true">👥</span><span class="ib-txt">조원</span></button>` : ''}
        <button class="icon-btn" id="memoBtn" aria-label="성경암송 72구절"><span class="ib-ico" aria-hidden="true">📖</span><span class="ib-txt">암송</span></button>
        <button class="icon-btn" id="listBtn" aria-label="전체 일정"><span class="ib-ico" aria-hidden="true">📅</span><span class="ib-txt">일정</span></button>
        <button class="icon-btn" id="settingsBtn" aria-label="설정"><span class="ib-ico" aria-hidden="true">⚙️</span><span class="ib-txt">설정</span></button>
      </div>
    </header>
    ${renderModeToggle()}`;
}

// === 모드 선택 ===
function renderPlanSelect() {
  return `
    <div class="setup">
      <h1>📖 성경 통독</h1>
      <p class="step">1 / 3 단계 · 기간 선택</p>
      <p class="lead">통독 기간을 선택해주세요</p>
      <div class="mode-choice">
        <button class="mode-card" id="plan180">
          <span class="mode-icon">${emoji3d('Fire','md','180일')}</span>
          <span class="mode-text">
            <div class="mode-title">180일 통독</div>
            <div class="mode-desc">약 6개월 · 하루 평균 6장</div>
          </span>
        </button>
        <button class="mode-card" id="plan365">
          <span class="mode-icon">${emoji3d('Calendar','md','365일')}</span>
          <span class="mode-text">
            <div class="mode-title">365일 통독</div>
            <div class="mode-desc">1년 · 하루 평균 3장</div>
          </span>
        </button>
      </div>
    </div>`;
}

function bindPlanSelect() {
  document.getElementById('plan180').onclick = () => {
    state.plan = '180';
    applyPlan('180');
    saveState(); render();
  };
  document.getElementById('plan365').onclick = () => {
    state.plan = '365';
    applyPlan('365');
    saveState(); render();
  };
}

function renderModeSelect() {
  return `
    <div class="setup">
      <button class="back-btn" id="backToPlan">← 기간 선택으로</button>
      <h1>📖 성경 통독</h1>
      <p class="step">2 / 3 단계 · 사용 방식</p>
      <p class="lead">${TOTAL_DAYS}일 동안 함께 통독해요</p>
      <div class="mode-choice">
        <button class="mode-card" id="modeSolo">
          <span class="mode-icon">${emoji3d('Slightly smiling face','md','혼자')}</span>
          <span class="mode-text">
            <div class="mode-title">혼자 사용</div>
            <div class="mode-desc">내 진도만 표시. 인터넷 없이도 사용 가능</div>
          </span>
        </button>
        <button class="mode-card" id="modeGroup">
          <span class="mode-icon">${emoji3d('Busts in silhouette','md','조와 함께')}</span>
          <span class="mode-text">
            <div class="mode-title">조와 함께</div>
            <div class="mode-desc">조원들과 진도를 공유하며 통독</div>
          </span>
        </button>
      </div>
    </div>`;
}

function bindModeSelect() {
  const backBtn = document.getElementById('backToPlan');
  if (backBtn) backBtn.onclick = () => {
    state.plan = null;
    applyPlan(null);
    saveState(); render();
  };
  document.getElementById('modeSolo').onclick = () => {
    state.mode = 'solo';
    state.view = 'main';
    saveState(); render();
  };
  document.getElementById('modeGroup').onclick = () => {
    state.mode = 'group';
    state.view = 'main';
    saveState(); render();
  };
}

// === Solo 설정 ===
function renderSoloSetup() {
  return `
    <div class="setup">
      <button class="back-btn" id="backToMode">← 모드 선택으로</button>
      <h1>🙂 혼자 사용</h1>
      <p class="step">3 / 3 단계 · 시작일</p>
      <p class="lead">통독 시작일을 정해주세요</p>
      <label class="form-row">통독 시작일
        <input type="date" id="startDate" value="${todayLocalISO()}">
        <span class="field-hint">이 날짜가 1일차가 돼요</span>
      </label>
      <label class="form-row">내 통독 이름 <span class="optional">(선택 · 화면 위에 표시)</span>
        <input type="text" id="groupName" placeholder="예) 나의 통독" maxlength="40">
      </label>
      <button class="primary" id="startBtn">시작하기</button>
    </div>`;
}

function bindSoloSetup() {
  document.getElementById('backToMode').onclick = () => {
    state.mode = null; saveState(); render();
  };
  document.getElementById('startBtn').onclick = () => {
    const d = document.getElementById('startDate').value;
    if (!d) { alert('시작일을 선택해주세요'); return; }
    state.startDate = d;
    state.groupName = document.getElementById('groupName').value.trim();
    state.view = 'main';
    state.viewDay = null;
    saveState();
    subscribeSolo(); // Google 연동 상태면 구독 시작
    pushSoloData({ plan: state.plan, startDate: state.startDate, groupName: state.groupName, readDays: state.readDays });
    render();
  };
}

// === 그룹 선택 (만들기 vs 참가) ===
function renderGroupChoice() {
  return `
    <div class="setup">
      <button class="back-btn" id="backToMode">← 모드 선택으로</button>
      <h1>👥 조와 함께</h1>
      <p class="step">3 / 3 단계 · 조</p>
      <p class="lead">새로 만드시겠어요, 참가하시겠어요?</p>
      <p class="hint" style="margin:-14px 0 18px">초대 링크를 받으셨다면, 그 링크를 누르면 바로 참가 화면이 열려요</p>
      <div class="mode-choice">
        <button class="mode-card" id="goCreate">
          <span class="mode-icon">${emoji3d('Sparkles','md','새 조 만들기')}</span>
          <span class="mode-text">
            <div class="mode-title">새 조 만들기</div>
            <div class="mode-desc">조장이 되어 초대 링크 생성</div>
          </span>
        </button>
        <button class="mode-card" id="goJoin">
          <span class="mode-icon">${emoji3d('Link','md','초대 참가')}</span>
          <span class="mode-text">
            <div class="mode-title">초대받은 조 참가</div>
            <div class="mode-desc">6자리 초대 코드 입력</div>
          </span>
        </button>
      </div>
    </div>`;
}

function bindGroupChoice() {
  document.getElementById('backToMode').onclick = () => {
    state.mode = null; saveState(); render();
  };
  document.getElementById('goCreate').onclick = () => {
    state.view = 'group-create'; saveState(); render();
  };
  document.getElementById('goJoin').onclick = () => {
    state.view = 'group-join'; saveState(); render();
  };
}

// === 조 만들기 폼 ===
function renderCreateForm() {
  return `
    <div class="setup">
      <button class="back-btn" id="backToGroupChoice">← 돌아가기</button>
      <h1>✨ 새 조 만들기</h1>
      <p class="lead">조원들이 모두 같은 일정으로 통독해요</p>
      <label class="form-row">조 이름
        <input type="text" id="groupName" placeholder="예) 2026 봄 1조" maxlength="40">
      </label>
      <label class="form-row">통독 시작일
        <input type="date" id="startDate" value="${todayLocalISO()}">
        <span class="field-hint">이 날짜가 1일차가 돼요 (조원 모두 같은 날짜 기준)</span>
      </label>
      <label class="form-row">본인 이름 <span class="optional">(조원들에게 표시됨)</span>
        <input type="text" id="displayName" placeholder="예) 홍길동" maxlength="20">
      </label>
      <button class="primary" id="createBtn">조 만들기</button>
      <p class="hint">만들면 초대 링크가 생성됩니다.</p>
    </div>`;
}

function bindCreateForm() {
  document.getElementById('backToGroupChoice').onclick = () => {
    state.view = 'main'; saveState(); render();
  };
  document.getElementById('createBtn').onclick = async () => {
    const name = document.getElementById('groupName').value.trim();
    const startDate = document.getElementById('startDate').value;
    const displayName = document.getElementById('displayName').value.trim();
    if (!name) { alert('조 이름을 입력해주세요'); return; }
    if (!startDate) { alert('시작일을 선택해주세요'); return; }
    if (!displayName) { alert('본인 이름을 입력해주세요'); return; }
    const btn = document.getElementById('createBtn');
    btn.disabled = true; btn.textContent = '만드는 중...';
    try {
      const code = await Groups.createGroup({ name, startDate, displayName, plan: state.plan, memorized: memorizedForNewMember() });
      logEvent('create_group');
      state.groupId = code;
      state.displayName = displayName;
      state.groupRef = { groupId: state.groupId, displayName: state.displayName };
      persistActiveMode();
      state.readDays = {};
      lastInviteCode = code;
      state.view = 'invite-share';
      saveState();
      subscribeToGroup();
      ensureProfileSub();
      render();
    } catch (e) {
      btn.disabled = false; btn.textContent = '조 만들기';
      alert('만들기 실패: ' + e.message);
    }
  };
}

// === 조 참가 폼 ===
function renderJoinForm(prefilledCode, fromLink) {
  return `
    <div class="setup">
      ${fromLink ? '' : `<button class="back-btn" id="backToGroupChoice">← 돌아가기</button>`}
      <h1>🔗 ${fromLink ? '초대받은 조 참가' : '조 참가'}</h1>
      <p class="lead">${fromLink ? '초대 링크로 들어오셨어요. 본인 이름만 입력하면 끝!' : '조장에게 받은 6자리 코드를 입력하세요'}</p>
      ${state.groupRef && state.groupRef.groupId && state.groupRef.groupId !== (prefilledCode || '').toUpperCase()
        ? `<p class="orphan-warn">지금 조에서 나가지 않고 참가하면, 이전 조원들은 내 마지막 진도·암송 현황을 계속 볼 수 있어요. 원하지 않으시면 먼저 설정에서 '조 나가기'를 해주세요.</p>` : ''}
      <label class="form-row">초대 코드
        <input type="text" id="joinCode" value="${escapeHtml(prefilledCode||'')}" placeholder="예) ABC123" maxlength="6" ${fromLink?'readonly':''} style="text-transform:uppercase;letter-spacing:.2em">
      </label>
      <label class="form-row">본인 이름 <span class="optional">(조원들에게 표시됨)</span>
        <input type="text" id="displayName" placeholder="예) 홍길동" maxlength="20" value="${escapeHtml(state.displayName||'')}">
      </label>
      <button class="primary" id="joinBtn">참가하기</button>
      ${fromLink ? `<button class="back-btn" id="skipInviteBtn" style="display:block;margin:14px auto 0">참가하지 않고 돌아가기</button>` : ''}
    </div>`;
}

function bindJoinForm(fromLink) {
  if (!fromLink) {
    document.getElementById('backToGroupChoice').onclick = () => {
      state.view = 'main'; saveState(); render();
    };
  } else if (document.getElementById('skipInviteBtn')) {
    // 초대 링크로 들어왔지만 참가하지 않음 → 초대 정보 지우고 원래 화면으로
    document.getElementById('skipInviteBtn').onclick = () => {
      pendingInviteCode = null;
      try { sessionStorage.removeItem('pendingInvite'); } catch (e) {}
      state.view = 'main';
      saveState();
      if (state.mode === 'group' && state.groupId) subscribeToGroup();
      ensureProfileSub(); // 혼자·조 모드 모두 프로필 구독 유지
      render();
    };
  }
  document.getElementById('joinBtn').onclick = async () => {
    const code = document.getElementById('joinCode').value.trim().toUpperCase();
    const displayName = document.getElementById('displayName').value.trim();
    if (!code || code.length !== 6) { alert('초대 코드를 정확히 입력해주세요 (6자리)'); return; }
    if (!displayName) { alert('본인 이름을 입력해주세요'); return; }
    const btn = document.getElementById('joinBtn');
    btn.disabled = true; btn.textContent = '참가 중...';
    try {
      await Groups.joinGroup({ code, displayName, existingReadDays: state.readDays, plan: state.plan, memorized: memorizedForNewMember() });
      logEvent('join_group');
      state.mode = 'group';
      state.groupId = code;
      state.displayName = displayName;
      state.groupRef = { groupId: state.groupId, displayName: state.displayName };
      persistActiveMode();
      pendingInviteCode = null;
      sessionStorage.removeItem('pendingInvite');
      state.view = 'main';
      state.viewDay = null;
      saveState();
      subscribeToGroup();
      ensureProfileSub();
      render();
    } catch (e) {
      btn.disabled = false; btn.textContent = '참가하기';
      alert('참가 실패: ' + e.message);
    }
  };
}

// === 초대 공유 ===
function renderInviteShare() {
  const code = state.groupId || lastInviteCode;
  const link = inviteLink(code);
  return `
    ${renderHeader()}
    <div class="card" style="text-align:center">
      ${emoji3d('Party popper','lg')}
      <h2 style="margin-top:4px">조가 만들어졌어요!</h2>
      <p style="text-align:center;color:var(--muted);margin-top:0">아래 링크를 조원들에게 공유하세요</p>
      <div class="invite-box">
        <div style="font-size:.8rem;color:var(--muted)">초대 코드</div>
        <div class="invite-code">${code}</div>
        <div class="invite-link">${link}</div>
      </div>
      <div class="invite-actions">
        <button id="shareLinkBtn">📤 링크 공유</button>
        <button id="copyLinkBtn">📋 링크 복사</button>
      </div>
      <button class="primary" id="goMainBtn" style="margin-top:14px">시작하기</button>
      <p class="hint">설정에서 언제든 초대 링크를 다시 볼 수 있어요.</p>
    </div>`;
}

function bindInviteShare() {
  const code = state.groupId || lastInviteCode;
  const link = inviteLink(code);
  const msg = `📖 성경 통독 ${TOTAL_DAYS}일 — 함께해요!\n\n조: ${effectiveTitle()}\n초대 코드: ${code}\n\n링크 클릭으로 바로 참가:\n${link}`;
  document.getElementById('shareLinkBtn').onclick = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: '성경 통독 초대', text: msg }); }
      catch (e) { if (e.name !== 'AbortError') fallbackCopy(msg, '복사했어요. 단톡방에 붙여넣어주세요.'); }
    } else fallbackCopy(msg, '복사했어요. 단톡방에 붙여넣어주세요.');
  };
  document.getElementById('copyLinkBtn').onclick = () => fallbackCopy(link, '링크를 복사했어요.');
  document.getElementById('goMainBtn').onclick = () => {
    state.view = 'main'; saveState(); render();
  };
  if (document.getElementById('listBtn')) document.getElementById('listBtn').onclick = () => { state.view='list'; saveState(); render(); };
  if (document.getElementById('settingsBtn')) document.getElementById('settingsBtn').onclick = () => { state.view='settings'; saveState(); render(); };
  if (document.getElementById('membersBtn')) document.getElementById('membersBtn').onclick = () => { state.view='members'; saveState(); render(); };
}

// === 메인 ===
let _mainDay = null;       // 화면에 그려진 Day (버튼은 클릭 시점이 아닌 이 값 기준)
let _mainDayAutoPinned = false;
// === 아침·저녁 알림 (push.js) ===
function pushCtx() {
  return { uid: volatile.userId, mode: state.mode, groupId: state.mode === 'group' ? state.groupId : null };
}
// 구독 문서를 지금 계정·모드·조에 맞춘다. 설정이 풀린 상태(초기화·조 나가기 뒤)면 구독 문서를 지운다.
// render()마다 불리지만 바뀐 것이 없으면 push.js가 바로 돌아온다.
function pushSync() {
  if (!window.Push || !volatile.authReady || volatile.needsLogin || !volatile.userId || !isGoogleLinked()) return;
  if (!isSetUp()) { Push.forget(); return; }
  // 설정 화면을 보고 있는 동안 연결 상태(성공↔실패)가 바뀌면 알림 줄을 다시 그린다.
  // 상태가 바뀐 때에만 그리므로 render → pushSync → render로 맴돌지 않는다.
  const before = Push.failed();
  Push.sync(pushCtx()).then(() => {
    if (Push.failed() !== before && state.view === 'settings' && !volatile.needsLogin) renderFromSync();
  });
}
function pushResultToast(st) {
  toast({
    on: '알림을 켰어요. 아침·저녁에 알려드릴게요 🔔',
    denied: '알림이 차단되어 있어요. 휴대폰 설정에서 알림을 허용해주세요.',
    error: pushFailText(),
  }[st] || '알림을 켜지 않았어요. 설정에서 언제든 켤 수 있어요.');
}
async function pushTurnOn(btn) {
  if (btn) btn.disabled = true;
  const st = await Push.enable(pushCtx());
  pushResultToast(st);
  render();
}
// 본문 화면 위 안내: 아직 허용을 묻지 않은 기기, 홈 화면에 추가하지 않은 아이폰
function renderPushBanner() {
  if (!window.Push) return '';
  const st = Push.status(), L = Push.local();
  if (st === 'ask' && !L.dismissed) {
    return `<div class="push-banner" id="pushBanner">
      <b>🔔 아침·저녁 알림 받기</b>
      <p>오늘 말씀과 암송을 잊지 않게 알려드려요.</p>
      <div class="push-actions"><button class="primary" id="pushOnBtn">알림 켜기</button><button class="push-no" id="pushNoBtn">안 받기</button></div>
    </div>`;
  }
  if (st === 'ios-install' && !L.iosDismissed) {
    return `<div class="push-banner" id="pushBanner">
      <b>🔔 아침·저녁 알림을 받으려면</b>
      <p>아이폰은 홈 화면에 추가해야 알림이 와요.<br>Safari 아래쪽 공유 버튼 → "홈 화면에 추가"</p>
      <div class="push-actions"><button class="push-no" id="pushIosCloseBtn">닫기</button></div>
    </div>`;
  }
  return '';
}
function bindPushBanner() {
  const $ = id => document.getElementById(id);
  if ($('pushOnBtn')) $('pushOnBtn').onclick = () => pushTurnOn($('pushOnBtn'));
  if ($('pushNoBtn')) $('pushNoBtn').onclick = () => { Push.dismiss(); toast('알림은 설정에서 언제든 켤 수 있어요'); render(); };
  if ($('pushIosCloseBtn')) $('pushIosCloseBtn').onclick = () => { Push.dismiss('ios'); render(); };
}
// 알림 시각 표시: 7 → '오전 7시', 21 → '오후 9시'
function pushHourLabel(h) { return h < 12 ? `오전 ${h}시` : `오후 ${h === 12 ? 12 : h - 12}시`; }
let _pushTimeSaving = false; // 알림 시각을 저장하는 중 — 그동안 화면을 다시 그려도 선택 상자는 잠긴 채로 둔다
function pushTimeSelect(slot, value) {
  const r = Push.HOURS[slot];
  let opts = `<option value=""${value === null ? ' selected' : ''}>받지 않음</option>`;
  for (let h = r.min; h <= r.max; h++) opts += `<option value="${h}"${value === h ? ' selected' : ''}>${pushHourLabel(h)}</option>`;
  return `<label class="push-time">${slot === 'am' ? '아침' : '저녁'} <select id="push${slot === 'am' ? 'Am' : 'Pm'}Sel" aria-label="${slot === 'am' ? '아침' : '저녁'} 알림 시각"${_pushTimeSaving ? ' disabled' : ''}>${opts}</select></label>`;
}
// 설정 화면의 알림 줄
function renderPushRow() {
  if (!window.Push) return '';
  const st = Push.status();
  const t = Push.times();
  const when = [t.am !== null ? `${pushHourLabel(t.am)}쯤` : '', t.pm !== null ? `${pushHourLabel(t.pm)}쯤` : ''].filter(Boolean).join(', ');
  const desc = {
    on: when
      ? `켜져 있어요 · ${when}<br>오늘 말씀을 안 읽었거나 이번 주 암송이 남았을 때만 알려드려요.`
      : '켜져 있지만 아침·저녁 모두 "받지 않음"이라 알림이 오지 않아요.',
    off: '꺼져 있어요.',
    ask: '꺼져 있어요.',
    denied: '휴대폰 설정에서 이 앱(브라우저)의 알림이 차단되어 있어요. 차단을 풀면 켤 수 있어요.',
    'ios-install': '아이폰은 홈 화면에 추가한 뒤에 켤 수 있어요.<br>Safari 아래쪽 공유 버튼 → "홈 화면에 추가"',
    unsupported: Push.isIOS()
      ? '이 아이폰에서는 알림을 받을 수 없어요 (iOS 16.4 이상 필요).'
      : '이 브라우저에서는 알림을 받을 수 없어요. Chrome이나 Safari로 열어주세요.',
  }[st];
  // 허용은 됐는데 구독을 서버에 저장하지 못한 상태: 켜진 것처럼 보이면 알림이 안 오는 이유를 알 수 없다
  const broken = st === 'on' && Push.failed && Push.failed();
  const btn = st === 'on' ? '<button class="plan-change-btn" id="pushOffBtn">끄기</button>'
    : (st === 'off' || st === 'ask') ? '<button class="plan-change-btn" id="pushOnBtn2">켜기</button>' : '';
  return `
      <div class="form-row push-row" style="color:var(--text)">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px"><b>🔔 아침·저녁 알림</b>${btn}</div>
        <span style="color:var(--muted);font-size:.85rem">${desc}</span>
        ${st === 'on' ? `<div class="push-times">${pushTimeSelect('am', t.am)}${pushTimeSelect('pm', t.pm)}<span class="push-times-note">정한 시각 정각에 맞춰 보내요. 통신 상태나 휴대폰의 절전 설정에 따라 조금 늦게 올 수 있어요.</span></div>` : ''}
        ${broken ? `<span role="alert" style="color:var(--bad);font-size:.85rem">${pushFailText()} <button class="link-btn" id="pushRetryBtn">다시 연결</button></span>` : ''}
        ${st === 'on' ? '<div><button class="link-btn" id="pushTestBtn">이 기기에 시험 알림 띄워 보기</button></div>' : ''}
      </div>`;
}
// 구독을 서버에 저장하지 못한 까닭을 알 수 있게 알린다
function pushFailText() {
  const code = Push.failCode ? Push.failCode() : '';
  if (code === 'permission-denied') return '알림 연결을 마치지 못했어요. 서버가 저장을 거부했어요(보안 규칙이 아직 적용되지 않았을 수 있어요). 앱 관리자에게 알려주세요.';
  if (code === 'unavailable') return '알림 연결을 마치지 못했어요. 인터넷 연결을 확인해주세요.';
  return `알림 연결을 마치지 못했어요. 지금은 알림이 오지 않아요.${code ? ` (${escapeHtml(code)})` : ''}`;
}
function bindPushRow() {
  const $ = id => document.getElementById(id);
  for (const [id, slot] of [['pushAmSel', 'am'], ['pushPmSel', 'pm']]) {
    if (!$(id)) continue;
    $(id).onchange = async () => {
      const v = $(id).value;
      const prev = Push.times();
      // 저장하는 동안에는 두 선택 상자를 잠근다: 앞선 변경의 되돌리기가 뒤의 변경을 덮지 않게
      _pushTimeSaving = true;
      for (const x of ['pushAmSel', 'pushPmSel']) if ($(x)) $(x).disabled = true;
      Push.setTimes({ [slot]: v === '' ? null : +v });
      let ok = false;
      try { ok = await Push.sync(pushCtx(), { force: true }); } catch (e) {} finally { _pushTimeSaving = false; }
      if (ok) toast('알림 시간을 바꿨어요. 오늘부터 적용돼요.');
      else {
        // 서버에 저장하지 못했으면 화면도 예전 시각으로 되돌린다(화면과 실제가 어긋나지 않게).
        // 되돌린 값도 서버에 다시 쓴다: 시간 초과였다면 앞의 쓰기가 뒤늦게 반영될 수 있기 때문이다.
        // 이 쓰기까지 실패하면 "연결을 마치지 못했어요" 표시가 남아 다시 연결할 수 있다.
        const why = pushFailText();
        Push.setTimes(prev);
        toast(why.replace('알림 연결을 마치지 못했어요.', '알림 시간을 바꾸지 못했어요.'));
        const before = Push.failed();
        Push.sync(pushCtx(), { force: true }).then(() => {
          if (Push.failed() !== before && state.view === 'settings' && !volatile.needsLogin) renderFromSync();
        });
      }
      if (state.view === 'settings') render();
    };
  }
  if ($('pushOnBtn2')) $('pushOnBtn2').onclick = () => pushTurnOn($('pushOnBtn2'));
  if ($('pushRetryBtn')) $('pushRetryBtn').onclick = () => pushTurnOn($('pushRetryBtn'));
  if ($('pushOffBtn')) $('pushOffBtn').onclick = async () => {
    $('pushOffBtn').disabled = true;
    await Push.disable();
    toast('알림을 껐어요');
    render();
  };
  if ($('pushTestBtn')) $('pushTestBtn').onclick = async () => {
    toast(await Push.test() ? '시험 알림을 띄웠어요. 보이면 이 기기의 알림 허용은 정상이에요.' : '알림을 띄우지 못했어요. 휴대폰의 알림 설정을 확인해주세요.');
  };
}
// 알림을 눌러 들어온 경우: 읽기 알림이면 오늘 본문, 암송만 남은 알림이면 암송 화면
function applyPushOpen(search) {
  const p = new URLSearchParams(search || '');
  if (p.get('from') !== 'push') return false;
  state.view = p.get('go') === 'memorize' ? 'memorize' : 'main';
  state.viewDay = null;
  saveState();
  return true;
}
if ('serviceWorker' in navigator) {
  // 앱이 이미 열려 있을 때 알림을 누르면 sw.js가 알려준다
  navigator.serviceWorker.addEventListener('message', e => {
    if (!e.data || e.data.type !== 'push-open') return;
    let search = '';
    try { search = new URL(e.data.url).search; } catch (err) {}
    if (applyPushOpen(search) && volatile.authReady) render();
  });
}

function renderMain() {
  // 조 모드: 조 정보(시작일)가 오기 전엔 날짜를 계산할 수 없음 → 로딩 표시
  if (state.mode === 'group' && !volatile.groupData) {
    _mainDay = null;
    return `${renderHeader()}
    <div class="card status-card"><div class="boot-spinner" aria-hidden="true"></div><p class="lead">조 정보를 불러오는 중…</p></div>`;
  }
  const day = getViewDay();
  _mainDay = day;
  const realToday = calcCurrentDay();
  const totalRead = countReadDays(state.readDays, TOTAL_DAYS);
  const pct = Math.round(totalRead / TOTAL_DAYS * 100);

  if (day == null || day < 1) {
    return `${renderHeader()}
    <div class="card status-card">
      ${emoji3d('Spiral calendar','lg')}
      <h2>통독 시작 전</h2>
      <p>시작일: <b>${effectiveStartDate()}</b></p>
      ${day != null ? `<p><b>${1-day}일</b> 후에 시작됩니다.</p>` : ''}
    </div>`;
  }
  if (day > TOTAL_DAYS) {
    // 일정 기간이 끝남. 모두 체크했을 때만 '완주' — 아니면 남은 본문으로 안내
    const allRead = totalRead >= TOTAL_DAYS;
    return `${renderHeader()}
    <div class="card status-card">
      ${allRead ? `
        ${emoji3d('Party popper','xl')}
        <h2>통독 완주를 축하합니다!</h2>
        <p>${TOTAL_DAYS}일 모두 읽으셨어요 🙌</p>` : `
        ${emoji3d('Spiral calendar','lg')}
        <h2>통독 일정이 끝났어요</h2>
        <p>${TOTAL_DAYS}일 중 <b>${totalRead}일</b> 읽었어요</p>
        <button class="primary" id="unreadListBtn">남은 본문 ${TOTAL_DAYS - totalRead}일 보기</button>`}
      <button class="back-btn" id="lastDayBtn" style="display:block;margin:12px auto 0">${TOTAL_DAYS}일차 본문 보기</button>
    </div>`;
  }

  const entry = getDay(day);
  const isRead = !!state.readDays[day];
  const isToday = (state.viewDay == null) || (state.viewDay === realToday);

  return `
    ${renderHeader()}
    ${renderPushBanner()}
    <div class="progress-wrap">
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="progress-text">${totalRead} / ${TOTAL_DAYS}일 (${pct}%)</div>
    </div>

    ${volatile.syncStatus === 'error' ? '<div class="sync-status sync-error" role="alert">⚠ 진도를 서버에 저장하지 못했어요 — 인터넷 연결을 확인해주세요 (이 기기에는 저장됨)</div>' : ''}

    ${renderDayNav(day, realToday, isToday)}

    <div class="card passage-card ${isRead?'is-read':''}">
      ${isRead ? `<div class="read-banner">✓ ${day}일차 읽기 완료</div>` : ''}
      <h2 class="passage-label">${escapeHtml(entry.l)}</h2>
      ${entry.p ? `<div class="passage-ref">📚 통독 교재 ${String(entry.p).replace(/p$/, '쪽')}</div>` : ''}
      <button class="check-top ${isRead?'checked':''}" data-act="check" aria-pressed="${isRead}">
        ${isRead ? `✓ ${day}일차 읽음 완료` : `○ ${day}일차 읽음 표시`}
      </button>
      <div class="check-top-hint">${isRead ? '다시 누르면 취소돼요' : '다 읽으셨다면 눌러주세요'}</div>
      ${renderListenBtn(entry)}
      ${entry.r.length === 0 ?
        `<div class="study-only">
          <p>📖 오늘은 성경 본문 대신 외부 교재를 읽어요.</p>
          <p class="study-text">${escapeHtml(entry.s || '')}</p>
        </div>` :
        `${renderBibleToggle()}${renderReaderTools()}
        <div class="passage-body" style="--verse-size:${verseFontSize()}px">${renderRangesHTML(entry.r)}</div>`}
    </div>

    <div class="actions">
      <button class="check ${isRead?'checked':''}" id="checkBtn" data-act="check" aria-pressed="${isRead}">
        ${isRead ? `✓ ${day}일차 읽음 완료 · 누르면 취소` : `○ ${day}일차 읽음 표시`}
      </button>
      <button class="share" id="shareBtn">📤 공유</button>
      <button class="copy" id="copyBtn">📋 본문 복사</button>
    </div>
    ${typeof renderMemoWeekCard === 'function' ? renderMemoWeekCard() : ''}
    ${day > 1 ? `<button class="bulk-read-btn" id="bulkReadBtn">1~${day}일차를 모두 읽음으로 표시</button>` : ''}
    ${renderDayNav(day, realToday, isToday)}
  `;
}

function renderDayNav(day, realToday, isToday) {
  return `
    <nav class="day-nav">
      <button class="prev-day-btn" ${day<=1?'disabled':''}>← 이전</button>
      <div class="day-indicator">
        <div class="day-num">${day}일차</div>
        <div class="day-date">${fmtDayDate(day)}${isToday ? ' <span class="today-tag">오늘</span>' : ''}</div>
        ${isToday ? '' : `<button class="goto-today goto-today-btn">오늘(${realToday}일차)로 가기</button>`}
      </div>
      <button class="next-day-btn" ${day>=TOTAL_DAYS?'disabled':''}>다음 →</button>
    </nav>`;
}

function memberTotalDays(m) {
  return m.plan === '365' ? 365 : 180;
}

function renderMembersPreview() {
  if (!volatile.members.length) return '';
  const top = [...volatile.members].sort((a,b) => countReadDays(b.readDays, memberTotalDays(b)) - countReadDays(a.readDays, memberTotalDays(a))).slice(0, 4);
  const rows = top.map(m => {
    const isMe = m.uid === volatile.userId;
    const mTotal = memberTotalDays(m);
    const days = countReadDays(m.readDays, mTotal);
    const pct = Math.round(days/mTotal*100);
    return `<div class="member-row ${isMe?'me':''}">
      <span class="member-name">${escapeHtml(m.displayName || '익명')}${isMe?'<span class="you-tag">나</span>':''}</span>
      <span class="member-progress"><b>${days}</b>/${mTotal}일 (${pct}%)</span>
    </div>`;
  }).join('');
  const more = volatile.members.length > 4 ? `<span class="more" id="moreMembersBtn">전체 보기 →</span>` : `<span class="more" id="moreMembersBtn">자세히 →</span>`;
  return `
    <div class="members-preview">
      <div class="members-preview-head">
        <span class="label">조원 진도 (${volatile.members.length}명)</span>
        ${more}
      </div>
      ${rows}
    </div>`;
}

function bindMain() {
  const $ = id => document.getElementById(id);
  bindPushBanner();
  const goDay = (n) => {
    state.viewDay = (n === calcCurrentDay()) ? null : n;
    saveState(); render();
  };
  // 화면에 보이는 Day 기준으로 동작 (자정이 지나도 보던 날이 체크되도록)
  const shownDay = () => (_mainDay != null ? _mainDay : getViewDay());
  document.querySelectorAll('.prev-day-btn').forEach(b => b.onclick = () => goDay(shownDay() - 1));
  document.querySelectorAll('.next-day-btn').forEach(b => b.onclick = () => goDay(shownDay() + 1));
  document.querySelectorAll('.goto-today-btn').forEach(b => b.onclick = () => { state.viewDay = null; _mainDayAutoPinned = false; saveState(); render(); });
  // 읽음 버튼: 본문 위·아래 두 곳 (같은 동작)
  document.querySelectorAll('[data-act="check"]').forEach(b => b.onclick = () => toggleRead(shownDay()));
  if ($('bulkReadBtn')) $('bulkReadBtn').onclick = () => {
    const day = shownDay();
    if (!confirm(`Day 1부터 ${day}까지 모두 읽음으로 표시할까요?`)) return;
    for (let i = 1; i <= day; i++) state.readDays[i] = true;
    saveState();
    if (state.mode === 'group' && state.groupId) {
      Groups.setReadDays(state.groupId, state.readDays).catch(e => console.error('sync', e));
    } else if (state.mode === 'solo') {
      pushSoloData({ readDays: state.readDays });
    }
    toast(`Day 1~${day} 읽음 표시 완료`);
    render();
  };
  if ($('shareBtn')) $('shareBtn').onclick = shareDay;
  if ($('copyBtn')) $('copyBtn').onclick = copyDay;
  if ($('listBtn')) $('listBtn').onclick = () => { state.view = 'list'; saveState(); render(); };
  if ($('settingsBtn')) $('settingsBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if ($('membersBtn')) $('membersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };
  if ($('moreMembersBtn')) $('moreMembersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };
  document.querySelectorAll('.bible-toggle button').forEach(b => {
    b.onclick = () => {
      const ver = b.dataset.ver;
      let cur = normalizeBibleView(state.bibleView);
      if (cur.includes(ver)) {
        // 해제 — 단 마지막 1개는 유지
        if (cur.length === 1) return;
        cur = cur.filter(x => x !== ver);
      } else {
        cur.push(ver);
        if (cur.length > 2) {
          const removed = cur.shift(); // 가장 오래된 항목 제거 — 조용히 바뀌지 않게 알림
          toast(`비교 번역 변경: ${VERSION_LABEL[removed]} → ${VERSION_LABEL[ver]} (최대 2개)`);
        }
      }
      state.bibleView = cur;
      saveState();
      render();
    };
  });
  // 글자 크기
  document.querySelectorAll('.rt-btn').forEach(b => {
    b.onclick = () => {
      const i = FONT_SIZES.indexOf(verseFontSize()) + (+b.dataset.fs);
      if (i < 0 || i >= FONT_SIZES.length) return;
      state.fontSize = FONT_SIZES[i];
      saveState();
      // 다시 그리지 않고 크기만 바꿔 읽던 위치 유지
      const body = document.querySelector('.passage-body');
      if (body) body.style.setProperty('--verse-size', state.fontSize + 'px');
      const val = document.querySelector('.rt-val');
      if (val) val.textContent = state.fontSize;
      document.querySelectorAll('.rt-btn').forEach(x => {
        const j = FONT_SIZES.indexOf(state.fontSize) + (+x.dataset.fs);
        x.disabled = j < 0 || j >= FONT_SIZES.length;
      });
    };
  });
  const hintClose = document.querySelector('.hl-hint-close');
  if (hintClose) hintClose.onclick = () => markHlHintSeen();
  // 완주/일정 종료 화면
  if ($('unreadListBtn')) $('unreadListBtn').onclick = () => { volatile.listUnreadOnly = true; state.view = 'list'; saveState(); render(); };
  if ($('lastDayBtn')) $('lastDayBtn').onclick = () => { state.viewDay = TOTAL_DAYS; saveState(); render(); };
  bindModeToggle();
}

async function shareDay() {
  const d = getViewDay();
  const entry = getDay(d);
  const tag = effectiveTitle() ? `[${effectiveTitle()}] ` : '';
  const summary = `📖 ${tag}성경 통독 Day ${d} / ${TOTAL_DAYS}\n\n오늘 본문: ${entry.l}` +
    (entry.s ? `\n📚 ${entry.s}` : '') +
    (entry.p ? `\n(교재 ${entry.p})` : '');
  if (navigator.share) {
    try { await navigator.share({ title: `성경 통독 Day ${d}`, text: summary }); }
    catch (e) { if (e.name !== 'AbortError') fallbackCopy(summary, '공유 시트 못 열어서 복사했어요.'); }
  } else fallbackCopy(summary, '요약을 복사했어요. 단톡방에 붙여넣어주세요.');
}

function copyDay() {
  const d = getViewDay();
  const entry = getDay(d);
  if (entry.r.length === 0) {
    fallbackCopy(`[성경 통독 Day ${d}] ${entry.l}\n${entry.s || ''}`, '안내문을 복사했어요.');
    return;
  }
  if (!areBooksLoaded(sortVersions(normalizeBibleView(state.bibleView)), rangeBooks(entry.r))) {
    toast('본문을 불러오는 중이에요. 잠시 후 다시 눌러주세요.');
    return;
  }
  const header = `[성경 통독 Day ${d}] ${entry.l}`;
  const body = rangesToText(entry.r);
  const text = `${header}\n\n${body}`;
  fallbackCopy(text, `본문 전체를 복사했어요 (${text.length.toLocaleString()}자)`);
}

function fallbackCopy(text, msg) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(() => toast(msg), () => legacyCopy(text, msg));
  } else {
    legacyCopy(text, msg);
  }
}
function legacyCopy(text, msg) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); toast(msg); } catch (e) { toast('복사에 실패했어요'); }
  document.body.removeChild(ta);
}

function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div'); t.id = 'toast';
    t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); // 화면 낭독기에도 알림
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2400);
}

// === 일정 목록 ===
function renderList() {
  const cur = calcCurrentDay();
  const isGroup = state.mode === 'group' && volatile.members.length > 0;
  const memberCount = volatile.members.length;

  // 일자별: 어떤 조원이 읽었는지 사전 계산
  const dayReaders = {};
  if (isGroup) {
    for (const m of volatile.members) {
      const rd = m.readDays || {};
      for (const k in rd) {
        if (rd[k]) {
          if (!dayReaders[k]) dayReaders[k] = [];
          dayReaders[k].push(m);
        }
      }
    }
  }

  // '안 읽은 날만': 오늘(또는 일정 끝)까지 중 아직 체크 안 한 날
  const unreadOnly = !!volatile.listUnreadOnly;
  const upTo = Math.min(cur || TOTAL_DAYS, TOTAL_DAYS);
  const items = SCHEDULE.filter(d => !unreadOnly || (!state.readDays[d.d] && d.d <= upTo)).map(d => {
    const isRead = !!state.readDays[d.d];
    const isToday = (d.d === cur);
    const isStudy = d.r.length === 0;
    let stat;
    if (isGroup) {
      const readers = dayReaders[d.d] || [];
      const names = readers.map(m => escapeHtml(m.displayName || '익명')).join(', ');
      stat = `<span class="li-group-stat ${readers.length===memberCount?'all':''}" title="${names || '아직 읽은 조원 없음'}">${readers.length}/${memberCount}</span>`;
    } else {
      stat = `<span class="li-check">${isRead ? '✓' : ''}</span>`;
    }
    return `<li class="list-item ${isRead?'read':''} ${isToday?'today':''} ${isStudy?'study':''}" data-day="${d.d}" role="button" tabindex="0" aria-label="${d.d}일차 ${escapeHtml(d.l)}${isRead ? ' 읽음' : ''}${isToday ? ' 오늘' : ''}">
      <span class="li-num">${d.d}<small>일차</small></span>
      <span class="li-label">${escapeHtml(d.l)}<span class="li-date">${fmtDayDate(d.d, true)}${isToday ? ' · 오늘' : ''}</span></span>
      ${stat}
    </li>`;
  }).join('');

  return `
    ${renderHeader()}
    <div class="list-toolbar">
      <button class="back-btn" id="backBtn">← 돌아가기</button>
      <span class="list-summary">${isGroup ? `조원 ${memberCount}명 · ` : ''}내 진도 ${countReadDays(state.readDays)} / ${TOTAL_DAYS}</span>
    </div>
    <div class="list-filter">
      <button class="list-filter-btn ${unreadOnly ? '' : 'active'}" data-filter="all" aria-pressed="${!unreadOnly}">전체 일정</button>
      <button class="list-filter-btn ${unreadOnly ? 'active' : ''}" data-filter="unread" aria-pressed="${unreadOnly}">안 읽은 날만</button>
    </div>
    <ul class="day-list">${items || `<li class="list-empty">${
      !cur || cur < 1 ? '아직 통독 시작 전이에요'
      : countReadDays(state.readDays) >= TOTAL_DAYS ? '모두 읽으셨어요 🎉'
      : `오늘(${Math.min(cur, TOTAL_DAYS)}일차)까지 밀린 본문이 없어요 👍`}</li>`}</ul>
  `;
}

function bindList() {
  document.getElementById('backBtn').onclick = () => { state.view = 'main'; saveState(); render(); };
  document.getElementById('listBtn').onclick = () => { state.view = 'main'; saveState(); render(); };
  document.getElementById('settingsBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if (document.getElementById('membersBtn')) document.getElementById('membersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };
  document.querySelectorAll('.list-item').forEach(li => {
    li.onclick = () => {
      const d = +li.dataset.day;
      state.viewDay = (d === calcCurrentDay()) ? null : d;
      state.view = 'main';
      saveState(); render();
    };
    li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); li.onclick(); } };
  });
  document.querySelectorAll('.list-filter-btn').forEach(b => {
    b.onclick = () => {
      volatile.listUnreadOnly = b.dataset.filter === 'unread';
      _lastPageKey = null; // 필터 바꾸면 위치를 다시 잡음
      render();
    };
  });
  bindModeToggle();
}

function scrollToToday() {
  const el = document.querySelector('.list-item.today');
  if (el) el.scrollIntoView({ block: 'center' });
}

// === 조원 보기 ===
function renderMembers() {
  const sorted = [...volatile.members].sort((a,b) => countReadDays(b.readDays, memberTotalDays(b)) - countReadDays(a.readDays, memberTotalDays(a)));
  const iAmOwner = !!(volatile.groupData && volatile.groupData.owner === volatile.userId);
  const myName = (state.displayName || '').trim();
  const rows = sorted.map(m => {
    const isMe = m.uid === volatile.userId;
    const mTotal = memberTotalDays(m);
    const days = countReadDays(m.readDays, mTotal);
    const pct = Math.round(days/mTotal*100);
    const last = relativeTime(m.updatedAt);
    const planTag = mTotal === 365 ? '<span class="plan-tag t365">365일</span>' : '<span class="plan-tag t180">180일</span>';
    const isDupOfMe = !isMe && myName !== '' && (m.displayName || '').trim() === myName;
    let actions = '';
    if (isDupOfMe) actions += `<button class="prayer-mini-btn" data-act="merge-old" data-uid="${escapeHtml(m.uid)}">🔁 내 이전 기록 합치기</button>`;
    else if (iAmOwner && !isMe) actions += `<button class="prayer-mini-btn ghost danger-text" data-act="del-member" data-uid="${escapeHtml(m.uid)}">삭제</button>`;
    return `<div class="member-row ${isMe?'me':''}">
      <span class="member-name">${escapeHtml(m.displayName || '익명')}${isMe?'<span class="you-tag">나</span>':''}${planTag}</span>
      <span class="member-progress"><b>${days}</b>/${mTotal}일 (${pct}%)</span>
      <span class="member-last-full">${last ? `최근 활동 <b>${last}</b>` : '아직 활동 기록이 없어요'}</span>
      <div class="member-bar"><div class="member-bar-fill" style="width:${pct}%"></div></div>
      ${actions ? `<div class="member-actions">${actions}</div>` : ''}
    </div>`;
  }).join('');
  return `
    ${renderHeader()}
    <button class="back-btn" id="backBtn">← 돌아가기</button>
    <div class="card members-card">
      <h2 style="margin-top:4px">👥 조원 진도 (${volatile.members.length}명)</h2>
      ${(() => {
        const gd = volatile.groupData;
        if (!gd || state.mode !== 'group') return '';
        const ownerPresent = volatile.members.some(m => m.uid === gd.owner);
        if (ownerPresent) return '';
        return `<div class="orphan-warn">
          ⚠️ 이 조는 만든 사람의 계정이 사라져 관리가 어려운 상태예요. 새 조를 만들어 초대 링크를 다시 공유하시길 권장합니다.
          <button class="prayer-mini-btn" id="recreateGroupBtn" style="margin-top:8px">새 조 만들기</button>
        </div>`;
      })()}
      ${rows || '<p style="color:var(--muted);text-align:center;padding:20px">조원이 아직 없어요</p>'}
    </div>`;
}

// 같은 이름의 이전(중복) 계정 진도를 내 계정으로 합치고 정리
async function mergeOldSelf(oldUid) {
  const code = state.groupId;
  const old = volatile.members.find(m => m.uid === oldUid);
  if (!old || !code) return;
  const oldDays = countReadDays(old.readDays, memberTotalDays(old));
  // 이름이 같다는 것만으로 보이는 버튼이라, 같은 이름의 다른 조원일 수 있음을 분명히 알린다
  if (!confirm(`"${old.displayName || '익명'}" 항목(읽은 날 ${oldDays}일)이 본인의 이전 기록이 맞나요?\n\n같은 이름의 다른 조원이라면 [취소]를 눌러주세요.\n[확인]을 누르면 그 진도를 지금 계정에 합치고, 그 항목은 조원 목록에서 지웁니다.`)) return;
  try {
    const merged = window.StateLogic.mergeReadDays(state.readDays, old.readDays);
    await Groups.setReadDays(code, merged);
    state.readDays = merged; saveState();
    try { await Groups.removeMember(code, oldUid); toast('이전 기록을 합치고 정리했어요'); }
    catch (e) { toast('기록은 합쳤어요. 이전 항목 삭제는 조장만 가능해요'); }
    render();
  } catch (e) { alert('합치기 실패: ' + (e.message || e)); }
}

// 조장: 조원 삭제
async function ownerRemoveMember(uid) {
  if (!confirm('이 조원을 목록에서 삭제할까요?')) return;
  try { await Groups.removeMember(state.groupId, uid); toast('삭제했어요'); }
  catch (e) { alert('삭제 실패 (조장만 가능): ' + (e.message || e)); }
}

function bindMembers() {
  document.getElementById('backBtn').onclick = () => { state.view = 'main'; saveState(); render(); };
  if (document.getElementById('listBtn')) document.getElementById('listBtn').onclick = () => { state.view = 'list'; saveState(); render(); };
  if (document.getElementById('settingsBtn')) document.getElementById('settingsBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if (document.getElementById('membersBtn')) document.getElementById('membersBtn').onclick = () => {};
  const rc = document.getElementById('recreateGroupBtn');
  if (rc) rc.onclick = () => { state.mode = 'group'; state.groupId = null; state.groupRef = null; state.view = 'group-create'; saveState(); render(); };
  document.querySelectorAll('[data-act="merge-old"]').forEach(b => {
    b.onclick = () => mergeOldSelf(b.getAttribute('data-uid'));
  });
  document.querySelectorAll('[data-act="del-member"]').forEach(b => {
    b.onclick = () => ownerRemoveMember(b.getAttribute('data-uid'));
  });
  bindModeToggle();
}

// === 로그인 게이트 (Google 로그인 강제) ===
const GOOGLE_ICON = `<span style="display:inline-block;width:18px;height:18px;vertical-align:-4px;margin-right:8px;background:url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 48 48%22><path fill=%22%23FFC107%22 d=%22M43.6 20.1H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.6 6.1 29.6 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z%22/><path fill=%22%23FF3D00%22 d=%22M6.3 14.7l6.6 4.8c1.8-4.4 6-7.5 11-7.5 3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.6 6.1 29.6 4 24 4 16.1 4 9.3 8.4 6.3 14.7z%22/><path fill=%22%234CAF50%22 d=%22M24 44c5.5 0 10.5-2.1 14.3-5.5l-6.6-5.6C29.6 34.3 26.9 35 24 35c-5.2 0-9.6-3.3-11.2-7.9l-6.6 5.1C9.3 39.6 16.1 44 24 44z%22/><path fill=%22%231976D2%22 d=%22M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.3 5.7l6.6 5.6c-.5.4 7.4-5.4 7.4-15.3 0-1.3-.1-2.6-.4-3.9z%22/></svg>') center/contain no-repeat"></span>`;

// 로그인 오류를 쉬운 말로 (기술 코드는 작게 따로 표시)
function friendlyAuthError(e) {
  const code = (e && e.code) || '';
  if (code === 'auth/popup-blocked') return '로그인 창이 차단됐어요. 브라우저에서 팝업을 허용한 뒤 다시 눌러주세요.';
  if (code === 'auth/network-request-failed') return '인터넷 연결이 불안정해요. 연결을 확인한 뒤 다시 시도해주세요.';
  if (code === 'auth/web-storage-unsupported' || code === 'auth/operation-not-supported-in-this-environment')
    return '이 브라우저에서는 로그인할 수 없어요. 사파리나 크롬의 일반 탭에서 열어주세요.';
  if (code === 'auth/too-many-requests') return '잠시 후 다시 시도해주세요.';
  if (code === 'auth/user-disabled') return '사용할 수 없는 계정이에요. 다른 Google 계정으로 시도해주세요.';
  return '로그인하지 못했어요. 잠시 후 다시 시도해주세요.';
}

function renderLoginGate() {
  return `
    <div class="setup" style="text-align:center;max-width:420px;margin:0 auto;padding:40px 20px">
      <div style="font-size:3rem">📖</div>
      <h1 style="margin-top:8px">성경 통독</h1>
      <p class="lead" style="margin-top:8px">Google 계정으로 로그인하면<br>PC·모바일 어디서든 같은 사람으로<br>진도와 조 활동이 이어져요.</p>
      <button class="primary" id="gateLoginBtn" style="margin-top:24px;background:#fff;color:var(--text);border:1.5px solid var(--line);width:100%">
        ${GOOGLE_ICON}Google로 시작하기
      </button>
      <p class="hint" id="gateStatus" style="margin-top:12px">＊ Safari 개인정보보호(시크릿) 탭이라면 일반 탭에서 열어주세요</p>
    </div>`;
}

function bindLoginGate() {
  const btn = document.getElementById('gateLoginBtn');
  const status = document.getElementById('gateStatus');
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = '로그인 중...';
    if (status) status.textContent = '';
    try {
      try { sessionStorage.setItem('prevUid', Groups.getUserId() || ''); } catch (e) {}
      await Groups.linkOrSignInGoogle();
      // 연결/로그인 후 인증 상태를 새로 읽기 위해 새로고침 → init이 게이트 통과
      location.reload();
    } catch (e) {
      btn.disabled = false; btn.innerHTML = `${GOOGLE_ICON}Google로 시작하기`;
      if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') {
        if (status) status.textContent = '로그인이 취소되었어요. 다시 시도해주세요.';
        return;
      }
      if (status) {
        status.setAttribute('role', 'alert');
        status.innerHTML = `${escapeHtml(friendlyAuthError(e))}<br><small style="opacity:.7">(${escapeHtml(e.code || e.message || String(e))})</small>`;
      }
    }
  };
}

// === 기도제목 (조모드) ===
function isGroupOwner() {
  return !!(volatile.groupData && volatile.groupData.owner === volatile.userId);
}

function memberName(uid, fallback) {
  const m = volatile.members.find(x => x.uid === uid);
  return (m && m.displayName) || fallback || '익명';
}

function myDisplayName() {
  return state.displayName || memberName(volatile.userId) || '익명';
}

function ensurePrayerSub() {
  if (volatile.prayerUnsub || !state.groupId) return;
  volatile.prayerUnsub = Groups.subscribePrayers(state.groupId, (arr) => {
    volatile.prayers = arr;
    if (state.view === 'prayer') renderFromSync();
  });
}

function cleanupPrayerSubs() {
  if (volatile.prayerUnsub) { volatile.prayerUnsub(); volatile.prayerUnsub = null; }
  for (const id in volatile.commentUnsubs) {
    try { volatile.commentUnsubs[id](); } catch (e) {}
  }
  volatile.commentUnsubs = {};
  volatile.comments = {};
  volatile.openComments = {};
  volatile.prayers = [];
  volatile.editingPrayer = null;
}

function toggleComments(prayerId) {
  if (volatile.openComments[prayerId]) {
    delete volatile.openComments[prayerId];
    if (volatile.commentUnsubs[prayerId]) {
      try { volatile.commentUnsubs[prayerId](); } catch (e) {}
      delete volatile.commentUnsubs[prayerId];
    }
    delete volatile.comments[prayerId];
  } else {
    volatile.openComments[prayerId] = true;
    volatile.commentUnsubs[prayerId] = Groups.subscribeComments(state.groupId, prayerId, (arr) => {
      volatile.comments[prayerId] = arr;
      if (state.view === 'prayer') renderFromSync();
    });
  }
  render();
}

function renderPrayerCard(p) {
  // 문서 ID는 다른 조원이 정할 수 있는 값이라 속성에 넣기 전에 반드시 이스케이프한다
  const pid = escapeHtml(p.id);
  const name = memberName(p.authorUid, p.authorName);
  const isMine = p.authorUid === volatile.userId;
  const canManage = isMine || isGroupOwner();
  const time = p.createdAt ? relativeTime(p.createdAt) : '방금 전';
  const edited = p.updatedAt && p.createdAt && p.updatedAt.seconds > p.createdAt.seconds
    ? ' <span class="prayer-edited">(수정됨)</span>' : '';

  if (volatile.editingPrayer === p.id) {
    return `<div class="prayer-card">
      <div class="prayer-head"><span class="prayer-author">${escapeHtml(name)}${isMine?'<span class="you-tag">나</span>':''}</span></div>
      <textarea class="prayer-edit-area" id="pedit-${pid}" rows="3" maxlength="1000">${escapeHtml(p.text)}</textarea>
      <div class="prayer-actions">
        <button class="prayer-mini-btn" data-act="edit-save" data-id="${pid}">저장</button>
        <button class="prayer-mini-btn ghost" data-act="edit-cancel" data-id="${pid}">취소</button>
      </div>
    </div>`;
  }

  const open = !!volatile.openComments[p.id];
  const comments = volatile.comments[p.id] || [];
  const commentsHtml = open ? `
    <div class="comment-thread">
      ${comments.map(c => {
        const cName = memberName(c.authorUid, c.authorName);
        const cCanDel = c.authorUid === volatile.userId || isGroupOwner();
        return `<div class="comment-row">
          <span class="comment-body"><b>${escapeHtml(cName)}</b> ${escapeHtml(c.text)}</span>
          ${cCanDel ? `<button class="comment-del-btn" data-act="comment-del" data-pid="${pid}" data-cid="${escapeHtml(c.id)}" title="삭제">✕</button>` : ''}
        </div>`;
      }).join('') || '<p class="comment-empty">첫 댓글을 남겨보세요</p>'}
      <div class="comment-compose">
        <input type="text" class="comment-input" id="cinput-${pid}" maxlength="500" placeholder="응원/기도 댓글...">
        <button class="comment-send-btn" data-act="comment-send" data-pid="${pid}">등록</button>
      </div>
    </div>` : '';

  return `<div class="prayer-card">
    <div class="prayer-head">
      <span class="prayer-author">${escapeHtml(name)}${isMine?'<span class="you-tag">나</span>':''}</span>
      <span class="prayer-time">${time}${edited}</span>
    </div>
    <div class="prayer-text">${escapeHtml(p.text)}</div>
    <div class="prayer-actions">
      <button class="prayer-mini-btn ghost" data-act="comment-toggle" data-id="${pid}">💬 댓글${comments.length?` ${comments.length}`:''}</button>
      ${canManage ? `<button class="prayer-mini-btn ghost" data-act="edit" data-id="${pid}">수정</button>
      <button class="prayer-mini-btn ghost danger-text" data-act="del" data-id="${pid}">삭제</button>` : ''}
    </div>
    ${commentsHtml}
  </div>`;
}

function renderPrayer() {
  const feed = volatile.prayers.length
    ? volatile.prayers.map(renderPrayerCard).join('')
    : '<p style="color:var(--muted);text-align:center;padding:24px">아직 올라온 기도제목이 없어요.<br>첫 기도제목을 나눠보세요 🙏</p>';
  return `
    ${renderHeader()}
    <button class="back-btn" id="backBtn">← 돌아가기</button>
    <div class="card">
      <h2 style="margin-top:4px">🙏 우리 조 기도제목</h2>
      <textarea id="prayerInput" class="prayer-compose" rows="3" maxlength="1000" placeholder="함께 기도하고 싶은 제목을 나눠주세요..."></textarea>
      <button class="primary" id="prayerSubmit" style="margin-top:8px">기도제목 올리기</button>
    </div>
    <div id="prayerFeed">${feed}</div>`;
}

// 기도제목·댓글을 쓰는 중에 다른 조원의 글이 올라와 화면을 다시 그려도 쓰던 글이 사라지지 않게 한다.
// render()가 화면을 바꾸기 직전에 입력칸의 값을 담아 두고(capture), 다시 그린 뒤 되돌린다(restore).
let _prayerDrafts = {}, _prayerDraftGroup = null;
function capturePrayerDrafts() {
  // 다른 조로 옮겼으면 앞의 조에서 쓰던 글은 버린다
  if (_prayerDraftGroup !== state.groupId) { _prayerDrafts = {}; _prayerDraftGroup = state.groupId; return; }
  document.querySelectorAll('#prayerInput, textarea[id^="pedit-"], input[id^="cinput-"]').forEach(el => {
    if (el.value) _prayerDrafts[el.id] = el.value; else delete _prayerDrafts[el.id];
  });
}
function restorePrayerDrafts() {
  for (const id of Object.keys(_prayerDrafts)) {
    const el = document.getElementById(id);
    if (el) el.value = _prayerDrafts[id];
  }
}
// 올리기·저장이 끝난 뒤: 기다리는 사이 화면이 다시 그려졌을 수 있으므로 "지금 화면의" 입력칸을 찾아 비운다
function clearPrayerDraft(id) {
  delete _prayerDrafts[id];
  const el = document.getElementById(id);
  if (el) el.value = '';
}

function bindPrayer() {
  const $ = id => document.getElementById(id);
  if (_prayerDraftGroup !== state.groupId) { _prayerDrafts = {}; _prayerDraftGroup = state.groupId; }
  restorePrayerDrafts();
  $('backBtn').onclick = () => { state.view = 'main'; saveState(); render(); };
  if ($('listBtn')) $('listBtn').onclick = () => { state.view = 'list'; saveState(); render(); };
  if ($('settingsBtn')) $('settingsBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if ($('membersBtn')) $('membersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };

  $('prayerSubmit').onclick = async () => {
    const ta = $('prayerInput');
    const text = ta.value.trim();
    if (!text) { alert('기도제목을 입력해주세요'); return; }
    const btn = $('prayerSubmit');
    btn.disabled = true; btn.textContent = '올리는 중...';
    try {
      await Groups.addPrayer(state.groupId, text, myDisplayName());
      clearPrayerDraft('prayerInput');
      ta.blur();
      render(); // 입력 중이라 미뤄둔 동기화 반영
    } catch (e) {
      alert('등록 실패: ' + (e.message || e));
    } finally {
      btn.disabled = false; btn.textContent = '기도제목 올리기';
    }
  };

  const feed = $('prayerFeed');
  if (!feed) return;
  feed.querySelectorAll('[data-act]').forEach(el => {
    const act = el.getAttribute('data-act');
    const id = el.getAttribute('data-id');
    if (act === 'comment-toggle') el.onclick = () => toggleComments(id);
    else if (act === 'edit') el.onclick = () => { volatile.editingPrayer = id; render(); };
    // 수정칸을 비우고 다시 그린다 → capturePrayerDrafts가 그 초안을 버린다
    else if (act === 'edit-cancel') el.onclick = () => { clearPrayerDraft(`pedit-${id}`); volatile.editingPrayer = null; render(); };
    else if (act === 'edit-save') el.onclick = async () => {
      const text = $(`pedit-${id}`).value.trim();
      if (!text) { alert('내용을 입력해주세요'); return; }
      try { await Groups.editPrayer(state.groupId, id, text); clearPrayerDraft(`pedit-${id}`); volatile.editingPrayer = null; render(); }
      catch (e) { alert('수정 실패: ' + (e.message || e)); }
    };
    else if (act === 'del') el.onclick = async () => {
      if (!confirm('이 기도제목을 삭제할까요? 댓글도 함께 삭제됩니다.')) return;
      try { await Groups.deletePrayer(state.groupId, id); }
      catch (e) { alert('삭제 실패: ' + (e.message || e)); }
    };
    else if (act === 'comment-send') el.onclick = async () => {
      const pid = el.getAttribute('data-pid');
      const input = $(`cinput-${pid}`);
      const text = input.value.trim();
      if (!text) return;
      el.disabled = true;
      try { await Groups.addComment(state.groupId, pid, text, myDisplayName()); clearPrayerDraft(`cinput-${pid}`); input.blur(); render(); }
      catch (e) { alert('댓글 실패: ' + (e.message || e)); }
      finally { el.disabled = false; }
    };
    else if (act === 'comment-del') el.onclick = async () => {
      const pid = el.getAttribute('data-pid');
      const cid = el.getAttribute('data-cid');
      if (!confirm('댓글을 삭제할까요?')) return;
      try { await Groups.deleteComment(state.groupId, pid, cid); }
      catch (e) { alert('삭제 실패: ' + (e.message || e)); }
    };
  });
  bindModeToggle();
}

// === 건의사항 ===
function renderFeedback() {
  return `
    ${renderHeader()}
    <button class="back-btn" id="backBtn">← 돌아가기</button>
    <div class="card">
      <div style="text-align:center">${emoji3d('Speech balloon','lg')}</div>
      <h2 style="margin-top:4px;text-align:center">건의/문의 보내기</h2>
      <p style="color:var(--muted);font-size:.9rem;margin-top:4px">개선 아이디어, 버그 신고, 문의 등 자유롭게 보내주세요. 직접 확인하고 답변드려요.</p>
      <label class="form-row">이름 <span class="optional">(선택)</span>
        <input type="text" id="fbName" maxlength="40" value="${escapeHtml(state.displayName||state.groupName||'')}">
      </label>
      <label class="form-row">이메일 <span class="optional">(답장 받으려면)</span>
        <input type="email" id="fbEmail" placeholder="answer@example.com">
      </label>
      <label class="form-row">내용 *
        <textarea id="fbMessage" rows="6" maxlength="2000" placeholder="자유롭게 적어주세요..." style="width:100%;font-family:inherit;font-size:16px;padding:.7em .9em;border:1.5px solid var(--line);border-radius:10px;background:#fff;color:var(--text);margin-top:.4em;resize:vertical"></textarea>
      </label>
      <button class="primary" id="fbSendBtn">보내기</button>
      <p class="hint" id="fbStatus">＊ 표시는 필수 항목입니다</p>
    </div>`;
}

function bindFeedback() {
  const $ = id => document.getElementById(id);
  $('backBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if ($('listBtn')) $('listBtn').onclick = () => { state.view = 'list'; saveState(); render(); };
  if ($('settingsBtn')) $('settingsBtn').onclick = () => { state.view = 'settings'; saveState(); render(); };
  if ($('membersBtn')) $('membersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };
  $('fbSendBtn').onclick = async () => {
    const name = $('fbName').value.trim();
    const email = $('fbEmail').value.trim();
    const message = $('fbMessage').value.trim();
    if (!message) { alert('내용을 입력해주세요'); return; }
    const btn = $('fbSendBtn');
    const status = $('fbStatus');
    btn.disabled = true; btn.textContent = '보내는 중...';
    status.textContent = '';

    const day = calcCurrentDay();
    const context = [
      `모드: ${state.mode || '미설정'}`,
      `플랜: ${state.plan || '미설정'}일`,
      state.mode === 'group' ? `조: ${effectiveTitle()}` : `시작일: ${state.startDate || '-'}`,
      `Day: ${day != null ? day : '-'} / ${TOTAL_DAYS}`,
      `읽은 일수: ${Object.keys(state.readDays).filter(k=>state.readDays[k]).length}`,
      `URL: ${SITE_URL}`,
    ].join('\n');

    try {
      const res = await fetch(FEEDBACK_ENDPOINT, {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name || '익명',
          email: email || '',
          message,
          _replyto: email || '',
          _subject: `[성경통독] ${name||'익명'} 건의사항`,
          context,
        })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      toast('보냈어요. 감사합니다 🙏');
      state.view = 'settings';
      saveState();
      render();
    } catch (e) {
      btn.disabled = false; btn.textContent = '보내기';
      status.innerHTML = '<span style="color:var(--bad)">전송 실패 — 인터넷 연결을 확인하거나 잠시 후 다시 시도해주세요</span>';
      console.error('feedback', e);
    }
  };
}

// === 설정 ===
function renderSettings() {
  const isGroup = state.mode === 'group' && state.groupId;
  const settingsInviteLink = isGroup ? inviteLink(state.groupId) : '';

  return `
    ${renderHeader()}
    <button class="back-btn" id="backBtn">← 돌아가기</button>
    <div class="card settings-card">
      <h2>설정</h2>
      <div class="form-row" style="color:var(--text);display:flex;align-items:center;justify-content:space-between">
        <b>📅 통독 기간: ${TOTAL_DAYS}일</b>
        <button class="plan-change-btn" id="changePlanBtn">${TOTAL_DAYS === 180 ? '365일로 변경' : '180일로 변경'}</button>
      </div>
${renderPushRow()}

      ${isGroup ? `
        <div class="form-row" style="color:var(--text)">
          <b>📖 조 모드</b><br>
          <span style="color:var(--muted);font-size:.85rem">조: ${escapeHtml(effectiveTitle())} · 시작일: ${effectiveStartDate()}</span>
        </div>
        <label class="form-row">본인 이름
          <input type="text" id="displayName" value="${escapeHtml(state.displayName||'')}" maxlength="20">
        </label>
        <button class="primary" id="saveNameBtn">이름 저장</button>
        <div class="invite-box" style="margin-top:16px">
          <div style="font-size:.8rem;color:var(--muted)">초대 코드</div>
          <div class="invite-code">${state.groupId}</div>
          <div class="invite-link">${settingsInviteLink}</div>
        </div>
        <div class="invite-actions">
          <button id="shareLinkBtn">📤 공유</button>
          <button id="copyLinkBtn">📋 복사</button>
        </div>
        <div class="divider"></div>
        <button class="danger-outline" id="leaveBtn">조 나가기</button>
      ` : `
        <div class="form-row" style="color:var(--text)">
          <b>🙂 혼자 모드</b>
        </div>
        <label class="form-row">통독 시작일
          <input type="date" id="startDate" value="${state.startDate||todayLocalISO()}">
        </label>
        <label class="form-row">표시 이름
          <input type="text" id="groupName" value="${escapeHtml(state.groupName||'')}" maxlength="40">
        </label>
        <button class="primary" id="saveSoloBtn">저장</button>
        <div class="divider"></div>
        <button class="danger-outline" id="resetReadBtn">읽음 진도만 초기화</button>
      `}
      <div class="divider"></div>
      ${renderGoogleSyncRow()}
      <div class="divider"></div>
      <button class="primary" id="feedbackBtn" style="background:#fff;color:var(--text);border:1.5px solid var(--line)">💬 건의/문의 보내기</button>
      <div class="divider"></div>
      <button class="danger" id="resetAllBtn">전체 초기화 (처음부터)</button>
      <p class="hint">전체 초기화는 모든 로컬 데이터를 지웁니다. 조에서도 나가게 됩니다.</p>
    </div>`;
}

function renderGoogleSyncRow() {
  const info = Groups.getUserInfo ? Groups.getUserInfo() : null;
  if (info && info.googleEmail) {
    return `
      <div class="form-row" style="color:var(--text)">
        <b>🔗 Google 동기화 사용 중</b><br>
        <span style="color:var(--muted);font-size:.85rem">${escapeHtml(info.googleEmail)}</span>
      </div>
      <button class="danger-outline" id="googleSignOutBtn">Google 로그아웃</button>
      <p class="hint" style="margin-top:6px">로그아웃하면 이 기기는 다시 익명 계정이 됩니다. 같은 Google 계정으로 다시 로그인하면 데이터가 복구돼요.</p>
    `;
  }
  return `
    <div class="form-row" style="color:var(--text)">
      <b>🔗 다른 기기에서도 사용하기</b><br>
      <span style="color:var(--muted);font-size:.85rem">Google 계정으로 연결하면 PC·모바일에서 같은 사람으로 인식돼요</span>
    </div>
    <button class="primary" id="googleLinkBtn" style="background:#fff;color:var(--text);border:1.5px solid var(--line)">
      <span style="display:inline-block;width:16px;height:16px;vertical-align:-3px;margin-right:8px;background:url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 48 48%22><path fill=%22%23FFC107%22 d=%22M43.6 20.1H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.6 6.1 29.6 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z%22/><path fill=%22%23FF3D00%22 d=%22M6.3 14.7l6.6 4.8c1.8-4.4 6-7.5 11-7.5 3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.6 6.1 29.6 4 24 4 16.1 4 9.3 8.4 6.3 14.7z%22/><path fill=%22%234CAF50%22 d=%22M24 44c5.5 0 10.5-2.1 14.3-5.5l-6.6-5.6C29.6 34.3 26.9 35 24 35c-5.2 0-9.6-3.3-11.2-7.9l-6.6 5.1C9.3 39.6 16.1 44 24 44z%22/><path fill=%22%231976D2%22 d=%22M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.3 5.7l6.6 5.6c-.5.4 7.4-5.4 7.4-15.3 0-1.3-.1-2.6-.4-3.9z%22/></svg>') center/contain no-repeat"></span>
      Google로 동기화하기
    </button>
  `;
}

function bindSettings() {
  const $ = id => document.getElementById(id);
  bindPushRow();
  $('backBtn').onclick = () => { state.view = 'main'; saveState(); render(); };
  if ($('listBtn')) $('listBtn').onclick = () => { state.view = 'list'; saveState(); render(); };
  if ($('membersBtn')) $('membersBtn').onclick = () => { state.view = 'members'; saveState(); render(); };
  if ($('settingsBtn')) $('settingsBtn').onclick = () => {};
  if ($('changePlanBtn')) $('changePlanBtn').onclick = () => {
    const newPlan = state.plan === '180' ? '365' : '180';
    const label = newPlan === '365' ? '365일' : '180일';
    if (!confirm(`통독 기간을 ${label}로 변경할까요?\n읽음 기록이 새 기간에 맞게 변환됩니다.`)) return;
    const converted = convertReadDays(state.readDays, state.plan, newPlan);
    const lastRead = Object.keys(converted).filter(k => converted[k]).map(Number);
    const lastDay = lastRead.length ? Math.max(...lastRead) : null;
    state.readDays = converted;
    state.plan = newPlan;
    state.viewDay = lastDay;
    applyPlan(newPlan);
    saveState();
    if (state.mode === 'group' && state.groupId) {
      // plan과 readDays를 한 번에 써야 중간 상태(옛 plan + 새 readDays)가 생기지 않는다
      Groups.updateMyMember(state.groupId, { plan: newPlan, readDays: state.readDays })
        .catch(e => { console.error('plan change', e); alert('기간 변경을 서버에 저장하지 못했어요. 인터넷 연결을 확인 후 다시 시도해주세요.'); });
    }
    if (state.mode === 'solo' && isGoogleLinked()) {
      pushSoloData({ plan: newPlan, readDays: state.readDays });
    }
    toast(`${label} 통독으로 변경되었어요`);
    render();
  };
  if ($('saveSoloBtn')) $('saveSoloBtn').onclick = () => {
    const d = $('startDate').value;
    if (!d) { alert('시작일을 선택해주세요'); return; }
    state.startDate = d;
    state.groupName = $('groupName').value.trim();
    state.view = 'main'; state.viewDay = null;
    saveState();
    pushSoloData({ startDate: state.startDate, groupName: state.groupName });
    toast('저장되었어요'); render();
  };
  if ($('saveNameBtn')) $('saveNameBtn').onclick = async () => {
    const dn = $('displayName').value.trim();
    if (!dn) { alert('이름을 입력해주세요'); return; }
    try {
      await Groups.joinGroup({ code: state.groupId, displayName: dn, plan: state.plan });
      state.displayName = dn;
      saveState();
      toast('저장되었어요');
    } catch (e) { alert('저장 실패: ' + e.message); }
  };
  if ($('shareLinkBtn')) $('shareLinkBtn').onclick = async () => {
    const link = inviteLink(state.groupId);
    const msg = `📖 성경 통독 ${TOTAL_DAYS}일 — 함께해요!\n조: ${effectiveTitle()}\n${link}`;
    if (navigator.share) {
      try { await navigator.share({ title: '성경 통독 초대', text: msg }); }
      catch (e) { if (e.name !== 'AbortError') fallbackCopy(msg, '복사했어요'); }
    } else fallbackCopy(msg, '복사했어요');
  };
  if ($('copyLinkBtn')) $('copyLinkBtn').onclick = () => {
    fallbackCopy(inviteLink(state.groupId), '링크를 복사했어요');
  };
  if ($('leaveBtn')) $('leaveBtn').onclick = async () => {
    if (!confirm(`조 "${effectiveTitle()}"에서 나가시겠어요?\n진도 기록은 사라지지 않지만 조원들 진도는 더 이상 볼 수 없게 돼요.`)) return;
    // 조원 문서 삭제가 확인돼야 나간 것 — 실패하면 조원들에게 계속 보이므로 상태를 그대로 둔다
    try { await Groups.leaveGroup(state.groupId); }
    catch (e) {
      console.error(e);
      alert('조에서 나가지 못했어요. 인터넷 연결을 확인한 뒤 다시 시도해주세요.');
      return;
    }
    Groups.unsubscribe();
    state.groupId = null;
    state.groupRef = null; // 나간 조로 다시 들어가지 않게
    state.mode = null;
    state.view = 'main';
    volatile.groupData = null;
    volatile.members = [];
    clearGroupCache();
    saveState();
    // 클라우드 프로필에서도 조 정보 제거 (다른 기기·재실행 시 복원 방지)
    if (volatile.userId && isGoogleLinked()) Groups.saveProfile(volatile.userId, { activeMode: null, groupRef: null });
    render();
  };
  if ($('resetReadBtn')) $('resetReadBtn').onclick = () => {
    if (!confirm('읽음 진도만 초기화할까요?')) return;
    state.readDays = {};
    saveState();
    if (state.mode === 'group' && state.groupId) {
      Groups.setReadDays(state.groupId, {}).catch(e => console.error('sync', e));
    } else if (state.mode === 'solo' && isGoogleLinked()) {
      pushSoloData({ readDays: {} });
    }
    toast('진도가 초기화되었어요');
    render();
  };
  if ($('googleLinkBtn')) $('googleLinkBtn').onclick = async () => {
    const btn = $('googleLinkBtn');
    btn.disabled = true; btn.textContent = '연결 중...';
    try {
      const res = await Groups.linkOrSignInGoogle();
      if (res.action === 'linked') {
        toast('Google 계정에 연결되었어요. 다른 기기에서도 같은 계정으로 동기화돼요.');
        if (state.mode === 'solo') {
          subscribeSolo();
          pushSoloData({ plan: state.plan, startDate: state.startDate, groupName: state.groupName, readDays: state.readDays });
        }
        render();
      } else {
        // sign-in (다른 기기의 기존 계정으로 로그인됨) → UID가 바뀌었으므로 새로고침
        alert('기존 Google 계정으로 로그인했어요. 데이터를 불러오기 위해 페이지를 새로고침합니다.');
        location.reload();
      }
    } catch (e) {
      btn.disabled = false;
      if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') {
        btn.textContent = 'Google로 동기화하기';
        return;
      }
      alert(friendlyAuthError(e) + '\n(' + (e.code || e.message || e) + ')');
      render();
    }
  };
  if ($('googleSignOutBtn')) $('googleSignOutBtn').onclick = async () => {
    if (!confirm('Google 로그아웃하시겠어요?\n이 기기는 다시 익명 계정으로 돌아갑니다 (다른 기기와 분리됨). 같은 Google 계정으로 다시 로그인하면 복구 가능.')) return;
    try {
      Groups.unsubscribe();
      // 로그아웃하면 지울 권한이 없어지므로 먼저 지운다. hold: 지운 뒤에 진행 중이던 저장·되돌리기가 구독을 되살리지 않게
      if (window.Push) await Push.forget({ hold: true });
      await Groups.signOutToAnonymous();
      state = defaultState();
      saveState();
      volatile.groupData = null;
      volatile.members = [];
      clearGroupCache();
      location.reload();
    } catch (e) {
      if (window.Push) Push.resume();
      alert('로그아웃 실패: ' + (e.message || e));
    }
  };
  if ($('feedbackBtn')) $('feedbackBtn').onclick = () => {
    state.view = 'feedback'; saveState(); render();
  };
  $('resetAllBtn').onclick = async () => {
    if (!confirm('전체 초기화 후 처음부터 시작하시겠어요?\n조 모드라면 조에서도 나갑니다.\n(형광펜·메모·외운 암송 구절은 그대로 남아요)')) return;
    if (state.mode === 'group' && state.groupId) {
      try { await Groups.leaveGroup(state.groupId); }
      catch (e) {
        alert('조에서 나가지 못해 초기화를 멈췄어요. 인터넷 연결을 확인한 뒤 다시 시도해주세요.');
        return;
      }
      Groups.unsubscribe();
    }
    if (soloUnsub) { soloUnsub(); soloUnsub = null; }
    const keep = { highlights: state.highlights, memos: state.memos, bibleView: state.bibleView,
      memorized: state.memorized, memoStartSolo: state.memoStartSolo };
    state = Object.assign(defaultState(), keep);
    saveState();
    // 클라우드 프로필도 초기화 (안 하면 새로고침 시 이전 진도·조로 복원됨)
    if (volatile.userId && isGoogleLinked()) {
      Groups.saveProfile(volatile.userId, {
        activeMode: null, groupRef: null,
        solo: { plan: '180', startDate: null, groupName: '', readDays: {} },
      });
    }
    ensureProfileSub(); // 초기화 저장(로컬 반영) 뒤 다시 구독 — 다른 기기의 암송·형광펜 변경을 계속 받도록
    volatile.groupData = null;
    volatile.members = [];
    clearGroupCache();
    render();
  };
  bindModeToggle();
}

// === 형광펜 ===
(function initHighlighter() {
  const toolbar = document.getElementById('hl-toolbar');
  if (!toolbar) return;
  const VERSE_SEL = '.verse[data-ref], .verse-compare[data-ref]';
  const IS_TOUCH = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  let _targetRefs = [];
  let _shownAtScrollY = 0;

  function verseEl(ref) {
    return document.querySelector(`.verse[data-ref="${ref}"], .verse-compare[data-ref="${ref}"]`);
  }

  function findVerseEl(node) {
    while (node && node !== document.body) {
      if (node.nodeType === 1 && node.matches && node.matches(VERSE_SEL)) return node;
      node = node.parentNode;
    }
    return null;
  }

  // 선택 영역이 실제 글자를 걸친 절만 모은다.
  // (드래그 끝이 다음 절 첫머리에만 닿은 경우는 제외)
  function versesInRange(range) {
    const refs = [];
    document.querySelectorAll(VERSE_SEL).forEach(el => {
      if (!range.intersectsNode(el)) return;
      const clip = document.createRange();
      clip.selectNodeContents(el);
      if (clip.compareBoundaryPoints(Range.START_TO_START, range) < 0) {
        clip.setStart(range.startContainer, range.startOffset);
      }
      if (clip.compareBoundaryPoints(Range.END_TO_END, range) > 0) {
        clip.setEnd(range.endContainer, range.endOffset);
      }
      if (clip.toString().trim()) refs.push(el.dataset.ref);
    });
    return refs;
  }

  // preferBelow: 터치 기기에서 길게 눌러 선택하면 iOS/Android 기본 메뉴(복사 등)가
  // 선택 영역 위에 뜨므로, 겹치지 않게 툴바를 선택 영역 아래에 둔다.
  function showToolbar(rect, preferBelow) {
    const tb = toolbar;
    tb.classList.add('show');
    const tbW = tb.offsetWidth || 180;
    const tbH = tb.offsetHeight || 44;
    let left = rect.left + rect.width / 2 - tbW / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tbW - 8));
    let top;
    if (preferBelow) {
      top = rect.bottom + 12;
      if (top + tbH > window.innerHeight - 8) top = Math.max(8, rect.top - tbH - 56);
    } else {
      top = rect.top - tbH - 6; // 실제 툴바 높이 기준 (버튼을 키운 뒤 48 고정값이면 첫 줄을 가림)
      if (top < 8) top = rect.bottom + 8;
    }
    tb.style.left = left + 'px';
    tb.style.top = top + 'px';
    _shownAtScrollY = window.scrollY;
  }

  function hideToolbar() {
    toolbar.classList.remove('show');
    _targetRefs = [];
  }

  function applyHighlight(color) {
    if (!_targetRefs.length) return;
    for (const ref of _targetRefs) {
      if (color) state.highlights[ref] = color;
      else delete state.highlights[ref];
      const el = verseEl(ref);
      if (el) {
        if (color) el.setAttribute('data-hl', color);
        else el.removeAttribute('data-hl');
      }
    }
    saveState();
    // 형광펜은 개인 프로필(users/{uid})에만, 바뀐 절만 저장. 조 문서에 쓰면 조원 전원 화면이 다시 그려짐.
    pushMapKeys('highlights', _targetRefs);
    markHlHintSeen();
    hideToolbar();
    window.getSelection().removeAllRanges();
  }

  toolbar.querySelectorAll('.hl-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyHighlight(btn.dataset.color);
    });
  });

  const memoBtn = toolbar.querySelector('.hl-memo-btn');
  if (memoBtn) memoBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ref = _targetRefs[0]; // 메모는 절 단위 — 선택한 첫 절에 단다
    hideToolbar();
    window.getSelection().removeAllRanges();
    if (ref) openMemoEditor(ref);
  });

  // 드래그 선택(데스크톱) — 비접힘 선택이면 선택 위치에 툴바. 접힘이면 닫지 않음(탭 처리와 충돌 방지)
  // 선택 핸들을 끄는 동안 이벤트가 연달아 오므로 프레임당 한 번만 계산한다.
  let _selRaf = 0;
  document.addEventListener('selectionchange', () => {
    if (_selRaf) return;
    _selRaf = requestAnimationFrame(() => {
      _selRaf = 0;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      const refs = versesInRange(range);
      if (!refs.length) return;
      _targetRefs = refs;
      showToolbar(range.getBoundingClientRect(), IS_TOUCH);
    });
  });

  // iOS Safari는 클릭 핸들러가 없는 빈 영역 탭에 click 이벤트를 보내지 않아
  // 툴바가 안 닫힌다 → pointerdown으로 바깥 탭을 직접 감지해 닫는다.
  document.addEventListener('pointerdown', (e) => {
    if (!toolbar.classList.contains('show')) return;
    if (toolbar.contains(e.target)) return;
    if (findVerseEl(e.target)) return; // 절 탭은 click 핸들러가 처리
    if (e.target.closest && e.target.closest('.verse-memo-badge')) return;
    hideToolbar();
  });

  // 절 탭/클릭 → 그 절 기준 툴바(탭 지점 근처). 바깥/그 외 탭 → 닫기.
  document.addEventListener('click', (e) => {
    if (toolbar.contains(e.target)) return;
    if (e.target.closest && e.target.closest('.verse-memo-badge')) return; // 메모 뱃지는 메모 모듈이 처리
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return; // 활성 선택 중이면 선택 툴바에 맡김
    const el = findVerseEl(e.target);
    if (el) {
      _targetRefs = [el.dataset.ref];
      showToolbar({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 0, height: 0 });
      return;
    }
    hideToolbar();
  });

  // 스크롤하면 닫되, 툴바를 연 위치에서 실제로 움직였을 때만.
  // (관성 스크롤 끝이나 클릭 직전 자동 스크롤의 늦게 도착한 scroll 이벤트가 방금 연 툴바를 닫지 않게)
  document.addEventListener('scroll', () => {
    if (!toolbar.classList.contains('show')) return;
    if (Math.abs(window.scrollY - _shownAtScrollY) > 40) hideToolbar();
  }, true);
})();

// === 메모 에디터 ===
function memoRefLabel(ref) {
  // "창4:2" -> "창 4:2"
  return String(ref).replace(/^(\D+)/, '$1 ');
}

function openMemoEditor(ref) {
  const modal = document.getElementById('memo-modal');
  const ta = document.getElementById('memo-text');
  if (!modal || !ta || !ref) return;
  modal.dataset.ref = ref;
  const refEl = document.getElementById('memo-ref');
  if (refEl) refEl.textContent = memoRefLabel(ref);
  ta.value = state.memos[ref] || '';
  const delBtn = document.getElementById('memo-del');
  if (delBtn) delBtn.style.display = state.memos[ref] ? '' : 'none';
  modal.dataset.orig = ta.value;          // 바뀐 게 있는지 비교용
  _memoReturnFocus = document.activeElement; // 닫은 뒤 포커스 복귀
  modal.classList.add('show');
  markHlHintSeen();
  setTimeout(() => ta.focus(), 50);
}
let _memoReturnFocus = null;

(function initMemo() {
  const modal = document.getElementById('memo-modal');
  if (!modal) return;
  const ta = document.getElementById('memo-text');

  function close() {
    modal.classList.remove('show');
    modal.dataset.ref = '';
    const f = _memoReturnFocus;
    _memoReturnFocus = null;
    if (f && document.contains(f) && f.focus) { try { f.focus({ preventScroll: true }); } catch (e) {} }
  }
  // 바깥 터치·Esc로 닫을 때: 저장하지 않은 변경이 있을 때만 확인
  function closeWithGuard() {
    if (ta.value !== (modal.dataset.orig || '') && !confirm('작성 중인 메모를 저장하지 않고 닫을까요?')) return;
    close();
  }

  function saveMemo(ref, text) {
    const had = !!state.memos[ref];
    if (text) state.memos[ref] = text;
    else delete state.memos[ref];
    saveState();
    pushMapKeys('memos', [ref]);
    close();
    render();
    // 다시 그리면 이전 요소가 사라지므로, 그린 뒤 해당 절의 메모 뱃지로 포커스 복귀
    try {
      const b = document.querySelector(`.verse-memo-badge[data-ref="${CSS.escape(ref)}"]`);
      if (b) b.focus({ preventScroll: true });
    } catch (e) {}
    toast(text ? '메모를 저장했어요' : (had ? '메모를 지웠어요' : '빈 메모라 저장하지 않았어요'));
  }

  const saveBtn = document.getElementById('memo-save');
  if (saveBtn) saveBtn.onclick = () => {
    const ref = modal.dataset.ref;
    if (!ref) return;
    saveMemo(ref, ta.value.trim());
  };
  const delBtn = document.getElementById('memo-del');
  if (delBtn) delBtn.onclick = () => {
    const ref = modal.dataset.ref;
    if (!ref) return;
    saveMemo(ref, '');
  };
  const cancelBtn = document.getElementById('memo-cancel');
  if (cancelBtn) cancelBtn.onclick = close;

  // 카드 바깥 클릭·Esc 시 닫기 (작성 중이면 확인)
  modal.addEventListener('click', (e) => { if (e.target === modal) closeWithGuard(); });
  document.addEventListener('keydown', (e) => {
    if (!modal.classList.contains('show')) return;
    if (e.key === 'Escape') { e.preventDefault(); closeWithGuard(); return; }
    // aria-modal: Tab 포커스를 메모 창 안에서만 순환
    if (e.key === 'Tab') {
      const f = [...modal.querySelectorAll('textarea, button')].filter(x => x.offsetParent !== null && !x.disabled);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (!modal.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  // 메모 뱃지 클릭(위임) → 편집창 열기
  document.addEventListener('click', (e) => {
    const badge = e.target.closest && e.target.closest('.verse-memo-badge');
    if (badge) { e.preventDefault(); e.stopPropagation(); openMemoEditor(badge.dataset.ref); }
  });
})();
