// 아침·저녁 알림 — 화면·네트워크와 무관한 순수 로직 (브라우저 전역 ReminderLogic + node 모듈)
// 보내는 스크립트(scripts/send-reminders.js)가 "이 기기에 지금 무엇이 남았나"를 판단하고 문구를 만들 때 쓴다.
(function (factory) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const api = factory(isNode ? require('./memorize-logic.js') : window.MemorizeLogic);
  if (isNode) module.exports = api;
  if (typeof window !== 'undefined') window.ReminderLogic = api;
})(function (MemorizeLogic) {
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

  // ── 한국 시간 ── (한국은 서머타임이 없어 UTC+9 고정)
  function kstToday(date) {
    return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
  }
  function kstHour(date) {
    return new Date(date.getTime() + KST_OFFSET_MS).getUTCHours();
  }
  // 한국 시간 자정까지 남은 초 (자정을 넘겨 도착하면 Day가 어긋나므로 푸시 유효 시간을 여기서 자른다)
  function secondsToKstMidnight(date) {
    const ms = date.getTime() + KST_OFFSET_MS;
    return Math.ceil((86400000 - (ms % 86400000)) / 1000);
  }

  // ── 기기마다 정한 알림 시각 ──
  // 구독 문서의 amHour·pmHour(한국 시각의 "시"). 필드가 없으면 기본값, null이면 그 시간대는 받지 않음.
  // 고를 수 있는 범위는 push.js(앱)와 firestore.rules에도 같은 숫자로 적혀 있다 — 함께 고쳐야 한다.
  const HOURS = { am: { min: 5, max: 11, def: 7 }, pm: { min: 17, max: 22, def: 21 } };
  // 정한 시각 정각부터 3시간 뒤까지를 그 시간대로 본다. 정각보다 일찍 보내지 않는다.
  //   정각에 맞추는 일은 보내는 스크립트가 한다: 정각 전에 시작한 실행이 정각까지 기다렸다가 보낸다(nextBoundary).
  //   실행이 빠지거나 늦어도 3시간 안이면 뒤의 실행이 대신 보낸다(이미 보낸 기기는 lastSentAm·lastSentPm으로 건너뜀).
  const EARLY_MIN = 0, LATE_MIN = 180;
  const SENT_FIELD = { am: 'lastSentAm', pm: 'lastSentPm' }; // 보냄 표시: 그 시간대를 보낸 날짜(YYYY-MM-DD)

  function slotHour(sub, slot) {
    const r = HOURS[slot];
    if (!r) return null;
    const v = sub ? sub[slot + 'Hour'] : undefined;
    if (v === null) return null; // 받지 않음
    return Number.isInteger(v) && v >= r.min && v <= r.max ? v : r.def;
  }
  function kstMinutes(date) {
    const d = new Date(date.getTime() + KST_OFFSET_MS);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  // 지금 이 기기에 보낼 시간대: 'am' | 'pm' | null
  function dueSlot(sub, date) {
    const m = kstMinutes(date);
    for (const slot of ['am', 'pm']) {
      const h = slotHour(sub, slot);
      if (h !== null && m >= h * 60 - EARLY_MIN && m < h * 60 + LATE_MIN) return slot;
    }
    return null;
  }

  // 다음 정각. 한국은 UTC+9(정수 시간)라 한국의 정각이 곧 UTC의 정각이다.
  function nextHour(date) {
    const H = 3600000;
    return new Date(Math.floor(date.getTime() / H) * H + H);
  }
  // date부터 leadMin분 안에 오는 정각 가운데 "그 시각을 고른 기기가 있고 오늘 아직 안 보낸" 정각.
  // 있으면 { at: Date(정각), slot, hour } — 보내는 스크립트가 그때까지 기다렸다가 보낸다. 없으면 null.
  function nextBoundary(subs, date, leadMin) {
    const at = nextHour(date);
    if (!(leadMin > 0) || at.getTime() - date.getTime() > leadMin * 60000) return null;
    const hour = kstHour(at), today = kstToday(at);
    for (const slot of ['am', 'pm']) {
      const r = HOURS[slot];
      if (hour < r.min || hour > r.max) continue;
      if ((subs || []).some(s => slotHour(s, slot) === hour && s[SENT_FIELD[slot]] !== today)) return { at, slot, hour };
    }
    return null;
  }
  // 지금 할 일이 있을 수 있는 때인가: 고를 수 있는 가장 이른 시각의 leadMin분 전 ~ 가장 늦은 시각의 3시간 뒤(자정까지).
  // 그 밖의 시간(밤·낮 사이)에 도는 실행은 구독을 읽지도 않고 끝낸다.
  function windowOpen(date, leadMin) {
    const m = kstMinutes(date);
    return ['am', 'pm'].some(slot => {
      const r = HOURS[slot];
      return m >= r.min * 60 - (leadMin || 0) && m < Math.min(r.max * 60 + LATE_MIN, 1440);
    });
  }

  // 'YYYY-MM-DD' → UTC 자정 기준 일수 (lib/memorize-logic.js와 같은 방식)
  function dayNum(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86400000;
  }
  const isDate = v => typeof v === 'string' && DATE_RE.test(v);

  // ── 통독 ──
  function planDays(plan) {
    return String(plan) === '365' ? 365 : 180; // 기본 180일
  }

  // 시작일이 Day 1. 시작일이 없거나 형식이 틀리면 null. 범위(1~마지막 일차)는 호출하는 쪽이 본다.
  function dayNumber(startISO, todayISO) {
    if (!isDate(startISO) || !isDate(todayISO)) return null;
    return dayNum(todayISO) - dayNum(startISO) + 1;
  }

  // 이 기기의 모드에 맞는 통독 기록 {plan, startDate, readDays}. 판단할 수 없으면 null.
  function readingSource(sub, profile, group, member) {
    if (sub && sub.mode === 'group') {
      if (!group || !member) return null; // 조나 조원 문서가 없으면 읽기는 판단하지 않는다
      return { plan: member.plan, startDate: group.startDate, readDays: member.readDays };
    }
    if (!profile) return null;
    if (profile.solo) return profile.solo;
    // solo가 없는 평면 구버전 문서 (app.js normalizeFlatSolo와 같은 기준)
    if (profile.plan || profile.startDate || profile.readDays) {
      return { plan: profile.plan, startDate: profile.startDate, readDays: profile.readDays };
    }
    return null;
  }

  // 오늘 분량이 남았으면 {day, label}, 아니면 null
  function readingDue(input) {
    const src = readingSource(input.sub, input.profile, input.group, input.member);
    if (!src) return null;
    const total = planDays(src.plan);
    const day = dayNumber(src.startDate, input.todayISO);
    if (day === null || day < 1 || day > total) return null;
    const readDays = src.readDays || {};
    if (readDays[day]) return null; // 키가 문자열이든 숫자든 같은 칸
    const schedule = (input.schedules && input.schedules[String(total)]) || [];
    const entry = schedule.find(x => x.d === day);
    return { day, label: entry && entry.l ? String(entry.l) : '' };
  }

  // ── 암송 ──
  // 이번 주 2구절 중 안 외운 구절이 있으면 {topicTitle, total, remaining, week}, 아니면 null
  function memorizeDue(input) {
    const { sub, profile, group, member } = input;
    const start = sub && sub.mode === 'group'
      ? (group && member ? group.memoStart : null)   // 조 모드: 조의 암송 시작일. 조가 없거나 조원이 아니면(나간 조) 알리지 않는다
      : (profile ? profile.memoStart : null);
    const ws = MemorizeLogic.weekState(isDate(start) ? start : null, input.todayISO);
    if (ws.status !== 'active') return null;
    const verses = MemorizeLogic.listVerses(input.memorizeData).filter(v => v.topicIndex === ws.topicIndex);
    if (!verses.length) return null;
    // 프로필이 없으면 "아직 하나도 안 외움". 날짜 형식이 아닌 값은 앱과 똑같이 안 외운 것으로 본다.
    const done = MemorizeLogic.normalizeMemorized(profile && profile.memorized, new Set(verses.map(v => v.id)));
    const remaining = verses.filter(v => !done[v.id]).length;
    if (!remaining) return null;
    return { topicTitle: verses[0].topicTitle, total: verses.length, remaining, week: ws.week };
  }

  // ── 문구 ──
  // 본문 라벨이 긴 날도 있어서(최대 80자 안팎) 읽기와 암송이 함께 남았을 때는 제목만 봐도 둘 다 알 수 있게 한다.
  function memoLine(memo) {
    return memo.remaining >= memo.total
      ? `「${memo.topicTitle}」 ${memo.total}구절이 남았어요`
      : `「${memo.topicTitle}」 ${memo.total}구절 중 ${memo.remaining}구절 남았어요`;
  }

  function compose(slot, read, memo) {
    const pm = slot === 'pm';
    if (read && memo) {
      const tail = `암송 「${memo.topicTitle}」`;
      return pm
        ? { title: '오늘 말씀과 암송이 남아 있어요', body: [`Day ${read.day}`, read.label, tail].filter(Boolean).join(' · ') }
        : { title: `오늘의 말씀과 암송 · Day ${read.day}`, body: [read.label, tail].filter(Boolean).join(' · ') };
    }
    if (read) {
      return pm
        ? { title: '오늘 말씀을 아직 안 읽었어요', body: [`Day ${read.day}`, read.label].filter(Boolean).join(' · ') }
        : { title: `오늘의 말씀 · Day ${read.day}`, body: read.label || '오늘 분량을 읽어 보세요' };
    }
    return { title: pm ? '이번 주 암송이 남아 있어요' : '이번 주 암송', body: memoLine(memo) };
  }

  // 입력: { slot: 'am'|'pm', todayISO(한국 날짜), sub: {mode, groupId}, profile|null, group|null, member|null,
  //         schedules: { '180': SCHEDULE, '365': SCHEDULE_365 }, memorizeData: MEMORIZE72 }
  // 출력: 남은 일이 없으면 null, 있으면 { title, body, target } — target은 'read'(읽기 남음, 암송 포함 가능) | 'memorize'(암송만)
  function buildReminder(input) {
    const read = readingDue(input);
    const memo = memorizeDue(input);
    if (!read && !memo) return null;
    const text = compose(input.slot, read, memo);
    return { title: text.title, body: text.body, target: read ? 'read' : 'memorize' };
  }

  return { kstToday, kstHour, secondsToKstMidnight, planDays, dayNumber, readingDue, memorizeDue, buildReminder, HOURS, slotHour, dueSlot, SENT_FIELD, nextHour, nextBoundary, windowOpen };
});
