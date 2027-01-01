// 아침·저녁 알림 순수 로직 (node --test)
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'lib/reminder-logic.js'));
const ML = require(path.join(ROOT, 'lib/memorize-logic.js'));
const { loadData } = require(path.join(ROOT, 'scripts/send-reminders.js'));

const DATA = loadData(); // 실제 일정·암송 데이터 (브라우저용 파일을 node에서 읽는 방법도 함께 검증)
const S180 = DATA.schedules['180'], S365 = DATA.schedules['365'];
const VERSES = ML.listVerses(DATA.memorizeData);
const topic = i => VERSES.filter(v => v.topicIndex === i);
const [W1A, W1B] = topic(0).map(v => v.id);       // 1주차 2구절
const T1 = topic(0)[0].topicTitle;                // '중심되신 그리스도'

const START = '2026-12-20';
const day = n => ML.addDays(START, n - 1);        // n일차의 날짜
const SOLO = { mode: 'solo', groupId: null };
const GROUP = { mode: 'group', groupId: 'TEST01' };

const build = over => R.buildReminder({
  slot: 'am', todayISO: day(12), sub: SOLO, profile: null, group: null, member: null,
  schedules: DATA.schedules, memorizeData: DATA.memorizeData, ...over,
});
const soloProfile = (over = {}) => ({ solo: { plan: '180', startDate: START, readDays: {}, ...over } });

// ── 한국 시간 ──
test('kstToday: UTC 15시가 한국 날짜의 경계', () => {
  assert.strictEqual(R.kstToday(new Date('2026-12-30T14:59:59Z')), '2026-12-30');
  assert.strictEqual(R.kstToday(new Date('2026-12-30T15:00:00Z')), '2026-12-31');
  assert.strictEqual(R.kstToday(new Date('2026-12-30T21:50:00Z')), '2026-12-31'); // 아침 예약(UTC 21:50) = 한국 다음 날 06:50
  assert.strictEqual(R.kstToday(new Date('2026-12-31T11:50:00Z')), '2026-12-31'); // 저녁 예약 = 한국 20:50
  assert.strictEqual(R.kstToday(new Date('2026-12-31T15:00:00Z')), '2027-01-01');
});
test('kstHour·secondsToKstMidnight', () => {
  assert.strictEqual(R.kstHour(new Date('2026-12-30T21:50:00Z')), 6);
  assert.strictEqual(R.kstHour(new Date('2026-12-31T11:50:00Z')), 20);
  assert.strictEqual(R.secondsToKstMidnight(new Date('2026-12-31T11:50:00Z')), 3 * 3600 + 600);
  assert.strictEqual(R.secondsToKstMidnight(new Date('2026-12-31T14:59:59Z')), 1);
  assert.strictEqual(R.secondsToKstMidnight(new Date('2026-12-31T15:00:00Z')), 86400);
});

// ── 일차 ──
test('dayNumber: 시작일이 Day 1, 시작일이 없거나 형식이 틀리면 null', () => {
  assert.strictEqual(R.dayNumber(START, START), 1);
  assert.strictEqual(R.dayNumber(START, day(180)), 180);
  assert.strictEqual(R.dayNumber(START, ML.addDays(START, -1)), 0);
  assert.strictEqual(R.dayNumber('2026-12-31', '2027-01-01'), 2); // 해 넘김
  assert.strictEqual(R.dayNumber(null, START), null);
  assert.strictEqual(R.dayNumber('2026/12/20', START), null);
});

test('읽기 경계(180일): 시작 전 없음, 1일차, 마지막 일차, 끝난 뒤 없음', () => {
  const profile = soloProfile();
  assert.strictEqual(build({ profile, todayISO: ML.addDays(START, -1) }), null);
  assert.deepStrictEqual(build({ profile, todayISO: day(1) }),
    { title: '오늘의 말씀 · Day 1', body: S180[0].l, target: 'read' });
  assert.strictEqual(S180[0].l, '창 1-5장');
  assert.deepStrictEqual(build({ profile, todayISO: day(180) }),
    { title: '오늘의 말씀 · Day 180', body: S180[179].l, target: 'read' });
  assert.strictEqual(build({ profile, todayISO: day(181) }), null);
});

test('읽기 경계(365일): 181일차도 남아 있고 365일차가 마지막, 본문은 365일 일정', () => {
  const profile = soloProfile({ plan: '365' });
  assert.deepStrictEqual(build({ profile, todayISO: day(1) }),
    { title: '오늘의 말씀 · Day 1', body: S365[0].l, target: 'read' });
  assert.notStrictEqual(S365[0].l, S180[0].l);
  assert.strictEqual(build({ profile, todayISO: day(181) }).body, S365[180].l);
  assert.strictEqual(build({ profile, todayISO: day(365) }).title, '오늘의 말씀 · Day 365');
  assert.strictEqual(build({ profile, todayISO: day(366) }), null);
});

test('plan이 없거나 모르는 값이면 180일로 본다', () => {
  assert.strictEqual(R.planDays('365'), 365);
  assert.strictEqual(R.planDays(365), 365);
  assert.strictEqual(R.planDays('180'), 180);
  assert.strictEqual(R.planDays(undefined), 180);
  assert.strictEqual(R.planDays('x'), 180);
  assert.strictEqual(build({ profile: soloProfile({ plan: undefined }), todayISO: day(181) }), null);
});

test('읽음 표시: 키가 문자열이든 숫자든 읽은 날은 알리지 않는다', () => {
  assert.strictEqual(build({ profile: soloProfile({ readDays: { '12': true } }) }), null);
  assert.strictEqual(build({ profile: soloProfile({ readDays: { 12: true } }) }), null);
  // 다른 날만 읽었거나 값이 거짓이면 남은 것
  assert.strictEqual(build({ profile: soloProfile({ readDays: { 11: true, 13: true } }) }).target, 'read');
  assert.strictEqual(build({ profile: soloProfile({ readDays: { 12: false } }) }).target, 'read');
  assert.strictEqual(build({ profile: soloProfile({ readDays: undefined }) }).target, 'read');
});

test('혼자 모드: 시작일이 없거나 프로필이 없으면 읽기 알림 없음', () => {
  assert.strictEqual(build({ profile: soloProfile({ startDate: null }) }), null);
  assert.strictEqual(build({ profile: null }), null);
  assert.strictEqual(build({ profile: {} }), null);
});

test('평면 구버전 프로필(solo 없음): 최상위 plan·startDate·readDays를 쓴다', () => {
  const flat = { plan: '180', startDate: START, readDays: {} };
  assert.deepStrictEqual(build({ profile: flat }), { title: '오늘의 말씀 · Day 12', body: S180[11].l, target: 'read' });
  assert.strictEqual(build({ profile: { ...flat, readDays: { 12: true } } }), null);
  assert.strictEqual(build({ profile: { ...flat, plan: '365' }, todayISO: day(200) }).body, S365[199].l);
  // solo가 있으면 최상위 값은 무시
  assert.strictEqual(build({ profile: { ...flat, solo: { plan: '180', startDate: START, readDays: { 12: true } } } }), null);
});

test('조 모드: 시작일은 조 문서, plan·readDays는 조원 문서 (프로필의 solo는 무시)', () => {
  const group = { name: '테스트조', startDate: START };
  const profile = soloProfile({ startDate: '2020-01-01', readDays: { 12: true } });
  assert.deepStrictEqual(build({ sub: GROUP, profile, group, member: { plan: '180', readDays: {} } }),
    { title: '오늘의 말씀 · Day 12', body: S180[11].l, target: 'read' });
  assert.strictEqual(build({ sub: GROUP, profile, group, member: { plan: '180', readDays: { '12': true } } }), null);
  assert.strictEqual(build({ sub: GROUP, profile, group, member: { plan: '365', readDays: {} }, todayISO: day(300) }).body, S365[299].l);
  assert.strictEqual(build({ sub: GROUP, profile, group, member: { readDays: {} }, todayISO: day(181) }), null); // plan 없음 → 180일
});

test('같은 계정이라도 기기의 모드(구독 문서)에 따라 판단이 달라진다', () => {
  const profile = soloProfile({ readDays: { 12: true } });           // 혼자 모드로는 읽음
  const group = { startDate: START }, member = { plan: '180', readDays: {} }; // 조 모드로는 안 읽음
  assert.strictEqual(build({ sub: SOLO, profile, group, member }), null);
  assert.strictEqual(build({ sub: GROUP, profile, group, member }).target, 'read');
});

test('조 모드인데 조·조원 문서가 없으면 읽기는 판단하지 않는다', () => {
  const profile = soloProfile(); // 혼자 모드 기록으로는 읽기가 남아 있지만 쓰지 않는다
  assert.strictEqual(build({ sub: GROUP, profile, group: null, member: null }), null);
  assert.strictEqual(build({ sub: GROUP, profile, group: { startDate: START }, member: null }), null);
  assert.strictEqual(build({ sub: GROUP, profile, group: null, member: { plan: '180', readDays: {} } }), null);
});

// ── 암송 ──
const memoProfile = (memorized, memoStart = START) => ({ memoStart, memorized });

test('암송: 시작일 미설정·미래·36주 지남이면 알림 없음', () => {
  assert.strictEqual(build({ profile: { memorized: {} } }), null);                                  // 미설정
  assert.strictEqual(build({ profile: memoProfile({}, 'x') }), null);                               // 형식 오류
  assert.strictEqual(build({ profile: memoProfile({}), todayISO: ML.addDays(START, -1) }), null);   // 시작 전
  assert.strictEqual(build({ profile: memoProfile({}), todayISO: ML.addDays(START, 36 * 7) }), null); // 37주차
});

test('암송 주차 경계: 시작 당일부터 7일이 1주차, 8일째부터 2주차, 36주차 마지막 날까지', () => {
  const profile = memoProfile({});
  const title = i => topic(i)[0].topicTitle;
  assert.strictEqual(R.memorizeDue({ sub: SOLO, profile, todayISO: START, memorizeData: DATA.memorizeData }).week, 1);
  assert.strictEqual(build({ profile, todayISO: ML.addDays(START, 6) }).body, `「${title(0)}」 2구절이 남았어요`);
  assert.strictEqual(build({ profile, todayISO: ML.addDays(START, 7) }).body, `「${title(1)}」 2구절이 남았어요`);
  assert.strictEqual(build({ profile, todayISO: ML.addDays(START, 36 * 7 - 1) }).body, `「${title(35)}」 2구절이 남았어요`);
});

test('암송: 2구절 중 하나만 외웠으면 남은 것, 둘 다 외웠으면 없음', () => {
  assert.deepStrictEqual(build({ profile: memoProfile({ [W1A]: '2026-12-21' }), todayISO: START }),
    { title: '이번 주 암송', body: `「${T1}」 2구절 중 1구절 남았어요`, target: 'memorize' });
  assert.strictEqual(build({ profile: memoProfile({ [W1A]: '2026-12-21', [W1B]: '2026-12-22' }), todayISO: START }), null);
  // 다른 주 구절만 외운 것은 이번 주와 무관
  const other = topic(5)[0].id;
  assert.strictEqual(build({ profile: memoProfile({ [other]: '2026-12-21' }), todayISO: START }).body, `「${T1}」 2구절이 남았어요`);
  // 날짜 형식이 아닌 값은 앱과 같이 "안 외움"
  assert.strictEqual(build({ profile: memoProfile({ [W1A]: true, [W1B]: '2026-12-22' }), todayISO: START }).body,
    `「${T1}」 2구절 중 1구절 남았어요`);
});

test('암송 시작일: 혼자 모드는 프로필, 조 모드는 조 문서', () => {
  const profile = memoProfile({}, START);
  // 조 모드: 프로필의 memoStart는 쓰지 않는다
  assert.strictEqual(build({ sub: GROUP, profile, group: { startDate: null }, member: null, todayISO: START }), null);
  const g = { startDate: null, memoStart: START };
  assert.strictEqual(build({ sub: GROUP, profile: { memorized: {} }, group: g, member: { readDays: {} }, todayISO: START }).target, 'memorize');
  // 조 모드에서도 외운 기록은 프로필(원본) 기준
  assert.strictEqual(build({ sub: GROUP, profile: { memorized: { [W1A]: '2026-12-20', [W1B]: '2026-12-20' } }, group: g, member: { readDays: {} }, todayISO: START }), null);
  // 혼자 모드: 조의 memoStart는 쓰지 않는다
  assert.strictEqual(build({ sub: SOLO, profile: { memorized: {} }, group: g, todayISO: START }), null);
});

test('조 모드에서 조 문서가 없거나 조원이 아니면(나간 조) 알림 없음', () => {
  const profile = memoProfile({}, START);
  const group = { startDate: START, memoStart: START };
  assert.strictEqual(build({ sub: GROUP, profile, group: null, member: null, todayISO: START }), null);
  assert.strictEqual(build({ sub: GROUP, profile, group, member: null, todayISO: START }), null);
  // 조원이면 암송을 알린다 (읽기는 이미 했다고 치고)
  assert.deepStrictEqual(build({ sub: GROUP, profile, group, member: { plan: '180', readDays: { 1: true } }, todayISO: START }),
    { title: '이번 주 암송', body: `「${T1}」 2구절이 남았어요`, target: 'memorize' });
});

test('프로필이 없으면 암송은 "아직 하나도 안 외움"', () => {
  assert.strictEqual(build({ sub: GROUP, profile: null, group: { startDate: null, memoStart: START }, member: { readDays: {} }, todayISO: START }).body,
    `「${T1}」 2구절이 남았어요`);
});

// ── 문구·target ──
test('시간대별 문구와 target (읽기 / 읽기+암송 / 암송)', () => {
  const label = S180[11].l;
  const readOnly = soloProfile();
  const both = { ...soloProfile(), memoStart: day(12), memorized: { [W1A]: '2026-12-31' } };
  const memoOnly = { ...soloProfile({ readDays: { 12: true } }), memoStart: day(12), memorized: { [W1A]: '2026-12-31' } };

  assert.deepStrictEqual(build({ slot: 'am', profile: readOnly }), { title: '오늘의 말씀 · Day 12', body: label, target: 'read' });
  assert.deepStrictEqual(build({ slot: 'pm', profile: readOnly }), { title: '오늘 말씀을 아직 안 읽었어요', body: `Day 12 · ${label}`, target: 'read' });

  assert.deepStrictEqual(build({ slot: 'am', profile: both }),
    { title: '오늘의 말씀과 암송 · Day 12', body: `${label} · 암송 「${T1}」`, target: 'read' });
  assert.deepStrictEqual(build({ slot: 'pm', profile: both }),
    { title: '오늘 말씀과 암송이 남아 있어요', body: `Day 12 · ${label} · 암송 「${T1}」`, target: 'read' });

  assert.deepStrictEqual(build({ slot: 'am', profile: memoOnly }),
    { title: '이번 주 암송', body: `「${T1}」 2구절 중 1구절 남았어요`, target: 'memorize' });
  assert.deepStrictEqual(build({ slot: 'pm', profile: memoOnly }),
    { title: '이번 주 암송이 남아 있어요', body: `「${T1}」 2구절 중 1구절 남았어요`, target: 'memorize' });
});

test('남은 일이 없으면 null (읽었고, 이번 주 2구절도 외움)', () => {
  const done = { ...soloProfile({ readDays: { 12: true } }), memoStart: day(12), memorized: { [W1A]: '2026-12-31', [W1B]: '2026-12-31' } };
  assert.strictEqual(build({ slot: 'am', profile: done }), null);
  assert.strictEqual(build({ slot: 'pm', profile: done }), null);
});

test('제목은 모든 일차·소주제에서 짧다 (접힌 알림에서 잘리지 않게 25자 이하)', () => {
  const memo = { memoStart: START, memorized: {} };
  for (const slot of ['am', 'pm']) {
    for (const [plan, total] of [['180', 180], ['365', 365]]) {
      for (let n = 1; n <= total; n++) {
        const m = build({ slot, todayISO: day(n), profile: { ...soloProfile({ plan }), ...memo } });
        assert.ok(m && m.title.length <= 25 && m.body.length > 0, `${slot} ${plan} Day ${n}: ${m && m.title}`);
      }
    }
    for (let w = 0; w < 36; w++) {
      const m = build({ slot, todayISO: ML.addDays(START, w * 7), profile: memo });
      assert.ok(m.title.length <= 25 && m.body.length <= 40, `${slot} ${w + 1}주차: ${m.body}`);
    }
  }
});

// ── 기기마다 정한 알림 시각 ──
const kst = hhmm => new Date(`2026-12-31T${hhmm}:00+09:00`);

test('알림 시각: 없으면 기본(아침 7시·저녁 21시), null이면 받지 않음, 범위 밖·이상한 값은 기본', () => {
  assert.deepStrictEqual(R.HOURS, { am: { min: 5, max: 11, def: 7 }, pm: { min: 17, max: 22, def: 21 } });
  assert.strictEqual(R.slotHour({}, 'am'), 7);
  assert.strictEqual(R.slotHour({}, 'pm'), 21);
  assert.strictEqual(R.slotHour({ amHour: 9, pmHour: 18 }, 'am'), 9);
  assert.strictEqual(R.slotHour({ amHour: 9, pmHour: 18 }, 'pm'), 18);
  assert.strictEqual(R.slotHour({ amHour: null }, 'am'), null);
  assert.strictEqual(R.slotHour({ pmHour: null }, 'pm'), null);
  for (const bad of [4, 12, 7.5, '8', -1, NaN, {}]) assert.strictEqual(R.slotHour({ amHour: bad }, 'am'), 7, String(bad));
  for (const bad of [16, 23, '21', 0]) assert.strictEqual(R.slotHour({ pmHour: bad }, 'pm'), 21, String(bad));
  assert.strictEqual(R.slotHour({}, 'noon'), null);
});

test('지금 보낼 시간대: 정한 시각 정각부터 3시간 뒤까지 (정각 전에는 보내지 않는다)', () => {
  const sub = {}; // 기본 7시·21시
  assert.strictEqual(R.dueSlot(sub, kst('06:45')), null);
  assert.strictEqual(R.dueSlot(sub, kst('06:59')), null);
  assert.strictEqual(R.dueSlot(sub, kst('07:00')), 'am');
  assert.strictEqual(R.dueSlot(sub, kst('09:59')), 'am'); // 빠진 실행을 뒤의 실행이 챙김
  assert.strictEqual(R.dueSlot(sub, kst('10:00')), null);
  assert.strictEqual(R.dueSlot(sub, kst('20:59')), null);
  assert.strictEqual(R.dueSlot(sub, kst('21:00')), 'pm');
  assert.strictEqual(R.dueSlot(sub, kst('23:59')), 'pm');
  assert.strictEqual(R.dueSlot(sub, new Date('2027-01-01T00:10:00+09:00')), null); // 자정을 넘기면 저녁 몫은 끝
});

test('지금 보낼 시간대: 기기마다 다른 시각, 꺼 둔 시간대는 없음', () => {
  const early = { amHour: 5, pmHour: 17 }, late = { amHour: 11, pmHour: 22 };
  assert.strictEqual(R.dueSlot(early, kst('04:59')), null);
  assert.strictEqual(R.dueSlot(early, kst('05:00')), 'am');
  assert.strictEqual(R.dueSlot(late, kst('05:00')), null);
  assert.strictEqual(R.dueSlot(late, kst('11:00')), 'am');
  assert.strictEqual(R.dueSlot(late, kst('13:50')), 'am');
  assert.strictEqual(R.dueSlot(late, kst('14:00')), null);
  assert.strictEqual(R.dueSlot(early, kst('17:00')), 'pm');
  assert.strictEqual(R.dueSlot(late, kst('17:00')), null);
  assert.strictEqual(R.dueSlot(late, kst('22:00')), 'pm');
  assert.strictEqual(R.dueSlot({ amHour: null }, kst('07:00')), null);
  assert.strictEqual(R.dueSlot({ pmHour: null }, kst('21:00')), null);
  assert.strictEqual(R.dueSlot({ amHour: null }, kst('21:00')), 'pm');
  // 아침과 저녁의 창은 어떤 조합에서도 겹치지 않는다
  for (let m = 0; m < 1440; m += 5) {
    const t = new Date(Date.parse('2026-12-31T00:00:00+09:00') + m * 60000);
    const a = R.dueSlot({ amHour: 11, pmHour: null }, t), p = R.dueSlot({ amHour: null, pmHour: 17 }, t);
    assert.ok(!(a && p), `${m}분에 겹침`);
  }
});

test('다음 정각: 한국의 정각은 UTC의 정각과 같다', () => {
  assert.strictEqual(R.nextHour(new Date('2026-12-31T06:37:12+09:00')).toISOString(), '2026-12-30T22:00:00.000Z'); // 07:00
  assert.strictEqual(R.nextHour(kst('07:00')).toISOString(), '2026-12-30T23:00:00.000Z');                          // 정각이면 그다음 정각
});

test('기다릴 정각: 그 시각을 고른 기기가 있고 아직 안 보냈고, 정각이 가까울 때만', () => {
  const at = (subs, hhmm, lead = 30) => { const b = R.nextBoundary(subs, kst(hhmm), lead); return b && `${b.slot}${b.hour}`; };
  assert.strictEqual(at([{}], '06:35'), 'am7');
  assert.strictEqual(R.nextBoundary([{}], kst('06:35'), 30).at.toISOString(), '2026-12-30T22:00:00.000Z');
  assert.strictEqual(at([{}], '06:30'), 'am7');                      // 딱 30분 전
  assert.strictEqual(at([{}], '06:29'), null);                       // 아직 멀다
  assert.strictEqual(at([{ amHour: 9 }], '06:40'), null);            // 7시를 고른 기기가 없다
  assert.strictEqual(at([{ amHour: 9 }, { amHour: 7 }], '06:40'), 'am7');
  assert.strictEqual(at([{ lastSentAm: '2026-12-31' }], '06:40'), null);   // 오늘 아침은 이미 보냄(손으로 돌린 경우)
  assert.strictEqual(at([{ lastSentAm: '2026-12-30' }], '06:40'), 'am7');  // 어제 보낸 표시는 상관없다
  assert.strictEqual(at([{ amHour: null }], '06:40'), null);         // 아침을 꺼 둠
  assert.strictEqual(at([{}], '20:45'), 'pm21');
  assert.strictEqual(at([{ pmHour: 22 }], '21:50'), 'pm22');
  assert.strictEqual(at([{}], '11:40'), null);                       // 12시는 고를 수 없는 시각
  assert.strictEqual(at([{}], '06:40', 0), null);                    // 기다리지 않는 설정
  assert.strictEqual(at([], '06:40'), null);
});

test('알림 시간대: 가장 이른 시각의 조금 전부터 가장 늦은 시각의 3시간 뒤(자정)까지', () => {
  const open = (hhmm, lead = 30) => R.windowOpen(kst(hhmm), lead);
  assert.deepStrictEqual(['04:29', '04:30', '07:00', '13:59', '14:00', '16:29', '16:30', '23:59'].map(t => open(t)),
    [false, true, true, true, false, false, true, true]);
  assert.strictEqual(R.windowOpen(new Date('2027-01-01T00:00:00+09:00'), 30), false);
  assert.strictEqual(open('04:59', 0), false);
  assert.strictEqual(open('05:00', 0), true);
});

test('예약이 20분마다 돌면, 얼마나 밀려 오든 고를 수 있는 모든 정각의 30분 전~정각 사이에 한 번은 걸린다', () => {
  for (let shift = 0; shift < 20; shift++) {   // 예약이 일정하게 밀려 오는 정도(분)
    for (const slot of ['am', 'pm']) for (let h = R.HOURS[slot].min; h <= R.HOURS[slot].max; h++) {
      let hit = false;
      for (let m = shift; m < 1440; m += 20) {
        const t = new Date(Date.parse('2026-12-31T00:00:00+09:00') + m * 60000);
        const b = R.nextBoundary([{ [slot + 'Hour']: h }], t, 30);
        if (b && b.hour === h) hit = true;
      }
      assert.ok(hit, `${h}시, ${shift}분 밀림`);
    }
  }
});
