#!/usr/bin/env node
// 배포: 테스트 → Firestore 보안 규칙 게시 → main 올리기(= GitHub Pages 배포) 를 이 순서로 한다.
//
// 왜 이 순서인가: 앱이 새 규칙을 필요로 하는데 규칙이 게시되지 않은 채 앱만 올라가면
// 앱의 저장이 서버에서 거부된다(2026-12 알림 "연결을 마치지 못했어요" 사고). 그래서 main을
// 직접 push하지 말고 `npm run deploy`로만 배포한다.
//
//   npm run deploy            실제 배포
//   npm run deploy -- --check 확인만 (테스트까지 돌리고, 게시·올리기는 하지 않는다)
//
// 필요한 것: Firebase CLI 로그인(`firebase login`), Java 21(규칙 테스트의 에뮬레이터).
'use strict';
const { execSync } = require('node:child_process');
const path = require('node:path');

const PROJECT = 'biblereading-180days';
const ROOT = path.resolve(__dirname, '..');
const checkOnly = process.argv.includes('--check');

const out = cmd => execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const run = (title, cmd) => {
  console.log(`\n▶ ${title}\n  $ ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
};
const stop = msg => { console.error(`\n✖ 배포를 멈췄어요: ${msg}`); process.exit(1); };

try {
  // 1. 올릴 것이 main이고, 커밋되지 않은 변경이 없어야 한다 (다른 브랜치의 규칙을 게시하고 옛 main을 올리는 사고 방지)
  const branch = out('git rev-parse --abbrev-ref HEAD');
  if (branch !== 'main') stop(`지금 브랜치가 main이 아니에요(${branch}). main으로 합친 뒤 다시 실행하세요.`);
  // 줄바꿈만 다른 파일은 변경으로 치지 않는다(git diff 기준). 추적하지 않는 파일은 배포와 무관하다.
  const dirty = out('git diff HEAD --name-only');
  if (dirty) stop(`커밋하지 않은 변경이 있어요:\n${dirty}`);

  // 2. 원격 main보다 뒤처져 있으면 안 된다
  run('원격 저장소 확인', 'git fetch origin main');
  const behind = Number(out('git rev-list --count HEAD..origin/main'));
  if (behind > 0) stop(`원격 main에 이 PC에 없는 커밋이 ${behind}개 있어요. 먼저 받아서 합치세요.`);
  const ahead = Number(out('git rev-list --count origin/main..HEAD'));
  console.log(`\n올릴 커밋 ${ahead}개`);

  // 3. 테스트
  run('단위 테스트', 'npm test');
  run('보안 규칙 테스트 (에뮬레이터)', 'npm run test:rules');

  if (checkOnly) { console.log('\n✔ 확인만 했어요. 게시·올리기는 하지 않았습니다.'); process.exit(0); }

  // 4. 규칙 먼저 게시 — 실패하면 앱은 올리지 않는다
  run('Firestore 보안 규칙 게시', `firebase deploy --only firestore:rules --project ${PROJECT}`);

  // 5. 앱 올리기 (GitHub Pages가 1~2분 안에 반영)
  if (ahead > 0) run('main 올리기', 'git push origin main');
  else console.log('\n올릴 커밋이 없어 규칙만 게시했어요.');

  console.log('\n✔ 배포 끝. 휴대폰에서 앱을 다시 열어 설정 → 알림이 "켜져 있어요"로 보이는지 확인하세요.');
} catch (e) {
  stop(`명령이 실패했어요 (${String(e.message).split('\n')[0]})`);
}
