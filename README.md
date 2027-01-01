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

**정각에 맞춰 보낸다.** `scripts/send-reminders.js`가 GitHub Actions에서 돌면서:

- 정각 30분 전 안쪽에 시작된 실행은 정각까지 기다렸다가, 정각이 되는 순간(0분 0초) 보낸다. 정각보다 일찍 보내지 않는다.
- 정각을 지나서 시작된 실행은 아직 못 받은 기기에 바로 보낸다(정한 시각 3시간 뒤까지, 자정 전까지).
- 휴대폰이 절전 상태여도 미루지 않도록 "긴급" 표시로 보낸다.

실행을 깨우는 것은 GitHub 예약(하루 종일 20분마다)이다. **GitHub 예약은 제때 돌지 않는다** — 보통 몇 분, 심하면 몇 시간 늦고, 아예 빠지기도 한다(2027-01-01에 4시간 반 늦은 것을 확인). 20분마다 돌리므로 고르게 밀려 오는 한 정각 전 30분 안에 하나는 걸리지만, GitHub이 한동안 아예 돌리지 않으면 그 정각은 놓치고 늦게 간다. 정각에 갈 가능성을 높이려면 아래 "정각을 확실히 하기"를 설정한다(그래도 보장은 아니다). 설계: `docs/superpowers/specs/2026-12-31-push-reminders-design.md`.

처음 한 번 해야 하는 일 (순서대로):

1. Firestore 규칙 게시 — `FIRESTORE_RULES.md`의 규칙을 Firebase 콘솔에 붙여넣거나 `firebase deploy --only firestore:rules`. **앱 배포보다 먼저.** 게시 전에는 알림을 켜도 설정에 "알림 연결을 마치지 못했어요"가 나온다.
2. 서비스 계정 키 — Google Cloud 콘솔 > IAM 및 관리자 > 서비스 계정에서 프로젝트 `biblereading-180days`에 계정을 새로 만들고 역할은 "Cloud Datastore 사용자" 하나만 준다. 그 계정의 키 탭에서 JSON 키를 만든다.
3. GitHub 저장소 > Settings > Secrets and variables > Actions에 비밀값 2개 등록
   - `FIREBASE_SERVICE_ACCOUNT`: 2번에서 받은 JSON 파일 내용 전체
   - `VAPID_PRIVATE_KEY`: 푸시 서명용 개인 키 (공개 키는 `push-config.js`에 있다. 짝이 맞아야 한다)
4. Actions > "아침·저녁 알림" > Run workflow에서 연습 실행(`dry_run` 켬)으로 건수를 확인하고, 그다음 `dry_run`을 끄고 실제로 보내 본다. **`am`·`pm`은 혼자만 시험하는 것이 아니다**: 시각과 상관없이, 그 시간대를 켜 두었고 남은 일이 있는 모든 사용자에게 실제 알림이 가고 오늘 그 시간대는 보낸 것으로 기록된다. `auto`는 지금 시각이 된 기기에만 보낸다.

비밀값을 등록하기 전에는 예약 실행이 주의만 남기고 아무것도 보내지 않는다. 키 파일과 개인 키는 저장소에 넣지 않는다. 실행 기록은 공개되므로 스크립트는 건수만 출력한다. 실행 기록에는 "정각 07:00 기준: 0.1초 뒤에 보내기 시작"처럼 얼마나 정각에 맞았는지가 남는다.

### 정각을 확실히 하기 (선택, 10분쯤 걸림)

다른 앱들이 정각에 알림을 보내는 방법은 둘이다. 휴대폰에 설치하는 앱은 휴대폰 안에 알람을 걸어 두고(웹앱은 이것을 할 수 없다), 서버에서 보내는 앱은 제시간에 도는 예약 서비스를 쓴다. 이 앱은 무료로 쓰는 GitHub 예약이 제시간에 돌지 않는 것이 문제이므로, **제시간에 도는 바깥 예약 서비스가 정각 5분 전에 GitHub 실행을 깨우게** 하면 된다. 깨어난 실행이 정각까지 기다렸다가 보낸다. (무료 예약 서비스 [cron-job.org](https://cron-job.org)는 요청한 시각의 몇 초 안에 실행된다고 알려져 있다.)

1. GitHub에서 토큰 만들기 — 계정 Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token. Repository access는 "Only select repositories"에서 이 저장소만, Permissions는 Repository permissions의 **Actions: Read and write** 하나만 준다. 만든 토큰(`github_pat_…`)을 복사해 둔다. 만료일이 지나면 다시 만들어 3번의 값을 바꿔야 한다(그사이에는 위의 GitHub 예약만으로 돈다).
2. cron-job.org에 가입하고 Create cronjob.
   - URL: `https://api.github.com/repos/yongmiraen/bible-reading180/actions/workflows/push-reminders.yml/dispatches`
   - Schedule: 시간대 Asia/Seoul, 분 `55`, 시 `4,5,6,7,8,9,10,16,17,18,19,20,21` (= 5~11시와 17~22시 정각의 5분 전)
3. 같은 화면의 Advanced에서
   - Request method: `POST`
   - Headers: `Authorization: Bearer <1번의 토큰>`, `Accept: application/vnd.github+json`, `Content-Type: application/json`
   - Request body: `{"ref":"main","inputs":{"slot":"auto","dry_run":"false"}}` — `slot`과 `dry_run`을 꼭 적는다(빼면 연습 실행이 된다).
4. 처음에는 Request body의 `"dry_run":"false"`를 `"true"`로 바꿔 두고 "Test run"을 누른다(연습 실행 — 아무에게도 보내지 않는다). 응답이 `204`(또는 `200`)이고 GitHub의 Actions 탭에 새 실행이 생겼으면 `"false"`로 되돌려 저장한다. `"false"`인 채로 Test run을 누르면 그 순간 실제 알림이 나갈 수 있다.
5. (선택) GitHub 저장소 > Settings > Secrets and variables > Actions > Variables에 `WAIT_MAX_MIN` = `6`을 만든다. 정각 6분 전 안쪽에 시작된 실행만 기다리게 되어, GitHub 예약으로 깨어난 실행이 오래 기다리는 일이 없어진다.

토큰은 cron-job.org에만 넣는다. 이 토큰은 이 저장소의 Actions를 다룰 수 있다(실행·취소·워크플로 켜고 끄기). 코드를 고치거나 비밀값을 읽을 수는 없다. Firebase 키나 푸시 개인 키는 바깥 서비스에 주지 않는다. 바깥 예약 서비스도 제시간 실행을 보장하지는 않으며, 그때는 GitHub 예약이 예비로 돈다.

알림이 늦게 오는 휴대폰은 절전 설정 때문일 수 있다. 갤럭시: 설정 > 애플리케이션 > Chrome(홈 화면에 추가한 앱이면 그 앱) > 배터리 > "제한 없음".

## 테스트

`npm install` 후 `npm test`(단위), `npm run test:rules`(Firestore 에뮬레이터 — Java 21과 Firebase CLI(`npm i -g firebase-tools`)를 따로 설치해야 한다), `npm run test:e2e`(7개 환경 + 자정 + 알림 + 혼자 모드 동기화), `npm run test:perf`(휴대폰 조건 열림 시간, 목표 5초). 자세한 내용은 `test/e2e/README.md`.

## 데이터 출처

- 성경 본문: 개역개정·새번역·NIV·ESV
- 통독 일정: 180일 통독 스케쥴.pdf (365일 일정은 `schedule-data-365.js`)
- 암송 구절: 사랑의교회 성경암송 72구절·네비게이토
- 드라마바이블: 공동체성경읽기(PRS) YouTube 영상
