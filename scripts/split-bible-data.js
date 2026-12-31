// bible-data.js(약 19.6MB, 4개 번역본 + 소제목 + 중복 BIBLE)를 나눈다.
//   실행: node scripts/split-bible-data.js
// 결과 (앱이 쓰는 것)
//   bible/meta.js           책 순서 + 장별 마지막 절 + 성경암송 72구절의 개역개정 본문 (작음, 첫 화면에 동기 로드)
//   bible/<번역>/<NN>.js     책 한 권씩 (NN = 책 순서 01~66). 지금 보는 날의 책만 받는다.
//                           개역개정(GAE) 파일에는 그 책의 소제목도 들어 있다.
// 결과 (테스트·생성 스크립트가 쓰는 것. 앱은 더 이상 받지 않는다)
//   bible/GAE.js, bible/SAENEW.js, bible/NIV.js, bible/ESV.js   번역본 통째
// window.BIBLE은 GAE와 완전히 같아서 내보내지 않는다.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'bible-data.js');
const OUT = path.join(ROOT, 'bible');

const sandbox = {};
new Function('window', fs.readFileSync(SRC, 'utf8'))(sandbox);
const { BIBLES, SUBTITLES } = sandbox;
if (!BIBLES || !BIBLES.GAE) throw new Error('bible-data.js에서 BIBLES.GAE를 찾지 못함');

fs.mkdirSync(OUT, { recursive: true });
const header = '// 자동 생성: node scripts/split-bible-data.js (원본: bible-data.js)\n';
for (const v of Object.keys(BIBLES)) {
  let body = `${header}(window.BIBLES = window.BIBLES || {}).${v} = ${JSON.stringify(BIBLES[v])};\n`;
  if (v === 'GAE') body += `window.SUBTITLES = ${JSON.stringify(SUBTITLES || {})};\n`;
  fs.writeFileSync(path.join(OUT, `${v}.js`), body);
  console.log(`bible/${v}.js  ${(Buffer.byteLength(body) / 1e6).toFixed(1)}MB  ${Object.keys(BIBLES[v]).length}절`);
}

// ── 책별 분할 ──────────────────────────────────────────────
const KEY_RE = /^(.+?)(\d+):(\d+)$/;
const books = [];            // 개역개정에 나오는 순서 = 성경 순서
const chapters = {};         // { 창: [31, 25, ...] } 장별 마지막 절
for (const key of Object.keys(BIBLES.GAE)) {
  const m = key.match(KEY_RE);
  if (!m) throw new Error('절 키 형식이 다름: ' + key);
  const [, book, ch, v] = m;
  if (!chapters[book]) { chapters[book] = []; books.push(book); }
  const arr = chapters[book];
  if (!arr[ch - 1] || +v > arr[ch - 1]) arr[ch - 1] = +v;
}
if (books.length !== 66) throw new Error(`책이 66권이 아님: ${books.length}`);
for (const b of books) for (let i = 0; i < chapters[b].length; i++) if (!chapters[b][i]) throw new Error(`${b} ${i + 1}장 없음`);


const bookOf = key => { const m = key.match(KEY_RE); return m ? m[1] : null; };
const nn = i => String(i + 1).padStart(2, '0');
let fileCount = 0, total = 0;
for (const v of Object.keys(BIBLES)) {
  const byBook = {};
  for (const key of Object.keys(BIBLES[v])) {
    const b = bookOf(key);
    if (!b || !chapters[b]) throw new Error(`${v}: 알 수 없는 절 키 ${key}`);
    (byBook[b] = byBook[b] || {})[key] = BIBLES[v][key];
  }
  const subsByBook = {};
  if (v === 'GAE') for (const key of Object.keys(SUBTITLES || {})) {
    const b = bookOf(key);
    if (!b || !chapters[b]) throw new Error(`소제목: 알 수 없는 절 키 ${key}`);
    (subsByBook[b] = subsByBook[b] || {})[key] = SUBTITLES[key];
  }
  const dir = path.join(OUT, v);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  books.forEach((b, i) => {
    // 그 번역본에 책이 없어도 빈 파일을 만든다(앱이 "받았음"으로 표시할 수 있게)
    let body = `${header}(function(w){var B=w.BIBLES=w.BIBLES||{};Object.assign(B.${v}=B.${v}||{},${JSON.stringify(byBook[b] || {})});`;
    if (v === 'GAE') body += `Object.assign(w.SUBTITLES=w.SUBTITLES||{},${JSON.stringify(subsByBook[b] || {})});`;
    body += `(w.BIBLE_LOADED=w.BIBLE_LOADED||{})[${JSON.stringify(v + '/' + b)}]=1;})(window);\n`;
    fs.writeFileSync(path.join(dir, `${nn(i)}.js`), body);
    fileCount++; total += Buffer.byteLength(body);
  });
}
console.log(`bible/<번역>/NN.js  ${fileCount}개  합계 ${(total / 1e6).toFixed(1)}MB`);

// ── 암송 72구절 본문 (개역개정) ─────────────────────────────
const memoBox = {};
new Function('window', fs.readFileSync(path.join(ROOT, 'memorize-data.js'), 'utf8'))(memoBox);
if (!memoBox.MEMORIZE72) throw new Error('memorize-data.js에서 MEMORIZE72를 찾지 못함');
const memoText = {};
for (const set of memoBox.MEMORIZE72.sets) for (const topic of set.topics) for (const verse of topic.verses) {
  for (const k of verse.keys) {
    if (!BIBLES.GAE[k]) throw new Error(`암송 구절 ${k}가 개역개정에 없음`);
    memoText[k] = BIBLES.GAE[k];
  }
}
fs.writeFileSync(path.join(OUT, 'meta.js'),
  `${header}window.BIBLE_META = ${JSON.stringify({ books, chapters })};\n` +
  `window.MEMO_TEXT = ${JSON.stringify(memoText)};\n`);
console.log(`bible/meta.js  66권 + 암송 ${Object.keys(memoText).length}절`);
