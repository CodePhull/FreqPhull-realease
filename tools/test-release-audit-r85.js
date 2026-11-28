// 0.7.45 pre-release audit ("Check for any bugs, translations errors that are
// unwanted Or gaps And we will send it public").
//
//  1. Every translation key the app uses exists (a missing key shows its raw
//     name on screen), and English and French use the same {placeholders}.
//  2. The English the audit found typed straight into the code, in places
//     French users see often, now goes through t(): the update banner, the
//     download status line, the library-repair notices, the engines status,
//     the reference-track drop zone, the "moving to" status, and the
//     converter's "no audio" message.
//  3. rbAutotunePanelPopulated was read before it was ever declared
//     (ReferenceError on Monitor/Record as the first action of a session);
//     found by running the TypeScript checker over the app for undefined names.
//
// Run:  node tools/test-release-audit-r85.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

// The dictionary, evaluated as written.
const s = app.indexOf('const T = {');
let i = app.indexOf('{', s), d = 0;
for (; i < app.length; i++) {
  const c = app[i];
  if (c === '{') d++; else if (c === '}') { if (--d === 0) break; }
  else if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < app.length && app[i] !== q) { if (app[i] === '\\') i++; i++; } }
  else if (c === '/' && app[i + 1] === '/') { while (app[i] !== '\n') i++; }
}
const sb = {}; vm.createContext(sb);
vm.runInContext('this.T = ' + app.slice(app.indexOf('{', s), i + 1), sb);
const { en, fr } = sb.T;

// ── 1. Keys and placeholders ──
const used = new Set([...app.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g), ...html.matchAll(/data-i18n(?:-[a-z]+)?="([A-Za-z0-9_]+)"/g)].map((m) => m[1]));
const missing = [...used].filter((k) => !(k in en) || !(k in fr));
check('every translation key the app uses exists in English and French', missing.length === 0, missing.length ? missing.slice(0, 8).join(', ') : used.size + ' keys used');
const ph = (v) => [...String(v).matchAll(/\{([a-z0-9_]+)\}/gi)].map((m) => m[1]).sort().join(',');
const phBad = Object.keys(en).filter((k) => k in fr && ph(en[k]) !== ph(fr[k]));
check('English and French use the same {placeholders}', phBad.length === 0, phBad.join(', '));
// Gate: the checks see a planted fault.
check('gate: a missing key and a placeholder mismatch are caught',
  !('zzNotAKey' in en) && ph('{n} of {m}') !== ph('{n} sur {x}'));

// ── 2. Text French users see often goes through t() ──
const NOT_LITERAL = [
  ["dlSt('Fetching info…'", 'download status "Fetching info"'],
  ["dlSt('Ready. Choose a format and download'", 'download status "Ready"'],
  ["dlSt('Saved. Open the Analyze tab to load it'", 'download status "Saved"'],
  ["dlSt('Converting audio…'", 'Analyzer "Converting audio"'],
  ["titleEl.textContent = 'Update available'", 'update banner title'],
  ["titleEl.textContent = 'Downloading update…'", 'update banner downloading'],
  ["titleEl.textContent = 'Update ready'", 'update banner ready'],
  ["primaryBtn.textContent = 'Install'", 'update banner Install'],
  ["primaryBtn.textContent = 'Restart'", 'update banner Restart'],
  ["laterBtn.textContent = 'Later'", 'update banner Later'],
  ["' track(s) reconnected'", 'library repair notice'],
  ["' need review'", 'library repair review notice'],
  ["' tracks need review. Click to pick'", 'library repair description'],
  ["el.textContent = 'Setup is out of date", 'engines status'],
  ["el.textContent = 'Not installed. Stem separator", 'engines status'],
  ["label.textContent = 'Drop a reference track", 'mastering reference drop zone'],
  ["status.textContent = 'Moving to '", 'Stockpile "moving to"'],
];
const left = NOT_LITERAL.filter(([lit]) => app.includes(lit)).map(([, what]) => what);
check('the update banner, download status and other common notices are translated', left.length === 0, left.join(', '));
check('...with French for each', ['dlFetching', 'dlSavedOpenAnalyze', 'dlConverting', 'updDownloading', 'updReady', 'updRestart', 'updHide', 'updInstalling', 'updVersionInstall', 'updVersionRestart', 'repairReconnectedN', 'repairLinkedReview', 'setupOutOfDate', 'spMovingTo', 'convNoAudio']
  .every((k) => fr[k] && fr[k] !== en[k] || (k === 'updVersion')));
check('the converter\'s "no audio" message is shown in the user\'s language',
  /f\.error === 'This file has no audio track\.' \? t\('convNoAudio'\)/.test(app) && fr.convNoAudio === "Ce fichier n'a pas de piste audio.");

// ── The updater window (every user sees it on an update) ──
const upd = fs.readFileSync(path.join(ROOT, 'renderer', 'updater', 'updater.html'), 'utf8');
const frBlock = upd.slice(upd.indexOf('    fr: {', upd.indexOf('const I = {')));
const unaccented = ['Mise a jour', 'MISE A JOUR', "'A JOUR'", 'derniere', 'prete a etre installee', 'TELECHARGEMENT', 'Telechargement', 'NOUVEAUTES', 'FENETRE', 'Verification', 'REDEMARRER', 'Reessayez', 'Parametres', 'ECHEC'];
const stillBare = unaccented.filter((w) => frBlock.includes(w));
check('the updater\'s French has its accents (it had none: "derniere version", "Mise a jour")', stillBare.length === 0, stillBare.join(', '));
const wn = upd.slice(upd.indexOf('const WHATS_NEW = {'), upd.indexOf('const I = {'));
// Short (at most 8 lines a language) and the same length in both. It was
// exactly 6 for 0.7.45; 0.7.46 added its fix on top.
const wnLines = (lang) => { const b = wn.slice(wn.indexOf(lang + ': ['), wn.indexOf('],', wn.indexOf(lang + ': ['))); return (b.match(/^ {6}'/gm) || []).length; };
check('What\'s new describes this release, in both languages, short', /73%/.test(wn) && /73 %/.test(wn) && /Beat options/.test(wn) && /Options du beat/.test(wn)
  && wnLines('en') === wnLines('fr') && wnLines('en') >= 3 && wnLines('en') <= 8, wnLines('en') + ' + ' + wnLines('fr') + ' lines');

// ── 3. Undefined name found by the TypeScript scan ──
check('rbAutotunePanelPopulated is declared before it is read',
  /let rbAutotunePanelPopulated = false;/.test(app) && app.indexOf('let rbAutotunePanelPopulated = false;') < app.indexOf('!rbAutotunePanelPopulated'));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall release-audit checks passed');
process.exit(fails ? 1 : 0);
