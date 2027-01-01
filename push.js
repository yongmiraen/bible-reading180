// 아침·저녁 알림 — 앱 쪽 (전역 window.Push). 화면 그리기는 app.js가 한다.
// 필요한 것: window.PUSH_CONFIG(push-config.js), window.Groups.savePushSub / deletePushSub, sw.js
// 구독 문서: pushSubs/{endpoint의 SHA-256 16진 소문자} — firestore.rules 참고
(function () {
  const CFG = window.PUSH_CONFIG || {};
  const LS_KEY = 'bible180_push_v1'; // 이 기기에만 저장: { off, dismissed, iosDismissed, saved: { subId, uid, mode, groupId, at } }
  const SUB_TIMEOUT_MS = 8000;       // 서비스 워커 준비·구독 받기를 기다리는 시간
  const SAVE_TIMEOUT_MS = 10000;     // 구독 저장을 기다리는 시간(인터넷이 끊기면 Firestore 쓰기는 끝나지 않는다)
  const RESAVE_MS = 7 * 864e5;       // 바뀐 것이 없어도 7일마다 구독 문서를 다시 쓴다(문서가 지워졌을 때 복구)
  // 알림 시각(한국 시각의 "시")으로 고를 수 있는 범위와 기본값.
  // lib/reminder-logic.js의 HOURS, firestore.rules와 같은 숫자여야 한다 — 함께 고친다.
  const HOURS = { am: { min: 5, max: 11, def: 7 }, pm: { min: 17, max: 22, def: 21 } };

  function local() {
    try { const o = JSON.parse(localStorage.getItem(LS_KEY)); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  }
  function setLocal(patch) {
    const next = Object.assign(local(), patch);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch (e) {}
    return next;
  }

  // 이 기기에서 고른 알림 시각: { am: 숫자|null, pm: 숫자|null } — null은 그 시간대를 받지 않음
  function times() {
    const h = local().hours || {};
    const pick = slot => {
      const r = HOURS[slot], v = h[slot];
      if (v === null) return null;
      return Number.isInteger(v) && v >= r.min && v <= r.max ? v : r.def;
    };
    return { am: pick('am'), pm: pick('pm') };
  }
  // 저장만 한다. 서버에 반영하는 것은 부르는 쪽이 sync로.
  function setTimes(next) {
    const cur = times(), out = {};
    for (const slot of ['am', 'pm']) {
      const r = HOURS[slot], v = next && slot in next ? next[slot] : cur[slot];
      out[slot] = v === null ? null : (Number.isInteger(v) && v >= r.min && v <= r.max ? v : cur[slot]);
    }
    setLocal({ hours: out });
    return out;
  }

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function isStandalone() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  }
  function supported() {
    return !!CFG.vapidPublicKey && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  // 'on'          허용했고 끄지 않음
  // 'off'         설정에서 끔
  // 'ask'         아직 허용을 묻지 않음
  // 'denied'      휴대폰(브라우저)에서 차단됨
  // 'ios-install' 아이폰인데 홈 화면 앱이 아님 (사파리 탭에서는 알림을 쓸 수 없다)
  // 'unsupported' 이 브라우저는 알림을 쓸 수 없음 (앱 안 브라우저, 오래된 iOS 등)
  function status() {
    if (!supported()) return isIOS() && !isStandalone() ? 'ios-install' : 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    if (local().off) return 'off';
    return Notification.permission === 'granted' ? 'on' : 'ask';
  }

  function keyBytes(b64url) {
    const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
    const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  }
  async function subIdOf(endpoint) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function sameKey(sub) {
    try {
      const cur = sub.options && sub.options.applicationServerKey;
      if (!cur) return true; // 알 수 없으면 그대로 쓴다
      const a = new Uint8Array(cur), b = keyBytes(CFG.vapidPublicKey);
      return a.length === b.length && a.every((x, i) => x === b[i]);
    } catch (e) { return true; }
  }

  let _reg = null;
  async function registration() {
    if (_reg) return _reg;
    await navigator.serviceWorker.register('sw.js');
    _reg = await navigator.serviceWorker.ready;
    return _reg;
  }
  async function subscription() {
    const reg = await registration();
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub)) { try { await sub.unsubscribe(); } catch (e) {} sub = null; } // 서명 키가 바뀐 경우
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(CFG.vapidPublicKey) });
    return sub;
  }

  // 맞추기(sync)·지우기(forget)·끄기(disable)는 한 줄로 세워 차례대로 처리한다.
  // 섞여 돌면: 저장이 끝나기 전에 지우기가 지나가 구독이 남거나, 예전 모드로 저장한 것이 마지막에 남는다.
  let _chain = Promise.resolve(), _queued = 0;
  function enqueue(fn) {
    _queued++;
    const p = _chain.then(fn, fn).finally(() => { _queued--; });
    _chain = p.catch(() => {});
    return p;
  }
  // 인터넷이 끊겨 있으면 Firestore 쓰기는 끝나지 않고 기다린다 → 정해진 시간만 기다리고 넘어간다
  function within(promise, ms) {
    return Promise.race([
      Promise.resolve(promise).then(() => true, () => false),
      new Promise(r => setTimeout(() => r(false), ms)),
    ]);
  }
  // 끝나지 않는 저장이 뒤에 줄 선 일(끄기·로그아웃 전 정리)까지 붙잡지 않게 한다.
  // 시간이 지나면 "결과를 모르는 실패"로 본다(timedOut). 기다리기를 그만둘 뿐 그 쓰기는 취소되지 않아서,
  // 다시 연결되면 뒤늦게 서버에 반영될 수 있다 → 부르는 쪽은 서버 상태를 모르는 것으로 다뤄야 한다.
  function timed(promise, ms, code) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: code || 'unavailable', timedOut: true })), ms)),
    ]);
  }
  async function dropBrowserSub() {
    try {
      if (!supported()) return;
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    } catch (e) {}
  }

  async function saveSub(ctx, groupId, t, retry) {
    // 서비스 워커 준비·구독 받기가 끝나지 않는 브라우저 상태에서도 줄 전체(끄기·로그아웃 정리)가 멈추지 않게 한다
    const sub = await timed(subscription(), SUB_TIMEOUT_MS, 'sw-timeout');
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys || !json.keys.p256dh || !json.keys.auth) throw new Error('bad-subscription');
    const subId = await subIdOf(json.endpoint);
    const s = local().saved;
    const fresh = s && s.subId === subId && s.uid === ctx.uid && s.mode === ctx.mode && (s.groupId || null) === groupId
      && s.am === t.am && s.pm === t.pm
      && Date.now() - (s.at || 0) < RESAVE_MS;
    if (fresh) return;
    // 저장을 시도한 문서를 끝나기 전부터 적어 둔다: 결과를 모른 채(시간 초과) 로그아웃해도 정리할 수 있게.
    // 이 기록은 저장 성공·정리(forget/disable)·구독을 새로 받을 때에만 지운다. 이번 시도가 분명히 거부돼도
    // 앞선 시도의 미확정 기록(prevPending)은 그대로 둔다.
    const prevPending = local().pending || null;
    setLocal({ pending: { subId, uid: ctx.uid } });
    try {
      await timed(Groups.savePushSub(subId, { mode: ctx.mode, groupId, endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }, amHour: t.am, pmHour: t.pm }), SAVE_TIMEOUT_MS);
    } catch (e) {
      // 이 기기의 구독 문서가 다른 계정 것으로 남아 있는 경우(전 계정이 로그아웃할 때 지우지 못함):
      // 남의 문서는 고칠 수 없으므로 구독을 새로 받아 새 문서로 저장한다. 예전 주소는 죽어서 보내는 쪽이 정리한다.
      // 이 기기가 이 계정으로 저장해 둔 문서라면(s가 그 증거) 거부된 까닭은 다른 데 있다(예: 서버 규칙이 옛것).
      // 그때 구독을 끊으면 잘 오던 알림까지 끊기므로 그대로 둔다.
      const mine = s && s.subId === subId && s.uid === ctx.uid;
      if (retry && !mine && e && e.code === 'permission-denied') {
        // 구독을 끊는 데 성공했을 때만 미확정 기록을 지운다(그 주소는 죽었다). 못 끊었으면 남겨 두어 나중에 정리한다.
        let dropped = false;
        try { dropped = (await sub.unsubscribe()) !== false; } catch (err) {}
        setLocal({ pending: dropped ? null : prevPending || { subId, uid: ctx.uid } });
        return saveSub(ctx, groupId, t, false);
      }
      if (e && e.timedOut) {
        // 서버에 무엇이 남을지 모른다. 저장해 둔 기록을 "낡음"으로 돌려 다음 맞추기가 실제로 다시 쓰게 한다
        // (Firestore는 쓰기를 보낸 순서대로 반영하므로, 나중에 쓴 것이 마지막에 남는다). pending은 남겨 둔다.
        if (s) setLocal({ saved: { ...s, at: 0 } });
      } else setLocal({ pending: prevPending }); // 분명히 거부됨 — 이번 시도로 서버에 쓰인 것은 없다
      throw e;
    }
    setLocal({ saved: { subId, uid: ctx.uid, mode: ctx.mode, groupId, am: t.am, pm: t.pm, at: Date.now() }, pending: null });
  }

  // 구독 문서를 지금 상태(계정·모드·조)에 맞춘다. 바뀐 것이 없으면 아무것도 하지 않는다.
  // ctx: { uid, mode: 'solo'|'group', groupId: string|null }
  let _lastKey = null, _pendingKey = null, _pendingP = null, _failAt = 0, _failed = false, _failCode = '';
  let _held = false; // 로그아웃하는 중: 정리한 뒤에 다시 구독·저장하지 않게 맞추기를 막는다
  // 반환: 서버의 구독 문서가 지금 상태와 맞으면 true (이미 맞아 있던 경우 포함), 못 맞췄으면 false.
  // opts.force: 사용자가 직접 누른 경우 — 방금 실패했더라도 쉬지 않고 바로 시도한다.
  function sync(ctx, opts) {
    if (_held || !ctx || !ctx.uid || !ctx.mode || status() !== 'on' || !window.Groups || !Groups.savePushSub) return Promise.resolve(false);
    const groupId = ctx.mode === 'group' ? (ctx.groupId || null) : null;
    const t = times();
    const key = [ctx.uid, ctx.mode, groupId || '', t.am, t.pm].join('|');
    if (_pendingKey) {
      if (key === _pendingKey) return _pendingP; // 같은 요청이 이미 줄에 있다
      // 다른 요청이 진행 중이면 "이미 맞춤"으로 넘기지 않고 그 뒤에 줄을 세운다 (마지막 요청이 마지막에 저장되게)
    } else {
      if (key === _lastKey) { _failed = false; _failCode = ''; return Promise.resolve(true); } // 이미 서버와 맞다
      if (!(opts && opts.force) && Date.now() - _failAt < 60000) return Promise.resolve(false); // 방금 실패했으면 1분 쉬었다가(자동 재시도만)
    }
    _pendingKey = key;
    const p = _pendingP = enqueue(async () => {
      try {
        if (_held || status() !== 'on') return false; // 기다리는 사이에 꺼짐·로그아웃 시작
        await saveSub(ctx, groupId, t, true);
        _lastKey = key;
        _failed = false;
        _failCode = '';
        return true;
      } catch (e) {
        console.warn('push sync failed:', (e && (e.code || e.name)) || e);
        if (e && e.timedOut) _lastKey = null; // 서버 상태를 모르니 "이미 맞춤"으로 넘기지 않는다
        _failAt = Date.now();
        _failed = true;
        _failCode = String((e && (e.code || e.name)) || '').slice(0, 40);
        return false;
      } finally {
        if (_pendingP === p) { _pendingKey = null; _pendingP = null; }
      }
    });
    return p;
  }

  // 알림 켜기 — 반드시 사용자가 누른 버튼의 처리 안에서 부른다(허용 창은 그때만 뜬다)
  async function enable(ctx) {
    if (!supported()) return status();
    let perm = Notification.permission;
    if (perm === 'default') {
      try { perm = await Notification.requestPermission(); } catch (e) { perm = Notification.permission; }
    }
    if (perm !== 'granted') return status();
    setLocal({ off: false, dismissed: false });
    _lastKey = null;
    _failAt = 0;
    const ok = await sync(ctx, { force: true });
    return ok ? 'on' : 'error';
  }

  // 이 기기의 구독 문서를 지운다(로그아웃·초기화·조 나가기 전). 진행 중인 저장이 있으면 그 뒤에 지운다.
  // 서버에서 지우지 못했으면(인터넷 끊김 등) 브라우저 구독을 끊어 그 주소로는 더 오지 않게 한다.
  // 결과를 모르는 저장(pending)이 있었으면 서버에서 지워졌다고 믿지 않고 브라우저 구독도 끊는다:
  // 그 쓰기가 뒤늦게 반영돼도 주소가 죽어 있어 알림이 가지 않고, 보내는 쪽이 문서를 정리한다.
  // opts.hold: 로그아웃처럼 이 계정을 떠나는 경우 — 이 뒤로는 맞추기(sync)를 받지 않는다(resume()으로 푼다).
  function forget(opts) {
    if (opts && opts.hold) _held = true;
    _lastKey = null;
    const known = () => { const l = local(); return { s: l.saved && l.saved.subId ? l.saved : null, p: l.pending && l.pending.subId ? l.pending : null }; };
    if (!_queued && !known().s && !known().p) return Promise.resolve();
    return enqueue(async () => {
      const { s, p } = known();
      _lastKey = null;
      if (!s && !p) return;
      setLocal({ saved: null, pending: null });
      const ids = [...new Set([s && s.subId, p && p.subId].filter(Boolean))];
      const del = window.Groups && Groups.deletePushSub
        ? await within(Promise.all(ids.map(id => Groups.deletePushSub(id))), 4000) : false;
      if (!del || p) await within(dropBrowserSub(), 3000);
    });
  }

  // 알림 끄기 (설정). 인터넷이 끊겨 있어도 이 기기에서는 바로 꺼진다.
  function disable() {
    setLocal({ off: true });
    _lastKey = null;
    return enqueue(async () => {
      const l = local();
      const ids = [...new Set([l.saved && l.saved.subId, l.pending && l.pending.subId].filter(Boolean))];
      setLocal({ saved: null, pending: null });
      await Promise.all([
        within(dropBrowserSub(), 3000),
        ids.length && window.Groups && Groups.deletePushSub ? within(Promise.all(ids.map(id => Groups.deletePushSub(id))), 4000) : null,
      ]);
    });
  }

  // 서버를 거치지 않고 그 자리에서 알림 1개 — 허용과 표시가 되는지 확인용
  async function test() {
    if (status() !== 'on') return false;
    try {
      const reg = await timed(registration(), SUB_TIMEOUT_MS, 'sw-timeout');
      await reg.showNotification('시험 알림', { body: '이렇게 아침·저녁에 알려드려요.', icon: 'icon-192.png', badge: 'icon-192.png', tag: 'test', lang: 'ko', data: { url: './' } });
      return true;
    } catch (e) { return false; }
  }

  window.Push = {
    status, sync, enable, disable, forget, test, local, isIOS, times, setTimes, HOURS,
    // 실패한 까닭(짧은 코드). 'permission-denied' = 서버의 보안 규칙이 이 저장을 막음
    failCode() { return _failed ? _failCode : ''; },
    // 허용은 됐지만 구독을 서버에 저장하지 못한 상태 (예약 알림이 오지 않는다)
    failed() { return _failed && status() === 'on'; },
    resume() { _held = false; }, // 로그아웃이 실패해 이 계정에 남은 경우
    dismiss(which) { setLocal(which === 'ios' ? { iosDismissed: true } : { dismissed: true }); },
  };
})();
