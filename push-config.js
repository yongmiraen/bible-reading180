// 웹 푸시 공개 키 (공개되어도 되는 값). 짝이 되는 개인 키는 GitHub 비밀값 VAPID_PRIVATE_KEY에만 둔다.
// 키를 바꾸면 모든 기기가 다시 구독해야 한다(앱이 열릴 때 자동으로 다시 구독).
window.PUSH_CONFIG = { vapidPublicKey: 'BMmWH4384awIloxgCmxFO_6ajOQJAUkxRX5wNh5JeNHgSsmpTMH3bn4ohPbH8SQxVqhrdieNnEgooJTmuRy0xZg' };
