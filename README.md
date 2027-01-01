# 성경 통독

조원들과 함께, 또는 혼자 하는 성경 통독 웹앱. 180일·365일 통독, 성경암송 72구절, 조 기도제목, 아침·저녁 알림.

## 사용법

- 배포 URL: https://yongmiraen.github.io/bible-reading180/
- 핸드폰 브라우저에서 열고 "홈 화면에 추가" → 앱처럼 사용 (아이폰은 홈 화면에 추가해야 알림을 받을 수 있다)
- Google 계정으로 로그인해야 쓸 수 있다. 같은 계정으로 PC·휴대폰 어디서든 진도가 이어진다
- 처음에 통독 기간(180일·365일)과 혼자·조를 고른다. 조는 만든 사람이 초대 링크를 나눠 준다
- 시작일을 정하면 매일 그 날의 본문이 자동으로 표시된다
- 설정에서 알림 켜기·끄기와 아침·저녁 알림 시각, 통독 기간 변경, 전체 초기화를 할 수 있다. 시작일은 혼자 모드에서만 바꿀 수 있다(조는 조를 만들 때 정한 날짜) (혼자 모드의 암송 시작일은 암송 화면의 "이번 주"에서)

## 구성

빌드 과정이 없다. 파일을 그대로 GitHub Pages가 내보낸다(`main`에 올라가면 배포).

**배포는 `npm run deploy`로만 한다(`main`을 직접 push하지 않는다).** 테스트 → Firestore 보안 규칙 게시 → `main` 올리기를 차례로 하고, 앞 단계가 실패하면 멈춘다. 규칙이 게시되지 않은 채 앱만 올라가면 앱의 저장이 서버에서 거부되기 때문이다. `npm run deploy -- --check`는 확인만 한다.

앱

- `index.html` — 화면 틀과 스타일, 시작할 때 오늘 볼 책을 먼저 받는 짧은 스크립트
- `app.js` — 화면과 동작 전체 (통독, 조, 기도제목, 형광펜·메모, 설정)
- `memorize.js` — 성경암송 72구절 화면 (이번 주·전체 72·조원 현황·연습·복습)
- `groups.js` — Firebase 로그인과 Firestore 읽기·쓰기 (조, 조원, 기도제목, 프로필, 알림 구독)
- `lib/state-logic.js`, `lib/memorize-logic.js` — 화면과 무관한 계산 (브라우저·node 공용)
- `push.js`, `sw.js`, `push-config.js` — 아침·저녁 알림 (서비스 워커는 알림 전용, 캐시 없음)
- `firebase-config.js` — Firebase 프로젝트 설정(공개 값)
- `manifest.json`, `icon*.png`, `icon.svg` — 홈 화면 앱 설정과 아이콘

데이터

- `schedule-data.js`, `schedule-data-365.js` — 180일·365일 통독 일정
- `bible/meta.js` — 책 순서, 장별 마지막 절, 암송 72구절 본문 (작음, 첫 화면에 로드)
- `bible/<번역>/<NN>.js` — 책 한 권씩 (GAE·SAENEW·NIV·ESV × 66권). 그날 볼 책만 받는다
- `bible/GAE.js` 등 번역본 통째 파일 — 앱은 받지 않는다. 테스트와 생성 스크립트가 쓴다
- `bible-data.js` — 원본 (4개 번역 통합). 수정 후 `node scripts/split-bible-data.js`로 `bible/` 재생성
- `memorize-data.js` — 72구절 목록·분할 (생성물: `node scripts/build-memorize-data.js`, 원자료 `scripts/amsong72-source.json`)
- `drama-bible.js` — 장별 드라마바이블 영상 ID

알림 보내는 쪽 (GitHub 예약 실행)

- `.github/workflows/push-reminders.yml` — 예약과 수동 실행
- `scripts/send-reminders.js` — 구독 문서를 읽어 보낼 기기를 고르고 보낸다
- `lib/reminder-logic.js` — 무엇이 남았는지, 지금이 그 기기의 알림 시각인지, 문구

보안 규칙

- `firestore.rules` / `FIRESTORE_RULES.md` — 같은 내용. 규칙이 바뀌면 **앱보다 먼저** 게시한다
- `firebase.json`, `.firebaserc` — 규칙 게시(`firebase deploy --only firestore:rules`)와 에뮬레이터 설정

## 아침·저녁 알림

알림을 켠 기기 가운데 오늘 분량을 안 읽었거나 이번 주 암송이 남은 기기에만 보낸다. 알림 시각은 기기마다 설정에서 고른다(아침 5~11시, 저녁 5~10시, 한 시간 단위, 기본 아침 7시·저녁 9시, 시간대별로 "받지 않음" 가능).

GitHub 예약 실행이 아침·저녁 시간대에 30분마다 `scripts/send-reminders.js`를 돌려 "지금 시각이 된 기기"에 보낸다. 정한 시각 15분 전부터 올 수 있고, 예약 실행은 10~20분쯤 늦을 수 있다. 실행이 빠진 날은 뒤의 실행이 챙겨서 최대 3시간(자정 전까지) 늦게 올 수 있다. 설계: `docs/superpowers/specs/2026-12-31-push-reminders-design.md`.

처음 한 번 해야 하는 일 (순서대로):

1. Firestore 규칙 게시 — `FIRESTORE_RULES.md`의 규칙을 Firebase 콘솔에 붙여넣거나 `firebase deploy --only firestore:rules`. **앱 배포보다 먼저.** 게시 전에는 알림을 켜도 설정에 "알림 연결을 마치지 못했어요"가 나온다.
2. 서비스 계정 키 — Google Cloud 콘솔 > IAM 및 관리자 > 서비스 계정에서 프로젝트 `biblereading-180days`에 계정을 새로 만들고 역할은 "Cloud Datastore 사용자" 하나만 준다. 그 계정의 키 탭에서 JSON 키를 만든다.
3. GitHub 저장소 > Settings > Secrets and variables > Actions에 비밀값 2개 등록
   - `FIREBASE_SERVICE_ACCOUNT`: 2번에서 받은 JSON 파일 내용 전체
   - `VAPID_PRIVATE_KEY`: 푸시 서명용 개인 키 (공개 키는 `push-config.js`에 있다. 짝이 맞아야 한다)
4. Actions > "아침·저녁 알림" > Run workflow에서 연습 실행(`dry_run` 켬)으로 건수를 확인하고, 그다음 `dry_run`을 끄고 실제로 보내 본다. **`am`·`pm`은 혼자만 시험하는 것이 아니다**: 시각과 상관없이, 그 시간대를 켜 두었고 남은 일이 있는 모든 사용자에게 실제 알림이 가고 오늘 그 시간대는 보낸 것으로 기록된다. `auto`는 지금 시각이 된 기기에만 보낸다.

비밀값을 등록하기 전에는 예약 실행이 주의만 남기고 아무것도 보내지 않는다. 키 파일과 개인 키는 저장소에 넣지 않는다. 실행 기록은 공개되므로 스크립트는 건수만 출력한다.

## 테스트

`npm install` 후 `npm test`(단위), `npm run test:rules`(Firestore 에뮬레이터 — Java 21과 Firebase CLI(`npm i -g firebase-tools`)를 따로 설치해야 한다), `npm run test:e2e`(7개 환경 + 자정 + 알림 + 혼자 모드 동기화), `npm run test:perf`(휴대폰 조건 열림 시간, 목표 5초). 자세한 내용은 `test/e2e/README.md`.

## 데이터 출처

- 성경 본문: 개역개정·새번역·NIV·ESV
- 통독 일정: 180일 통독 스케쥴.pdf (365일 일정은 `schedule-data-365.js`)
- 암송 구절: 사랑의교회 성경암송 72구절·네비게이토
- 드라마바이블: 공동체성경읽기(PRS) YouTube 영상
