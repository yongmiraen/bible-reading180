# Firestore Security Rules

> **2026-11 성경암송 72구절 기능**: 조원 문서의 `memorized`(외운 구절 사본)와 조의 `memoStart`(암송 시작일)를 허용하도록 바뀌었습니다.
> **앱을 배포하기 전에 반드시 아래 규칙을 먼저 게시(Publish)** 하세요. 앱이 먼저 배포되면 조 만들기·참가·암송 저장이 거부됩니다.
> 규칙 테스트: `npm run test:rules` (또는 `firebase emulators:exec --project demo-memorize --only firestore "node --test --test-concurrency=1 test/rules/firestore-rules.test.js test/rules/push-subs-rules.test.js"`)
>
> **2026-12 아침·저녁 알림 기능**: 알림 구독 문서 `pushSubs/{subId}` 블록이 추가되었습니다. **알림 기능이 들어간 앱을 배포하기 전에 아래 규칙을 먼저 게시**하세요. 먼저 게시하지 않으면 알림 켜기(구독 저장)가 거부됩니다.
> - 기기(브라우저)마다 문서 1개이고, 문서 ID는 구독 주소(endpoint)의 SHA-256 값(16진 소문자 64자)입니다.
> - Google로 로그인한 계정만 만들고 고칠 수 있습니다(익명·다른 로그인 방식 불가). 앱이 쓸 수 있는 필드는 `uid`, `mode`, `groupId`, `endpoint`, `keys`, `updatedAt`, `amHour`, `pmHour`뿐이고, 보냄 표시(`lastSentAm`, `lastSentPm`)와 보내는 중 표시(`sendingAm`, `sendingPm`)는 보내는 스크립트(GitHub 예약 실행, 관리자 권한)만 씁니다.
> - 고치기와 지우기는 문서의 `uid`가 본인일 때만 됩니다(다른 계정의 구독을 가져올 수 없음). 같은 기기에서 계정을 바꾸면 전 계정이 로그아웃할 때 문서를 지우고, 남아 있으면 앱이 구독을 새로 받아 새 문서를 만듭니다. 읽기는 앱에서 모두 불가입니다.

> - 2027-01 알림 시각 고르기: `amHour`(5~11)·`pmHour`(17~22)는 정수이거나 `null`(그 시간대는 받지 않음)이어야 합니다. 이 규칙이 게시되기 전에는 앱에서 알림을 켜도 "알림 연결을 마치지 못했어요"가 나옵니다(이 안내의 대표적인 원인이지만, 인터넷 끊김 등 다른 저장 실패에도 같은 안내가 나옵니다).
> - 2026-12 기도제목·댓글: 새 문서의 ID는 영문·숫자·`_`·`-` 64자 이하여야 합니다(자동 생성 ID는 모두 해당).

게시 방법 (둘 중 하나):

- Firebase Console > Firestore Database > Rules 에 아래 내용을 붙여넣고 Publish 합니다.
- 또는 이 저장소에서 `firebase deploy --only firestore:rules` (`firebase.json`이 `firestore.rules`를 가리킵니다. 아래 내용과 `firestore.rules`는 같습니다).

```js
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    function signedIn() {
      return request.auth != null;
    }

    function isGroupOwner(groupId) {
      return signedIn()
        && get(/databases/$(database)/documents/groups/$(groupId)).data.owner == request.auth.uid;
    }

    function isGroupMember(groupId) {
      return signedIn()
        && exists(/databases/$(database)/documents/groups/$(groupId)/members/$(request.auth.uid));
    }

    function validGroupCreate() {
      return request.resource.data.keys().hasOnly(['name', 'startDate', 'owner', 'createdAt'])
        && request.resource.data.owner == request.auth.uid
        && request.resource.data.name is string
        && request.resource.data.name.size() > 0
        && request.resource.data.name.size() <= 40
        && request.resource.data.startDate is string
        && request.resource.data.startDate.matches('^\\d{4}-\\d{2}-\\d{2}$')
        && request.resource.data.createdAt == request.time;
    }

    function validMemberData() {
      return request.resource.data.displayName is string
        && request.resource.data.displayName.size() > 0
        && request.resource.data.displayName.size() <= 20
        && request.resource.data.readDays is map
        && validMemorized();
    }

    // 성경암송 72구절: 외운 구절 사본 (선택 필드). 원본은 users/{uid}.memorized
    function validMemorized() {
      return !('memorized' in request.resource.data)
        || (request.resource.data.memorized is map && request.resource.data.memorized.size() <= 72);
    }

    // 조 암송 시작일 (선택 필드, 조장만)
    function validMemoStart() {
      return !('memoStart' in request.resource.data)
        || (request.resource.data.memoStart is string
            && request.resource.data.memoStart.matches('^\\d{4}-\\d{2}-\\d{2}$'));
    }

    function isPrayerOwner(groupId, prayerId) {
      return signedIn()
        && get(/databases/$(database)/documents/groups/$(groupId)/prayers/$(prayerId)).data.authorUid == request.auth.uid;
    }

    // 아침·저녁 알림 구독 — 기기(브라우저)마다 문서 1개. 문서 ID = endpoint의 SHA-256(16진 소문자 64자)
    // Google로 로그인한 계정만 쓸 수 있다. lastSentAm·lastSentPm(보냄 표시)과 sendingAm·sendingPm(보내는 중 표시)은
    // 보내는 스크립트(관리자 권한)만 쓴다. 스크립트가 쓰는 pushLeases 컬렉션은 규칙이 없어 앱에서는 읽고 쓸 수 없다.
    function validPushSub(subId) {
      let d = request.resource.data;
      return signedIn()
        && request.auth.token.firebase.sign_in_provider == 'google.com'
        && d.uid == request.auth.uid
        && d.mode in ['solo', 'group']
        && (d.groupId == null || (d.groupId is string && d.groupId.size() > 0 && d.groupId.size() <= 40))
        && d.endpoint is string
        && d.endpoint.size() <= 2048
        && d.endpoint.matches('^https://.+')
        && d['keys'] is map
        && d['keys'].keys().hasOnly(['p256dh', 'auth'])
        && d['keys'].p256dh is string
        && d['keys'].p256dh.size() > 0
        && d['keys'].p256dh.size() <= 200
        && d['keys'].auth is string
        && d['keys'].auth.size() > 0
        && d['keys'].auth.size() <= 100
        && d.updatedAt == request.time
        // 알림 시각(한국 시각의 "시"). 없으면 기본값(아침 7시·저녁 21시), null이면 그 시간대는 받지 않음
        && (!('amHour' in d) || d.amHour == null || (d.amHour is int && d.amHour >= 5 && d.amHour <= 11))
        && (!('pmHour' in d) || d.pmHour == null || (d.pmHour is int && d.pmHour >= 17 && d.pmHour <= 22))
        // toHexString()은 대문자를 돌려준다 → lower()로 맞춰 문서 ID는 소문자 16진으로 고정
        && subId == hashing.sha256(d.endpoint).toHexString().lower();
    }

    match /users/{userId} {
      allow read, write: if signedIn() && request.auth.uid == userId;
    }

    match /pushSubs/{subId} {
      // 앱에서는 읽을 수 없다 (보내는 스크립트는 관리자 권한이라 규칙과 무관)
      allow get, list: if false;

      allow create: if validPushSub(subId)
        && request.resource.data.keys().hasOnly(['uid', 'mode', 'groupId', 'endpoint', 'keys', 'updatedAt', 'amHour', 'pmHour']);

      // 본인 문서만 고칠 수 있다. 같은 기기에서 계정을 바꾼 경우: 전 계정이 로그아웃할 때 문서를 지우고,
      // 지우지 못해 남아 있으면 앱이 구독을 새로 받아 새 문서를 만든다(push.js).
      // 앱 몫의 필드만 바꿀 수 있어서 스크립트가 쓴 표시(lastSentAm·lastSentPm·sendingAm·sendingPm)는 그대로 남는다 (앱은 merge로 쓴다).
      allow update: if validPushSub(subId)
        && resource.data.uid == request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['uid', 'mode', 'groupId', 'endpoint', 'keys', 'updatedAt', 'amHour', 'pmHour']);

      allow delete: if signedIn() && resource.data.uid == request.auth.uid;
    }

    match /groups/{groupId} {
      allow get: if signedIn();
      allow list: if false;

      allow create: if signedIn() && validGroupCreate();

      allow update: if isGroupOwner(groupId)
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['name', 'startDate', 'memoStart'])
        && request.resource.data.name is string
        && request.resource.data.name.size() > 0
        && request.resource.data.name.size() <= 40
        && request.resource.data.startDate is string
        && request.resource.data.startDate.matches('^\\d{4}-\\d{2}-\\d{2}$')
        && validMemoStart();

      allow delete: if isGroupOwner(groupId);

      match /members/{userId} {
        // 참가(join) 시 본인 문서 존재 확인을 위해, 본인 문서는 조원이 아니어도 읽기 허용.
        // 목록(list)과 타인 문서 조회는 조원만 가능.
        allow get: if signedIn() && (request.auth.uid == userId || isGroupMember(groupId));
        allow list: if isGroupMember(groupId);

        allow create: if signedIn()
          && request.auth.uid == userId
          && exists(/databases/$(database)/documents/groups/$(groupId))
          && request.resource.data.keys().hasOnly(['displayName', 'plan', 'readDays', 'memorized', 'joinedAt', 'updatedAt'])
          && validMemberData()
          && request.resource.data.joinedAt == request.time
          && request.resource.data.updatedAt == request.time;

        allow update: if signedIn()
          && request.auth.uid == userId
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['displayName', 'plan', 'readDays', 'memorized', 'updatedAt'])
          && validMemberData()
          && request.resource.data.updatedAt == request.time;

        allow delete: if signedIn()
          && (request.auth.uid == userId || isGroupOwner(groupId));
      }

      match /prayers/{prayerId} {
        allow get, list: if isGroupMember(groupId);

        allow create: if isGroupMember(groupId)
          && prayerId.matches('^[A-Za-z0-9_-]{1,64}$') // 문서 ID가 화면의 HTML에 들어가므로 안전한 글자만
          && request.resource.data.authorUid == request.auth.uid
          && request.resource.data.keys().hasOnly(['authorUid', 'authorName', 'text', 'createdAt', 'updatedAt'])
          && request.resource.data.text is string
          && request.resource.data.text.size() > 0
          && request.resource.data.text.size() <= 1000
          && request.resource.data.authorName is string
          && request.resource.data.authorName.size() <= 20
          && request.resource.data.createdAt == request.time
          && request.resource.data.updatedAt == request.time;

        allow update: if isGroupMember(groupId)
          && (resource.data.authorUid == request.auth.uid || isGroupOwner(groupId))
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['text', 'updatedAt'])
          && request.resource.data.text is string
          && request.resource.data.text.size() > 0
          && request.resource.data.text.size() <= 1000
          && request.resource.data.updatedAt == request.time;

        allow delete: if isGroupMember(groupId)
          && (resource.data.authorUid == request.auth.uid || isGroupOwner(groupId));

        match /comments/{commentId} {
          allow get, list: if isGroupMember(groupId);

          allow create: if isGroupMember(groupId)
            && commentId.matches('^[A-Za-z0-9_-]{1,64}$')
            && request.resource.data.authorUid == request.auth.uid
            && request.resource.data.keys().hasOnly(['authorUid', 'authorName', 'text', 'createdAt'])
            && request.resource.data.text is string
            && request.resource.data.text.size() > 0
            && request.resource.data.text.size() <= 500
            && request.resource.data.authorName is string
            && request.resource.data.authorName.size() <= 20
            && request.resource.data.createdAt == request.time;

          allow delete: if isGroupMember(groupId)
            && (resource.data.authorUid == request.auth.uid
                || isPrayerOwner(groupId, prayerId)
                || isGroupOwner(groupId));
        }
      }
    }
  }
}
```
