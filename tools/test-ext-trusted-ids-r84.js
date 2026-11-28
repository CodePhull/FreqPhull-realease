// Round 84: the server lets in only the user's own Freq.Phull extension -
// without changing anybody's extension id.
//
// Before, the local API guard accepted chrome-extension://<any id>, so any
// other extension with access to 127.0.0.1 could start downloads, moves or
// deletes. A fixed manifest "key" was tried first and rejected: it changes the
// id of every copy already installed, and Chrome then needs a remove + re-load
// instead of the usual "restart the browser".
//
// Now: an unpacked extension's id is sha256 of the folder path it was loaded
// from (Windows: UTF-16 path, drive letter upper-cased, otherwise
// case-sensitive). The server trusts the ids of the folders it knows (the one
// it set up, its bundled copy, each as stored and as the disk spells it) and
// ids the user allowed in the app window. Only the app window can allow, and
// only an id that has just been refused.
//
// Run:  node tools/test-ext-trusted-ids-r84.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const aj = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const panel = fs.readFileSync(path.join(ROOT, 'extension', 'panel.js'), 'utf8');
const content = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function core(text, name) {
  const s = text.indexOf('// ─── BEGIN ' + name + ' ───'), e = text.indexOf('// ─── END ' + name + ' ───');
  if (s < 0 || e < 0) throw new Error(name + ' markers not found');
  return text.slice(s, e);
}

// ── 1. The id formula ──
const sb = { String, path, crypto, Buffer };
vm.createContext(sb);
vm.runInContext(core(src, 'LOCAL API GUARD CORE') + '\nthis.idFor = extensionIdForPath; this.idOf = extensionIdOfOrigin; this.dec = localApiDecision;', sb);
// Ids Chromium (Electron 28) reported for these folders - recorded from a
// real load, so the formula is checked against Chromium, not against itself.
const BASE = 'C:\\Users\\Knights Zody\\AppData\\Local\\Temp\\claude\\C--Users-Knights-Zody-Desktop-Knights-Knights-Dev-Test-Dev-tester\\83f5fdf8-f32f-435d-aba3-acb6834de6ed\\scratchpad\\pathid-test';
const MEASURED = [
  [BASE + '\\Freq.Phull Extension', 'dkciicjgpbghehdbaodpolobiedkglce'],
  ['c' + BASE.slice(1) + '\\Freq.Phull Extension', 'dkciicjgpbghehdbaodpolobiedkglce'],      // drive letter case: same id
  [(BASE + '\\Freq.Phull Extension').toLowerCase(), 'mpcbpfpdkmfjjllmeigppmbhpifofajc'],      // the rest: case-sensitive
  [BASE + '\\UPPER Case\\Freq.Phull Extension', 'ibfoeaejkjkbaodaoeaebgmijmkfnnof'],
  [(BASE + '\\UPPER Case\\Freq.Phull Extension').toLowerCase(), 'gciilbcjcemppocbodnbceaalfbolfpj'],
];
check('the folder -> id formula matches the ids Chromium gave (5 folders/spellings)', MEASURED.every(([p, id]) => sb.idFor(p, 'win32') === id),
  MEASURED.map(([p, id]) => sb.idFor(p, 'win32') === id ? 'ok' : 'got ' + sb.idFor(p, 'win32')).join(' '));
check('origin -> id: only the chrome-extension://<32 a-p> shape', sb.idOf('chrome-extension://dkciicjgpbghehdbaodpolobiedkglce') === 'dkciicjgpbghehdbaodpolobiedkglce'
  && sb.idOf('chrome-extension://dkciicjgpbghehdbaodpolobiedkglcex') === null && sb.idOf('chrome-extension://dkciicjgpbghehdbaodpolobiedkglce.evil.example') === null
  && sb.idOf('moz-extension://1b2c3d4e-0000-1111-2222-333344445555') === null && sb.idOf('https://www.youtube.com') === null && sb.idOf(null) === null);

// ── 2. The guard ──
const mine = 'dkciicjgpbghehdbaodpolobiedkglce', other = 'abcdefghijklmnopabcdefghijklmnop';
const dec = (origin, trusted) => sb.dec({ host: '127.0.0.1:47891', origin, 'sec-fetch-site': 'cross-site' }, 'POST', '/download', 'tok', 47891, trusted);
check('a trusted extension is let in', dec('chrome-extension://' + mine, new Set([mine])).allow);
const r = dec('chrome-extension://' + other, new Set([mine]));
check('another extension is refused, and the refusal names its id (for the Allow notice)', !r.allow && r.extId === other, r.reason);
check('Firefox / Safari / websites are refused and never offered for approval',
  ['moz-extension://1b2c3d4e-0000-1111-2222-333344445555', 'safari-web-extension://x', 'https://www.youtube.com', 'null'].every((o) => { const d = dec(o, new Set([mine])); return !d.allow && !d.extId; }));
check('no trusted set -> no extension is let in', !dec('chrome-extension://' + mine, undefined).allow);

// ── 3. Wiring and no id change ──
check('the manifest has NO fixed key (existing installs keep their id; updating stays "restart the browser")', !('key' in manifest));
check('the server trusts the set-up folder, the bundled copy (each also as the disk spells it) and approved ids',
  /add\(readExtInstallPath\(\)\)/.test(src) && /add\(bundledExtensionDir\(\)\)/.test(src) && /fs\.realpathSync\.native\(p\)/.test(src) && /for \(const id of readApprovedExtIds\(\)\) ids\.add\(id\)/.test(src));
check('every origin check uses the trusted set (guard, CORS, /events)',
  /localApiDecision\(req\.headers, req\.method, req\.path, LOCAL_API_TOKEN, PORT, trustedExtensionIds\(\)\)/.test(src)
  && /cors\(\{ origin: \(origin, cb\) => cb\(null, !!origin && isTrustedExtensionOrigin\(origin\)\) \}\)/.test(src)
  && /\.\.\.\(isTrustedExtensionOrigin\(req\.headers\.origin\) \?/.test(src) && !/EXTENSION_ORIGIN_RE/.test(src));
check('setting up the extension in a new folder trusts it at once', /cur\.extension_path = dest;[\s\S]{0,200}_trustedExtIds = null;/.test(src));
check('the update notice is back to "restart the browser" (no re-load step)', !/idChanged/.test(src + aj) && !/extReloadOnce/.test(aj));
check('the app shows the Allow notice and approves through /extension/approve',
  /addEventListener\('extension-refused', \(ev\) => \{[\s\S]{0,400}fetch\(API \+ '\/extension\/approve', \{ method: 'POST'/.test(aj));
for (const k of ['extApproveAsk', 'extApproved'])
  check(k + ' exists in English and French', (aj.match(new RegExp('\\b' + k + ":'", 'g')) || []).length === 2);

// Panel (measured in Edge 156: a guard 403 shows the banner while the panel says "Engine online").
const bs = panel.indexOf('// ─── BEGIN BROWSER NOTES CORE ───'), be = panel.indexOf('// ─── END BROWSER NOTES CORE ───');
const pb = { String };
vm.createContext(pb);
vm.runInContext("const API='http://127.0.0.1:47891';\n" + panel.slice(bs, be) + '\nthis.refusal = isGuardRefusal;', pb);
check('panel: a guard 403 from the app is recognised', pb.refusal('http://127.0.0.1:47891/download', 403, { error: 'Forbidden' }));
check('panel: ...but not a route\'s own 403, another host, or another status',
  !pb.refusal('http://127.0.0.1:47891/file?path=x', 403, { error: 'Only audio, video and picture files can be served' }) && !pb.refusal('https://api.github.com/x', 403, { error: 'Forbidden' }) && !pb.refusal('http://127.0.0.1:47891/x', 500, { error: 'Forbidden' }));
check('panel: every fetch to the app goes through the refusal check', /window\.fetch=function\(u,o\)\{\s*return _fetch\(u,o\)\.then/.test(panel) && panel.indexOf('window.fetch=function') < panel.indexOf("fetch(API+'/client-error'"));
check('panel: the banner points at the app\'s Allow notice and survives going online (own class)',
  /div\.className='refused-msg';/.test(panel) && /click the "asked to connect" notice/.test(panel) && /\.offline-msg,\.refused-msg\{/.test(fs.readFileSync(path.join(ROOT, 'extension', 'panel.css'), 'utf8')));
check('panel: the Brave hint only shows in Brave', /\(IS_BRAVE\?'<br><br><b>Using Brave\?<\/b>/.test(panel) && /navigator\.brave\.isBrave\(\)/.test(panel));
check('content.js (runs inside YouTube) never calls the app - only extension pages do, so site blockers and local-network prompts do not apply to it',
  !/127\.0\.0\.1|localhost|fetch\(|XMLHttpRequest|EventSource|WebSocket/.test(content));

// ── 4. Real Chromium (if Electron is around): the formula on live loads ──
const resRoots = [ROOT, process.env.FREQPHULL_TEST_RES].filter(Boolean);
const electron = resRoots.map((x) => path.join(x, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')).find((p) => fs.existsSync(p));
function chromiumId(dir, work) {
  const mainJs = path.join(work, 'main.js');
  if (!fs.existsSync(mainJs)) fs.writeFileSync(mainJs, "const { app, session } = require('electron');\napp.whenReady().then(async () => {\n  try { const e = await session.defaultSession.loadExtension(process.argv[process.argv.length - 1]); console.log('CHROMIUM_ID ' + e.id); }\n  catch (e) { console.log('LOAD_ERROR ' + e.message); }\n  app.quit();\n});\n");
  // Any value of ELECTRON_RUN_AS_NODE (even empty) makes Electron plain Node.
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  // 0.7.49: one full gauntlet got no id at all from the first launch (the
  // second, same run, was right; every re-run passed). A launch that prints
  // no id is retried once and its output shown; a WRONG id still fails.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const out = spawnSync(electron, [mainJs, dir], { encoding: 'utf8', timeout: 60000, env });
    const id = (String(out.stdout || '').match(/CHROMIUM_ID ([a-p]{32})/) || [])[1];
    if (id) return id;
    console.log('  note: Electron launch ' + attempt + ' gave no id (status ' + out.status + (out.error ? ', ' + out.error.code : '') + '): ' +
      String((out.stdout || '') + (out.stderr || '')).replace(/\s+/g, ' ').slice(-300));
  }
  return null;
}

// ── 5. Real server, with its own home folder (the real settings are never touched) ──
let canRun = true;
try { require.resolve('express', { paths: [ROOT] }); } catch { try { require.resolve('express'); } catch { canRun = false; } }
function req(port, p, method, headers, body) {
  return new Promise((resolve) => {
    const rq = http.request({ host: '127.0.0.1', port, path: p, method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    rq.on('error', (e) => resolve({ status: 0, body: e.message }));
    rq.end(body ? JSON.stringify(body) : undefined);
  });
}
(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-extids-'));
  try {
    if (!electron) console.log('  skip Chromium checks: no node_modules/electron (set FREQPHULL_TEST_RES)');
    else {
      const a = path.join(work, 'Freq.Phull Extension'), b = path.join(work, 'Other Place', 'ext');
      for (const d of [a, b]) fs.cpSync(path.join(ROOT, 'extension'), d, { recursive: true });
      const ia = chromiumId(a, work), ib = chromiumId(b, work);
      check('Chromium: the id of a live load equals the formula (folder 1)', ia && ia === sb.idFor(a, process.platform), ia + ' vs ' + sb.idFor(a, process.platform));
      check('Chromium: ...folder 2 (so a folder the app knows is recognised before any request)', ib && ib === sb.idFor(b, process.platform), ib + ' vs ' + sb.idFor(b, process.platform));
      check('gate: two folders give two different ids (the id really is folder-based)', ia && ib && ia !== ib);
    }
    if (!canRun) { console.log('  skip real-server checks: node_modules not installed'); return; }
    const home = path.join(work, 'home');
    const setupDir = path.join(work, 'Freq.Phull Extension');
    fs.mkdirSync(path.join(home, 'AppData', 'Roaming', 'freqphull'), { recursive: true });
    fs.mkdirSync(setupDir, { recursive: true });
    fs.writeFileSync(path.join(home, 'AppData', 'Roaming', 'freqphull', 'settings.json'), JSON.stringify({ extension_path: setupDir }));
    const PORT = 47000 + Math.floor(Math.random() * 900);
    const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, USERPROFILE: home, HOME: home, PORT: String(PORT), USER_DATA: path.join(work, 'data'), RESOURCES_PATH: ROOT, FREQPHULL_NO_CRASH_REPORT: '1', FREQPHULL_API_TOKEN: 'tok' },
    });
    let log = '';
    srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
    try {
      for (let t = 0; t < 150 && !/listening on port/.test(log); t++) await new Promise((x) => setTimeout(x, 100));
      check('server started (own home folder)', /listening on port/.test(log));
      const ext = (id) => ({ Origin: 'chrome-extension://' + id, 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'cors' });
      const setupId = sb.idFor(setupDir, process.platform), bundledId = sb.idFor(path.join(ROOT, 'extension'), process.platform);
      let x = await req(PORT, '/health', 'GET', ext(setupId));
      check('the copy in the folder the app set up is let in, no questions', x.status === 200, String(x.status));
      x = await req(PORT, '/health', 'GET', ext(bundledId));
      check('the app\'s bundled copy is let in', x.status === 200, String(x.status));
      let sse = '';
      const ev = http.get({ host: '127.0.0.1', port: PORT, path: '/events', headers: { 'X-FreqPhull-Token': 'tok' } }, (res) => res.on('data', (d) => { sse += d; }));
      ev.on('error', () => {});
      await new Promise((z) => setTimeout(z, 300));
      const stranger = 'bcdefghijklmnopabcdefghijklmnopa';
      x = await req(PORT, '/download', 'POST', ext(stranger), {});
      check('an unknown extension is refused', x.status === 403 && /Forbidden/.test(x.body), String(x.status));
      for (let t = 0; t < 20 && !/extension-refused/.test(sse); t++) await new Promise((z) => setTimeout(z, 100));
      check('...and the app window is asked about it (with its id)', /event: extension-refused\ndata: \{"id":"bcdefghijklmnopabcdefghijklmnopa"\}/.test(sse), sse.slice(0, 90));
      await req(PORT, '/download', 'POST', ext(stranger), {}); await new Promise((z) => setTimeout(z, 200));
      check('...once per run', (sse.match(/event: extension-refused/g) || []).length === 1);
      ev.destroy();
      x = await req(PORT, '/extension/approve', 'POST', ext(setupId), { id: stranger });
      check('a trusted extension cannot approve another one', x.status === 403, String(x.status));
      x = await req(PORT, '/extension/approve', 'POST', { 'Sec-Fetch-Site': 'none' }, { id: stranger });
      check('an Origin-less caller (any extension\'s GET-style request) cannot approve', x.status === 403, String(x.status));
      x = await req(PORT, '/extension/approve', 'POST', { 'X-FreqPhull-Token': 'tok' }, { id: 'cdefghijklmnopabcdefghijklmnopab' });
      check('the app cannot approve an id that never asked', x.status === 400, String(x.status));
      x = await req(PORT, '/extension/approve', 'POST', { 'X-FreqPhull-Token': 'tok' }, { id: stranger });
      check('the app window approves it', x.status === 200, String(x.status));
      x = await req(PORT, '/download', 'POST', ext(stranger), {});
      check('...and it is let in from then on', x.status !== 403, String(x.status));
      const saved = JSON.parse(fs.readFileSync(path.join(home, 'AppData', 'Roaming', 'freqphull', 'settings.json'), 'utf8'));
      check('the approval is remembered next to extension_path (settings kept)', Array.isArray(saved.extension_ids_approved) && saved.extension_ids_approved.includes(stranger) && saved.extension_path === setupDir);
    } finally {
      srv.kill();
      await new Promise((z) => setTimeout(z, 300));
    }
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    console.log(fails ? '\n' + fails + ' FAILED' : '\nall trusted-extension checks passed');
    process.exit(fails ? 1 : 0);
  }
})();
