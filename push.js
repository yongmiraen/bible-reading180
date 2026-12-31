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

  // 구독 문서를 지금 상태(계정·모드·조)에 맞춘다. 바뀐 것이 없으면 아무것도 하지 않는다.
  // ctx: { uid, mode: 'solo'|'group', groupId: string|null }
  let _syncing = null, _lastKey = null, _failAt = 0;
  function sync(ctx) {
    if (!ctx || !ctx.uid || !ctx.mode || status() !== 'on' || !window.Groups || !Groups.savePushSub) return Promise.resolve(false);
    const groupId = ctx.mode === 'group' ? (ctx.groupId || null) : null;
    const key = [ctx.uid, ctx.mode, groupId || ''].join('|');
    if (key === _lastKey) return Promise.resolve(false); // 이번 실행에서 이미 맞춤
    if (Date.now() - _failAt < 60000) return Promise.resolve(false); // 방금 실패했으면 1분 쉬었다가
    if (_syncing) return _syncing.then(() => sync(ctx));
    _syncing = (async () => {
      try {
        const sub = await subscription();
        const json = sub.toJSON();
        if (!json.endpoint || !json.keys || !json.keys.p256dh || !json.keys.auth) return false;
        const subId = await subIdOf(json.endpoint);
        const s = local().saved;
        const fresh = s && s.subId === subId && s.uid === ctx.uid && s.mode === ctx.mode && (s.groupId || null) === groupId
          && Date.now() - (s.at || 0) < RESAVE_MS;
        if (!fresh) {
          await Groups.savePushSub(subId, { mode: ctx.mode, groupId, endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
          setLocal({ saved: { subId, uid: ctx.uid, mode: ctx.mode, groupId, at: Date.now() } });
        }
        _lastKey = key;
        return true;
      } catch (e) {
        console.warn('push sync failed:', (e && (e.code || e.name)) || e);
        _failAt = Date.now();
        return false;
      } finally { _syncing = null; }
    })();
    return _syncing;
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

  // 이 기기의 구독 문서를 지운다(로그아웃·초기화·조 나가기 전). 브라우저 구독은 남겨 둔다 → 다시 설정하면 sync가 새로 저장.
  async function forget() {
    const s = local().saved;
    _lastKey = null;
    if (!s || !s.subId) return;
    setLocal({ saved: null });
    try { if (window.Groups && Groups.deletePushSub) await Groups.deletePushSub(s.subId); } catch (e) {}
  }

  // 알림 끄기 (설정)
  async function disable() {
    setLocal({ off: true });
    await forget();
    try {
      if (!supported()) return;
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    } catch (e) {}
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
    dismiss(which) { setLocal(which === 'ios' ? { iosDismissed: true } : { dismissed: true }); },
  };
})();
