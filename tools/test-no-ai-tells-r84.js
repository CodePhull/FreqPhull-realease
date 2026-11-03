// Round 84 follow-up: "Change emojis for less ai feel" and "do a full check
// to remove ai tells".
//
// Scans the text people actually see (string literals in the renderer, the
// updater window and the extension; markup text in the HTML files) for the
// patterns that make UI copy read as generated:
//   - two phrases joined with an em dash ("Saved — click to play");
//   - emoji used as icons (Windows draws them in colour);
//   - status lines that start with a tick, cross, warning sign or hourglass;
//   - stock phrasing ("Nice and clean!", "unlock", "LET'S GO", "seamless"...).
// Comments are skipped; they are not shown to anyone.
//
// Allowed on purpose:
//   - a lone "—" as an empty value in a stat cell (ordinary typography);
//   - "— Stems", part of real stem folder names on disk;
//   - the 💰/💲 in server.js's BUY_WORDS_RE, which spots buy links in
//     YouTube descriptions (server.js is not scanned here anyway).
//
// Run:  node tools/test-no-ai-tells-r84.js [root]
// (a root checks another copy - used to prove it fails on the old text)
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..');
const FILES = ['renderer/app.js', 'renderer/daw.js', 'renderer/index.html', 'renderer/updater/updater.html',
  'extension/panel.js', 'extension/panel.html', 'extension/content.js', 'extension/background.js'];
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

// Text a user can see in one file, as [line, text] pairs.
function visibleText(file) {
  let src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const out = [];
  const isHtml = file.endsWith('.html');
  // Blank out comments but keep line numbers.
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  src = src.replace(/<!--[\s\S]*?-->/g, blank).replace(/\/\*[\s\S]*?\*\//g, blank);
  src.split('\n').forEach((line, i) => {
    const s = line.trim();
    if (s.startsWith('//')) return;
    line = line.replace(/(^|[;,)\]}\s])\/\/\s.*$/, '$1');   // trailing // comment
    const strs = [...line.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] || m[2] || m[3] || '');
    // Markup text too, one text node at a time (stripping all the tags
    // would glue separate "—" placeholder cells into a fake "— —" join).
    if (isHtml) for (const m of line.matchAll(/>([^<>]+)</g)) strs.push(m[1]);
    for (const t of strs) if (t.trim()) out.push([i + 1, t]);
  });
  return out;
}

const EMDASH_JOIN = /\S\s+—\s+\S|^\s*—\s+\S|\S\s+—\s*$/;
const EMDASH_OK = /—\s*Stems/;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{1D54F}]|[⏳⏸⬇⚠▶☁↪↻✎⇄◎♥♡]/u;
const STATUS_PREFIX = /^\s*[✓✔✕✗❌✅⚠⏳🎉🚀✨]\s/u;
const PHRASES = /\b(seamless(ly)?|effortless(ly)?|supercharg\w*|unleash\w*|game[- ]chang\w*|next[- ]level|nice and clean|let'?s go|hassle[- ]free|at your fingertips|sweet spot|unlock\w*|lightning[- ]fast)\b|\bNice!/i;

const hits = { emdash: [], emoji: [], status: [], phrase: [] };
for (const f of FILES) {
  if (!fs.existsSync(path.join(ROOT, f))) continue;
  for (const [ln, t] of visibleText(f)) {
    const at = f + ':' + ln + '  ' + t.trim().slice(0, 70);
    if (EMDASH_JOIN.test(t) && !EMDASH_OK.test(t)) hits.emdash.push(at);
    if (EMOJI.test(t)) hits.emoji.push(at);
    if (STATUS_PREFIX.test(t)) hits.status.push(at);
    if (PHRASES.test(t)) hits.phrase.push(at);
  }
}
const show = (a) => a.length ? a.length + ': ' + a.slice(0, 4).join(' | ') : '';
check('no phrases joined with an em dash', hits.emdash.length === 0, show(hits.emdash));
check('no emoji used as icons', hits.emoji.length === 0, show(hits.emoji));
check('no status lines starting with a tick / cross / warning / hourglass', hits.status.length === 0, show(hits.status));
check('no stock phrasing', hits.phrase.length === 0, show(hits.phrase));

// Gate: each pattern must catch the kind of text it is meant to.
check('gate: patterns catch known tells',
  EMDASH_JOIN.test('Saved — click to play') && EMDASH_JOIN.test('— best effort') && !EMDASH_JOIN.test('—')
  && EMOJI.test('🛒 Buy') && EMOJI.test('⏳') && EMOJI.test('▶') && STATUS_PREFIX.test('✓ Downloaded: x')
  && PHRASES.test("LET'S GO") && PHRASES.test('No untagged tracks. Nice and clean!') && PHRASES.test('to unlock stem separation'));
check('gate: allowed cases pass', !(EMDASH_JOIN.test('Beat [86BPM A#m] — Stems') && !EMDASH_OK.test('Beat [86BPM A#m] — Stems')) && !EMDASH_JOIN.test("textContent = '—'"));

// The menu and the extension use line icons now.
const app = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
check('the app has its line-icon set and the menu uses it', /const _UI_ICON_PATHS = \{/.test(app) && /uiIcon\(it\.ico, it\.filled\)/.test(app));
const panel = fs.readFileSync(path.join(ROOT, 'extension/panel.js'), 'utf8');
check('the extension shows its real version, not a typed one', /getElementById\('ext-ver'\)[^\n]*getManifest\(\)\.version/.test(panel));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall AI-tell checks passed');
process.exit(fails ? 1 : 0);
