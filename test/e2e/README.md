# e2e 테스트

| 명령 | 내용 |
|---|---|
| `npm test` | 순수 로직·데이터 단위 테스트 (`test/*.test.js`) |
| `npm run test:rules` | Firestore 에뮬레이터: 보안 규칙 + `groups.js` 저장·동기화 (Java 21 + firebase-tools 필요) |
| `node test/e2e/run.js [기기]` | 7개 환경 사용 시나리오 (모의 백엔드). 기기: `iphone` `iphoneSE` `android` `galaxyS` `pcChrome` `pcEdge` `macSafari`, 묶음 `mobile` `pc` |
| `node test/e2e/midnight.js` | 자정 넘김 시나리오 (Android·iPhone) |
| `node test/e2e/push.js` | 아침·저녁 알림 앱 쪽 시나리오 (가짜 알림 API) + 실제 `sw.js` 등록 확인 |
| `node test/e2e/solo-sync.js` | 혼자 모드 읽음 체크가 다른 기기의 기록을 지우지 않는지 (프로필이 늦게 오는 경우 포함) |
| `node test/e2e/perf.js` | 열림 시간 측정: 4배 느린 CPU, LTE·느린 망, 처음 열기·다시 열기. 5초를 넘으면 실패 |

- `run.js`는 로컬 서버(127.0.0.1:8765)를 직접 띄우고, Firebase 스크립트와 `groups.js`를 `mock-firebase.js`·`mock-groups.js`로 바꿔 끼운다. 실제 서버에는 아무것도 쓰지 않는다.
- Windows용 Playwright WebKit은 터치 탭에서 click을 합성하지 않아(실기기 iOS는 합성), WebKit·PC는 `click`으로 조작한다.
- 결과 `test/e2e/results.json`, 스크린샷 `test/e2e/shots/` (gitignore).
- 시나리오 추가: `scenarios-memorize.js`가 있으면 조 모드 단계 뒤에 실행된다.
- PC 시나리오는 설치된 Chrome(`channel: chrome`)·Edge(`channel: msedge`)를 쓴다.
- `perf.js`는 Firebase SDK를 실제 주소에서 받아 실행하지만 로그인된 사용자는 `mock-groups.js`로 흉내 낸다. 인증 복원·Firestore 연결 시간과 실제 푸시 수신은 실기기에서 확인해야 한다.
- 배포된 사이트를 대상으로 돌리기: `E2E_BASE=https://yongmiraen.github.io/bible-reading180/ node test/e2e/run.js` (`midnight.js`, `solo-sync.js`도 같다). 파일은 배포된 것을 받고, Firebase와 `groups.js`를 모의로 바꿔 끼우고 문의 보내기(Formspree)도 막으므로, 실제 데이터를 읽거나 쓰지 않고 실제 문의도 나가지 않는다.
