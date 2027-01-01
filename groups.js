// groups.js — Firebase 인증 + Firestore 그룹 관리
// 전역 window.Groups 로 노출. Firebase compat SDK 사용.

(function() {
  if (!window.firebase) {
    console.error('Firebase SDK not loaded');
    return;
  }
  if (!window.FIREBASE_CONFIG) {
    console.error('Firebase config not loaded');
    return;
  }

  firebase.initializeApp(window.FIREBASE_CONFIG);
  const auth = firebase.auth();
  const db = firebase.firestore();
  // 개발·테스트용: window.FIREBASE_EMULATOR = { auth: 'http://127.0.0.1:9099', firestore: '127.0.0.1:8080' }
  // 운영 페이지는 이 값을 정의하지 않는다.
  if (window.FIREBASE_EMULATOR) {
    const em = window.FIREBASE_EMULATOR;
    auth.useEmulator(em.auth);
    const [h, p] = em.firestore.split(':');
    db.useEmulator(h, +p);
  }
  // 광고 차단기 등으로 analytics 스크립트가 막혀도 앱(인증·동기화)은 동작해야 한다
  try { if (firebase.analytics) firebase.analytics(); } catch (e) { console.warn('analytics off', e); }

  // 오프라인 캐시 (best-effort, iOS Safari 호환을 위해 synchronizeTabs 제거)
  db.enablePersistence().catch(() => {});

  let currentUser = null;
  let groupUnsub = null;
  let membersUnsub = null;
  let authChangeCallbacks = [];

  // 인증 상태: 첫 번째 onAuthStateChanged 이벤트를 기다린 뒤
  // 저장된 사용자가 없으면 익명 로그인 (iOS Safari ITP 대응 포함)
  let _lastKnownGoodUser = null; // authReady 시점의 신뢰 가능한 사용자

  const authReadyPromise = new Promise((resolve, reject) => {
    let firstFired = false;
    auth.onAuthStateChanged(async (user) => {
      if (!firstFired) {
        firstFired = true;
        if (user) {
          currentUser = user;
          _lastKnownGoodUser = user;
          resolve(user);
        } else {
          try {
            const cred = await auth.signInAnonymously();
            currentUser = cred.user;
            _lastKnownGoodUser = cred.user;
            resolve(cred.user);
          } catch (e) {
            console.error('Anonymous sign-in failed:', e);
            reject(e);
          }
        }
      } else {
        // 후속 상태 변경
        const prevUid = currentUser ? currentUser.uid : null;
        const newUid = user ? user.uid : null;
        currentUser = user;
        if (user) _lastKnownGoodUser = user;
        if (newUid !== prevUid) {
          authChangeCallbacks.forEach(cb => cb(user, prevUid));
        }
      }
    });
  });

  function onAuthChange(cb) { authChangeCallbacks.push(cb); }

  function genCode(len = 6) {
    // 헷갈리는 글자 제외 (0/1/I/O)
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  async function ensureSignedIn() {
    await authReadyPromise;
    // currentUser가 null이면 iOS ITP 등으로 auth 상태가 날아간 것
    // _lastKnownGoodUser 또는 재로그인으로 복구
    if (!currentUser) {
      if (_lastKnownGoodUser && !_lastKnownGoodUser.isAnonymous) {
        // Google 로그인 사용자라면 세션 복구 불가 → 안내
        throw new Error('로그인 세션이 만료되었어요. 설정에서 Google 로그인을 다시 해주세요.');
      }
      // 익명 사용자: 재시도
      try {
        const cred = await auth.signInAnonymously();
        currentUser = cred.user;
        _lastKnownGoodUser = cred.user;
        return currentUser;
      } catch (e) {
        throw new Error('로그인 실패. 인터넷 연결 확인 후 다시 시도해주세요. (Safari 개인정보보호 탭이라면 일반 탭에서 열어주세요)');
      }
    }
    return currentUser;
  }

  async function createGroup({ name, startDate, displayName, plan, memorized }) {
    const user = await ensureSignedIn();
    let code;
    for (let i = 0; i < 10; i++) {
      code = genCode();
      const exists = await db.collection('groups').doc(code).get();
      if (!exists.exists) break;
      if (i === 9) throw new Error('초대 코드 생성에 실패했어요');
    }
    const now = firebase.firestore.FieldValue.serverTimestamp();
    await db.collection('groups').doc(code).set({
      name, startDate,
      owner: user.uid,
      createdAt: now
    });
    const memberData = {
      displayName,
      plan: plan || '180',
      readDays: {},
      joinedAt: now,
      updatedAt: now
    };
    // 서버 확인된 암송 원본이 있을 때만 사본을 함께 넣는다(없으면 맞춰 쓰기가 나중에 채움)
    if (memorized) memberData.memorized = memorized;
    await db.collection('groups').doc(code).collection('members').doc(user.uid).set(memberData);
    return code;
  }

  async function getGroup(code) {
    await ensureSignedIn();
    const snap = await db.collection('groups').doc(code).get();
    if (!snap.exists) return null;
    return snap.data();
  }

  async function joinGroup({ code, displayName, existingReadDays, plan, memorized }) {
    const user = await ensureSignedIn();
    const snap = await db.collection('groups').doc(code).get();
    if (!snap.exists) throw new Error('그룹을 찾을 수 없어요. 코드를 확인해주세요');
    const memberRef = db.collection('groups').doc(code).collection('members').doc(user.uid);
    const memberSnap = await memberRef.get();
    if (memberSnap.exists) {
      // 이미 조원(재참가·이름 변경): 이름과 plan만 갱신, 읽음·암송 기록은 그대로
      const patch = { displayName };
      if (plan) patch.plan = plan;
      await updateMyMember(code, patch);
    } else {
      const now = firebase.firestore.FieldValue.serverTimestamp();
      const memberData = {
        displayName,
        plan: plan || '180',
        readDays: existingReadDays || {},
        joinedAt: now,
        updatedAt: now
      };
      if (memorized) memberData.memorized = memorized;
      await memberRef.set(memberData);
    }
    return snap.data();
  }

  async function leaveGroup(code) {
    const user = await ensureSignedIn();
    await db.collection('groups').doc(code).collection('members').doc(user.uid).delete();
  }

  function subscribeGroup(code, onGroupData, onMembers) {
    unsubscribe();
    groupUnsub = db.collection('groups').doc(code).onSnapshot(
      snap => {
        // 오프라인 캐시에 아직 없는 것뿐일 수 있음 → 서버 확인 전엔 "조 삭제"로 보지 않는다
        if (!snap.exists && snap.metadata && snap.metadata.fromCache) return;
        onGroupData(snap.exists ? snap.data() : null);
      },
      err => console.error('group sub error:', err)
    );
    membersUnsub = db.collection('groups').doc(code).collection('members').onSnapshot(
      qs => {
        const members = [];
        qs.forEach(d => members.push({ uid: d.id, ...d.data() }));
        onMembers(members);
      },
      err => console.error('members sub error:', err)
    );
  }

  function unsubscribe() {
    if (groupUnsub) { groupUnsub(); groupUnsub = null; }
    if (membersUnsub) { membersUnsub(); membersUnsub = null; }
  }

  async function setReadDays(code, readDays) {
    const user = await ensureSignedIn();
    await db.collection('groups').doc(code).collection('members').doc(user.uid).update({
      readDays,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  }

  // 하루치 읽음만 갱신(체크) 또는 삭제(취소). 전체 맵을 덮어쓰지 않아 두 기기가 엇갈려도 서로의 체크를 지우지 않는다.
  async function setReadDay(code, day, read) {
    const user = await ensureSignedIn();
    const FV = firebase.firestore.FieldValue;
    await db.collection('groups').doc(code).collection('members').doc(user.uid).update(
      new firebase.firestore.FieldPath('readDays', String(day)), read ? true : FV.delete(),
      'updatedAt', FV.serverTimestamp()
    );
  }

  // 내 조원 문서의 여러 필드를 한 번에(원자적으로) 갱신 — 예: 플랜 변경 시 plan + readDays
  async function updateMyMember(code, patch) {
    const user = await ensureSignedIn();
    await db.collection('groups').doc(code).collection('members').doc(user.uid).update({
      ...patch,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  }

  async function updateGroupMeta(code, patch) {
    await ensureSignedIn();
    await db.collection('groups').doc(code).update(patch);
  }

  // === 기도제목 (조모드) ===
  function prayersCol(code) {
    return db.collection('groups').doc(code).collection('prayers');
  }

  function subscribePrayers(code, cb) {
    return prayersCol(code).orderBy('createdAt', 'desc').onSnapshot(
      qs => {
        const arr = [];
        qs.forEach(d => arr.push({ id: d.id, ...d.data() }));
        cb(arr);
      },
      err => console.error('prayers sub error:', err)
    );
  }

  async function addPrayer(code, text, authorName) {
    const user = await ensureSignedIn();
    const now = firebase.firestore.FieldValue.serverTimestamp();
    await prayersCol(code).add({
      authorUid: user.uid,
      authorName: authorName || '익명',
      text,
      createdAt: now,
      updatedAt: now
    });
  }

  async function editPrayer(code, prayerId, text) {
    await ensureSignedIn();
    await prayersCol(code).doc(prayerId).update({
      text,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  }

  async function deletePrayer(code, prayerId) {
    await ensureSignedIn();
    const ref = prayersCol(code).doc(prayerId);
    // 하위 댓글까지 batch 삭제
    const comments = await ref.collection('comments').get();
    const batch = db.batch();
    comments.forEach(c => batch.delete(c.ref));
    batch.delete(ref);
    await batch.commit();
  }

  function subscribeComments(code, prayerId, cb) {
    return prayersCol(code).doc(prayerId).collection('comments')
      .orderBy('createdAt', 'asc').onSnapshot(
        qs => {
          const arr = [];
          qs.forEach(d => arr.push({ id: d.id, ...d.data() }));
          cb(arr);
        },
        err => console.error('comments sub error:', err)
      );
  }

  async function addComment(code, prayerId, text, authorName) {
    const user = await ensureSignedIn();
    await prayersCol(code).doc(prayerId).collection('comments').add({
      authorUid: user.uid,
      authorName: authorName || '익명',
      text,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  }

  async function deleteComment(code, prayerId, commentId) {
    await ensureSignedIn();
    await prayersCol(code).doc(prayerId).collection('comments').doc(commentId).delete();
  }

  // 혼자 모드 클라우드 동기화
  function watchSoloData(uid, cb) {
    return db.collection('users').doc(uid).onSnapshot(
      snap => cb(snap.exists ? snap.data() : null),
      err => console.error('solo sync error:', err)
    );
  }

  async function saveSoloData(uid, data) {
    const ref = db.collection('users').doc(uid);
    const payload = { ...data, updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
    try {
      await ref.update(payload);
    } catch (e) {
      if (e.code === 'not-found') await ref.set(payload);
      else throw e;
    }
  }

  // 사용자 프로필(혼자 컨텍스트 + 조 포인터 + 메타) — users/{uid}
  // cb(data, meta): meta = { fromCache, hasPendingWrites } — 서버가 확인한 값인지 구별용(암송 사본 맞춰 쓰기)
  function watchProfile(uid, cb) {
    return db.collection('users').doc(uid).onSnapshot(
      { includeMetadataChanges: true },
      snap => cb(snap.exists ? snap.data() : null,
        { fromCache: !!snap.metadata.fromCache, hasPendingWrites: !!snap.metadata.hasPendingWrites }),
      err => console.error('profile sync error:', err)
    );
  }

  // === 성경암송: 외운 기록 원본(users/{uid}.memorized)은 여기서만 쓴다 ===
  // 체크: 해당 키만 병합(문서 없어도 동작). 해제: 해당 키만 삭제(문서 없으면 이미 해제된 것).
  async function setMemorized(uid, id, dateISO) {
    const ref = db.collection('users').doc(uid);
    const FV = firebase.firestore.FieldValue;
    try {
      if (dateISO) {
        await ref.set({ memorized: { [id]: dateISO }, updatedAt: FV.serverTimestamp() }, { merge: true });
      } else {
        await ref.update(new firebase.firestore.FieldPath('memorized', id), FV.delete(), 'updatedAt', FV.serverTimestamp());
      }
      return { ok: true };
    } catch (e) {
      if (!dateISO && e.code === 'not-found') return { ok: true };
      console.warn('setMemorized failed:', e.code || e);
      return { ok: false, code: e.code || 'unknown' };
    }
  }

  // 현재 조의 내 조원 문서 사본을 원본에 맞춘다 (서버 트랜잭션: 두 기기가 엇갈려도 최신 원본 기준)
  // 반환: 'updated' | 'same' | 'no-member' | 'not-current'
  async function reconcileMemorized(groupId, uid, validIds) {
    const L = window.MemorizeLogic;
    const userRef = db.collection('users').doc(uid);
    const memberRef = db.collection('groups').doc(groupId).collection('members').doc(uid);
    return db.runTransaction(async tx => {
      const [userSnap, memberSnap] = [await tx.get(userRef), await tx.get(memberRef)];
      if (!memberSnap.exists) return 'no-member';
      const profile = userSnap.exists ? userSnap.data() : {};
      // 서버 프로필의 현재 조가 이 조가 아니면(다른 기기에서 조를 옮김·나감) 이전 조 사본은 더 갱신하지 않는다.
      // groupRef 필드 자체가 없는 예전 프로필은 허용.
      if ('groupRef' in profile && (!profile.groupRef || profile.groupRef.groupId !== groupId)) return 'not-current';
      const orig = L.normalizeMemorized(profile.memorized, validIds);
      const copy = memberSnap.data().memorized || {};
      if (L.sameMemorized(orig, copy)) return 'same';
      tx.update(memberRef, { memorized: orig, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
      return 'updated';
    });
  }

  // 조 암송 시작일 (조장만 — 규칙에서 강제)
  async function setMemoStart(groupId, dateISO) {
    await updateGroupMeta(groupId, { memoStart: dateISO });
  }
  async function saveProfile(uid, patch) {
    const ref = db.collection('users').doc(uid);
    const payload = { ...patch, updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
    // merge:true는 중첩 맵(highlights, memos, solo.readDays)을 깊게 병합해서
    // 로컬에서 지운 키가 클라우드에 남고 → 스냅샷으로 되살아난다.
    // mergeFields: 보낸 최상위 필드만 "통째로 교체", 나머지 필드는 그대로 둔다.
    try { await ref.set(payload, { mergeFields: Object.keys(payload) }); return true; }
    catch (e) { console.error('profile save:', e); return false; }
  }
  // 혼자 모드 하루치 읽음만 갱신(체크) 또는 삭제(취소). solo 전체를 덮어쓰지 않아
  // 다른 기기에서 방금 체크한 날을 지우지 않는다. 프로필에 solo가 있는 것을 확인한 뒤에만 부른다.
  async function setSoloReadDay(uid, day, read) {
    const FV = firebase.firestore.FieldValue;
    try {
      await db.collection('users').doc(uid).update(
        new firebase.firestore.FieldPath('solo', 'readDays', String(day)), read ? true : FV.delete(),
        'activeMode', 'solo',
        'updatedAt', FV.serverTimestamp()
      );
      return true;
    } catch (e) { console.error('solo read save:', e); return false; }
  }
  // 프로필의 맵 필드(highlights, memos)에서 바뀐 키만 갱신. value가 null이면 그 키 삭제.
  // 전체 맵을 매번 보내지 않아 쓰기가 작다. 실패(문서 없음 등)하면 false → 호출 측이 전체 저장으로 대체.
  async function setProfileMapKeys(uid, field, entries) {
    if (!entries || !entries.length) return true;
    const FV = firebase.firestore.FieldValue;
    const args = [];
    for (const [key, value] of entries) {
      args.push(new firebase.firestore.FieldPath(field, String(key)), value == null ? FV.delete() : value);
    }
    args.push('updatedAt', FV.serverTimestamp());
    try { await db.collection('users').doc(uid).update(...args); return true; }
    catch (e) { console.warn('per-key profile update failed, fallback to full save:', e.code || e); return false; }
  }
  // === 아침·저녁 알림 구독 (pushSubs/{subId}) ===
  // merge로 쓴다: 보내는 스크립트가 적은 보냄 표시(lastSentAm·lastSentPm)를 지우지 않게(규칙도 앱 몫의 필드만 허용).
  async function savePushSub(subId, data) {
    const user = await ensureSignedIn();
    await db.collection('pushSubs').doc(subId).set({
      uid: user.uid,
      mode: data.mode,
      groupId: data.groupId || null,
      endpoint: data.endpoint,
      keys: { p256dh: data.keys.p256dh, auth: data.keys.auth },
      // 알림 시각(한국 시각의 "시"): 숫자 또는 null(그 시간대는 받지 않음)
      amHour: Number.isInteger(data.amHour) ? data.amHour : null,
      pmHour: Number.isInteger(data.pmHour) ? data.pmHour : null,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  }
  // 없는 문서나 다른 계정의 문서면 거부된다 → 부르는 쪽에서 무시한다
  async function deletePushSub(subId) {
    await db.collection('pushSubs').doc(subId).delete();
  }
  async function getMemberOnce(code, uid) {
    const snap = await db.collection('groups').doc(code).collection('members').doc(uid).get();
    return snap.exists ? snap.data() : null;
  }
  async function removeMember(code, uid) {
    await ensureSignedIn();
    await db.collection('groups').doc(code).collection('members').doc(uid).delete();
  }

  function getUserId() {
    return currentUser ? currentUser.uid : null;
  }

  function getUserInfo() {
    if (!currentUser) return null;
    const google = (currentUser.providerData || []).find(p => p.providerId === 'google.com');
    return {
      uid: currentUser.uid,
      isAnonymous: currentUser.isAnonymous,
      googleEmail: google ? google.email : null,
      googleName: google ? google.displayName : null,
    };
  }

  // Google 로그인 — 익명 사용자면 연결(link), 이미 연결된 계정이면 sign-in
  async function linkOrSignInGoogle() {
    await ensureSignedIn();
    const provider = new firebase.auth.GoogleAuthProvider();
    try {
      // 현재 익명 사용자 → Google 계정 연결 (같은 UID 유지)
      const result = await currentUser.linkWithPopup(provider);
      return { action: 'linked', user: result.user };
    } catch (e) {
      if (e.code === 'auth/credential-already-in-use' || e.code === 'auth/email-already-in-use') {
        // 이 Google 계정은 다른 기기에서 이미 연결됨 → 기존 계정으로 sign-in
        const cred = e.credential || firebase.auth.GoogleAuthProvider.credentialFromError(e);
        if (cred) {
          const result = await auth.signInWithCredential(cred);
          return { action: 'signed-in', user: result.user };
        }
        // credential 없는 경우 → 직접 sign-in popup
        const result = await auth.signInWithPopup(provider);
        return { action: 'signed-in', user: result.user };
      }
      throw e;
    }
  }

  async function signOutToAnonymous() {
    await auth.signOut();
    // 자동으로 onAuthStateChanged → null → signInAnonymously 재실행
    // 하지만 우리 init은 1회성이라 명시적으로 재로그인
    const cred = await auth.signInAnonymously();
    currentUser = cred.user;
    return cred.user;
  }

  window.Groups = {
    authReady: authReadyPromise,
    getUserId,
    getUserInfo,
    onAuthChange,
    createGroup,
    getGroup,
    joinGroup,
    leaveGroup,
    subscribeGroup,
    unsubscribe,
    setReadDays,
    setReadDay,
    setSoloReadDay,
    updateMyMember,
    updateGroupMeta,
    subscribePrayers,
    addPrayer,
    editPrayer,
    deletePrayer,
    subscribeComments,
    addComment,
    deleteComment,
    linkOrSignInGoogle,
    signOutToAnonymous,
    watchSoloData,
    saveSoloData,
    watchProfile,
    saveProfile,
    setProfileMapKeys,
    setMemorized,
    reconcileMemorized,
    setMemoStart,
    getMemberOnce,
    removeMember,
    savePushSub,
    deletePushSub,
  };
})();
