# 성경 통독 180일

조원들과 함께하는 180일 성경 통독 웹앱.

## 사용법

- 배포 URL: https://yongmiraen.github.io/bible-reading180/
- 핸드폰 브라우저에서 열고 "홈 화면에 추가" → 앱처럼 사용
- 시작일을 입력하면 매일 그 날의 본문이 자동으로 표시됨
- 조원이 바뀌면 설정 → 전체 초기화 후 새로 시작

## 구성

- `index.html` — 앱 본체
- `app.js` — 로직
- `schedule-data.js` — 180일 통독 일정 (PDF에서 추출)
- `bible/meta.js` — 책 순서, 장별 마지막 절, 암송 72구절 본문 (작음, 첫 화면에 로드)
- `bible/<번역>/<NN>.js` — 책 한 권씩 (GAE·SAENEW·NIV·ESV × 66권). 그날 볼 책만 받는다
- `bible/GAE.js` 등 번역본 통째 파일 — 앱은 받지 않는다. 테스트와 생성 스크립트가 쓴다
- `bible-data.js` — 원본 (4개 번역 통합). 수정 후 `node scripts/split-bible-data.js`로 `bible/` 재생성
- `sw.js`, `push.js`, `push-config.js` — 아침·저녁 알림 (서비스 워커는 알림 전용, 캐시 없음)
- `lib/reminder-logic.js`, `scripts/send-reminders.js`, `.github/workflows/push-reminders.yml` — 알림 보내는 쪽 (GitHub 예약 실행)
- `memorize.js` — 성경암송 72구절 화면 (이번 주·전체 72·조원 현황·연습·복습)
- `memorize-data.js` — 72구절 목록·분할 (생성물: `node scripts/build-memorize-data.js`, 원자료 `scripts/amsong72-source.json`, 출처: 사랑의교회 성경암송 72구절·네비게이토)
- `lib/memorize-logic.js` — 주차·정규화·힌트·복습 계산 (브라우저·node 공용)
- `firestore.rules` / `FIRESTORE_RULES.md` — 보안 규칙 (콘솔에 붙여넣어 게시. **앱보다 먼저**)

## 아침·저녁 알림

한국 시간 아침 7시쯤, 저녁 9시쯤에 GitHub 예약 실행이 `scripts/send-reminders.js`를 돌린다. 알림을 켠 기기 가운데 오늘 분량을 안 읽었거나 이번 주 암송이 남은 기기에만 보낸다. 설계: `docs/superpowers/specs/2026-12-31-push-reminders-design.md`.

처음 한 번 해야 하는 일 (순서대로):

1. Firestore 규칙 게시 — `FIRESTORE_RULES.md`의 규칙을 Firebase 콘솔에 붙여넣는다. **앱 배포보다 먼저.**
2. 서비스 계정 키 — Google Cloud 콘솔 > IAM 및 관리자 > 서비스 계정에서 프로젝트 `biblereading-180days`에 계정을 새로 만들고 역할은 "Cloud Datastore 사용자" 하나만 준다. 그 계정의 키 탭에서 JSON 키를 만든다.
3. GitHub 저장소 > Settings > Secrets and variables > Actions에 비밀값 2개 등록
   - `FIREBASE_SERVICE_ACCOUNT`: 2번에서 받은 JSON 파일 내용 전체
   - `VAPID_PRIVATE_KEY`: 푸시 서명용 개인 키 (공개 키는 `push-config.js`에 있다. 짝이 맞아야 한다)
4. 배포 후 Actions > "아침·저녁 알림" > Run workflow에서 연습 실행(`dry_run` 켬)으로 건수를 확인하고, 그다음 `dry_run`을 끄고 실제로 보내 본다.

키 파일과 개인 키는 저장소에 넣지 않는다. 실행 기록은 공개되므로 스크립트는 건수만 출력한다.

## 테스트

`npm install` 후 `npm test`(단위), `npm run test:rules`(Firestore 에뮬레이터, Java 21 필요), `npm run test:e2e`(7개 환경 + 자정 + 알림), `npm run test:perf`(휴대폰 조건 열림 시간, 목표 5초). 자세한 내용은 `test/e2e/README.md`.
- `manifest.json` / `icon.svg` — PWA 설정

## 데이터 출처

- 성경 본문: 개역개정 (bible.json)
- 통독 일정: 180일 통독 스케쥴.pdf
