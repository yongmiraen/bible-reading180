// 아침·저녁 알림 — 앱 쪽 (전역 window.Push). 화면 그리기는 app.js가 한다.
// 필요한 것: window.PUSH_CONFIG(push-config.js), window.Groups.savePushSub / deletePushSub, sw.js
// 구독 문서: pushSubs/{endpoint의 SHA-256 16진 소문자} — firestore.rules 참고
(function () {
  const CFG = window.PUSH_CONFIG || {};
  const LS_KEY = 'bible180_push_v1'; // 이 기기에만 저장: { off, dismissed, iosDismissed, saved: { subId, uid, mode, groupId, at } }
  const RESAVE_MS = 7 * 864e5;       // 바뀐 것이 없어도 7일마다 구독 문서를 다시 쓴다(문서가 지워졌을 때 복구)

  function local() {
    try { const o = JSON.parse(localStorage.getItem(LS_KEY)); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  }
  function setLocal(patch) {
    const next = Object.assign(local(), patch);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch (e) {}
    return next;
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
  async function dropBrowserSub() {
    try {
      if (!supported()) return;
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    } catch (e) {}
  }

  async function saveSub(ctx, groupId, retry) {
    const sub = await subscription();
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys || !json.keys.p256dh || !json.keys.auth) throw new Error('bad-subscription');
    const subId = await subIdOf(json.endpoint);
    const s = local().saved;
    const fresh = s && s.subId === subId && s.uid === ctx.uid && s.mode === ctx.mode && (s.groupId || null) === groupId
      && Date.now() - (s.at || 0) < RESAVE_MS;
    if (fresh) return;
    try {
      await Groups.savePushSub(subId, { mode: ctx.mode, groupId, endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
    } catch (e) {
      // 이 기기의 구독 문서가 다른 계정 것으로 남아 있는 경우(전 계정이 로그아웃할 때 지우지 못함):
      // 남의 문서는 고칠 수 없으므로 구독을 새로 받아 새 문서로 저장한다. 예전 주소는 죽어서 보내는 쪽이 정리한다.
      if (retry && e && e.code === 'permission-denied') {
        try { await sub.unsubscribe(); } catch (err) {}
        return saveSub(ctx, groupId, false);
      }
      throw e;
    }
    setLocal({ saved: { subId, uid: ctx.uid, mode: ctx.mode, groupId, at: Date.now() } });
  }

  // 구독 문서를 지금 상태(계정·모드·조)에 맞춘다. 바뀐 것이 없으면 아무것도 하지 않는다.
  // ctx: { uid, mode: 'solo'|'group', groupId: string|null }
  let _lastKey = null, _pendingKey = null, _pendingP = null, _failAt = 0, _failed = false;
  function sync(ctx) {
    if (!ctx || !ctx.uid || !ctx.mode || status() !== 'on' || !window.Groups || !Groups.savePushSub) return Promise.resolve(false);
    const groupId = ctx.mode === 'group' ? (ctx.groupId || null) : null;
    const key = [ctx.uid, ctx.mode, groupId || ''].join('|');
    if (_pendingKey) {
      if (key === _pendingKey) return _pendingP; // 같은 요청이 이미 줄에 있다
      // 다른 요청이 진행 중이면 "이미 맞춤"으로 넘기지 않고 그 뒤에 줄을 세운다 (마지막 요청이 마지막에 저장되게)
    } else {
      if (key === _lastKey) return Promise.resolve(false); // 이번 실행에서 이미 맞춤
      if (Date.now() - _failAt < 60000) return Promise.resolve(false); // 방금 실패했으면 1분 쉬었다가
    }
    _pendingKey = key;
    const p = _pendingP = enqueue(async () => {
      try {
        if (status() !== 'on') return false; // 기다리는 사이에 꺼짐
        await saveSub(ctx, groupId, true);
        _lastKey = key;
        _failed = false;
        return true;
      } catch (e) {
        console.warn('push sync failed:', (e && (e.code || e.name)) || e);
        _failAt = Date.now();
        _failed = true;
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
    const ok = await sync(ctx);
    return ok ? 'on' : 'error';
  }

  // 이 기기의 구독 문서를 지운다(로그아웃·초기화·조 나가기 전). 진행 중인 저장이 있으면 그 뒤에 지운다.
  // 서버에서 지우지 못했으면(인터넷 끊김 등) 브라우저 구독을 끊어 그 주소로는 더 오지 않게 한다.
  function forget() {
    _lastKey = null;
    if (!_queued && !(local().saved && local().saved.subId)) return Promise.resolve();
    return enqueue(async () => {
      const s = local().saved;
      _lastKey = null;
      if (!s || !s.subId) return;
      setLocal({ saved: null });
      const gone = window.Groups && Groups.deletePushSub ? await within(Groups.deletePushSub(s.subId), 4000) : false;
      if (!gone) await within(dropBrowserSub(), 3000);
    });
  }

  // 알림 끄기 (설정). 인터넷이 끊겨 있어도 이 기기에서는 바로 꺼진다.
  function disable() {
    setLocal({ off: true });
    _lastKey = null;
    return enqueue(async () => {
      const s = local().saved;
      setLocal({ saved: null });
      await Promise.all([
        within(dropBrowserSub(), 3000),
        s && s.subId && window.Groups && Groups.deletePushSub ? within(Groups.deletePushSub(s.subId), 4000) : null,
      ]);
    });
  }

  // 서버를 거치지 않고 그 자리에서 알림 1개 — 허용과 표시가 되는지 확인용
  async function test() {
    if (status() !== 'on') return false;
    try {
      const reg = await registration();
      await reg.showNotification('테스트 알림', { body: '이렇게 아침·저녁에 알려드려요.', icon: 'icon-192.png', badge: 'icon-192.png', tag: 'test', lang: 'ko', data: { url: './' } });
      return true;
    } catch (e) { return false; }
  }

  window.Push = {
    status, sync, enable, disable, forget, test, local, isIOS,
    // 허용은 됐지만 구독을 서버에 저장하지 못한 상태 (예약 알림이 오지 않는다)
    failed() { return _failed && status() === 'on'; },
    dismiss(which) { setLocal(which === 'ios' ? { iosDismissed: true } : { dismissed: true }); },
  };
})();
