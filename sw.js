// 서비스 워커 — 아침·저녁 알림 전용.
// 일부러 fetch 처리와 캐시를 넣지 않았다: 앱 파일이 예전 버전으로 보이는 일이 없게 한다.
// 푸시 내용(scripts/send-reminders.js가 보냄): JSON { title, body, url, tag, id }

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// 앱 범위 안의 주소만 연다 (그 밖의 값이 오면 앱 첫 화면)
function safeUrl(u) {
  const scope = self.registration.scope;
  try {
    const abs = new URL(typeof u === 'string' && u ? u : './', scope).href;
    return abs.startsWith(scope) ? abs : scope;
  } catch (e) { return scope; }
}

// 같은 알림이 한 번 더 온 경우인지(예비 실행 등): 화면에 남아 있는 알림과 보낸 쪽 표시(id)가 같으면 true
async function alreadyShown(tag, id) {
  try {
    if (!id || !self.registration.getNotifications) return false;
    const list = await self.registration.getNotifications({ tag });
    return list.some(n => n.data && n.data.id === id);
  } catch (e) { return false; }
}

self.addEventListener('push', event => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) {}
  const title = typeof d.title === 'string' && d.title ? d.title : '성경 통독';
  const body = typeof d.body === 'string' && d.body ? d.body : '오늘 말씀을 확인해 보세요';
  const tag = typeof d.tag === 'string' && d.tag ? d.tag.slice(0, 40) : 'reminder'; // 같은 태그는 새 알림이 앞의 것을 대신한다
  const id = typeof d.id === 'string' ? d.id.slice(0, 40) : '';
  // 받은 푸시는 반드시 알림으로 띄운다. 아이폰은 알림 없이 넘긴 푸시가 반복되면 구독을 끊는다.
  // 같은 알림이 다시 온 것이면 소리·진동 없이 바꿔 끼우기만 한다.
  event.waitUntil(alreadyShown(tag, id).then(dup => self.registration.showNotification(title.slice(0, 80), {
    body: body.slice(0, 200),
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag,
    renotify: !dup,
    lang: 'ko',
    data: { url: safeUrl(d.url), id },
  })));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = safeUrl(event.notification.data && event.notification.data.url);
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find(c => c.url.startsWith(self.registration.scope));
    if (open) {
      // 이미 열린 앱이 있으면 앞으로 가져오고, 어느 화면으로 갈지 알려준다 (app.js가 받음)
      try { await open.focus(); } catch (e) {}
      open.postMessage({ type: 'push-open', url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
