// Round 84 security pass: "ALso work on security".
//
// 1. GET /file served ANY file on disk to anyone the local API guard lets
//    in, and the guard lets in every browser extension (Origin
//    chrome-extension://<any id>). So any other extension the user installed
//    with access to 127.0.0.1 could read documents, keys, browser profiles.
//    Every caller in the app and the Freq.Phull extension fetches audio
//    (players, stems, drag-out); /file now serves audio, video and pictures
//    only.
// 2. GET /open-folder handed its path to explorer.exe, which RUNS a program
//    when given one. Folders are opened; files are shown selected
//    (explorer /select,), never run.
// 3. The app's open-path IPC (shell.openPath, which also runs programs) now
//    opens folders and media only; anything else is shown in its folder.
//
// Run:  node tools/test-file-routes-r84.js
'use strict';
// The id Chromium gives the app's bundled extension folder (unpacked ids are
// derived from the folder path; see LOCAL API GUARD CORE). The test server's
// bundled copy is ROOT/extension, which it trusts.
function bundledExtId() {
  let s = require('path').resolve(__dirname, '..', 'extension');
  if (process.platform === 'win32' && /^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  const hex = require('crypto').createHash('sha256').update(Buffer.from(s, process.platform === 'win32' ? 'utf16le' : 'utf8')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const panel = fs.readFileSync(path.join(ROOT, 'extension', 'panel.js'), 'utf8');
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

// ── 1. Headless ──
const sb = { path, String };
vm.createContext(sb);
vm.runInContext(core(src, 'FILE ROUTE SAFETY CORE') + '\nthis.media = isServableMedia; this.reveal = revealCommand; this.netRefused = networkPathRefused;', sb);
// 4. Network paths: touching \\server\share makes Windows send the user's
//    NTLM hash to that server. Only the app (a NAS library) may use them.
const unc = ['\\\\192.0.2.1\\share\\x.wav', '//192.0.2.1/share/x.wav', '\\\\?\\UNC\\192.0.2.1\\s\\x.wav', '  \\\\host\\x.wav'];
check('network paths are refused for extensions and local callers', unc.every((p) => sb.netRefused(p, 'extension') && sb.netRefused(p, 'local')));
check('...but allowed for the app window (NAS libraries keep working)', unc.every((p) => !sb.netRefused(p, 'app')));
check('ordinary drive paths are never refused as network paths', ['C:\\Music\\a.wav', 'D:/x/b.mp3', 'beat.wav'].every((p) => !sb.netRefused(p, 'extension')));
for (const p of ['C:\\Music\\beat.wav', 'D:\\a\\b.MP3', 'x.flac', 'x.m4a', 'x.opus', 'x.ogg', 'x.aiff', 'x.mp4', 'x.webm', 'cover.JPG', 'x.png'])
  if (!sb.media(p)) check('media is served: ' + p, false);
check('every format the app makes or plays is servable', true);
for (const p of ['C:\\Users\\me\\Documents\\passwords.txt', 'C:\\Users\\me\\.ssh\\id_rsa', 'Login Data', 'x.wav.exe', 'x.json', 'x.db', 'C:\\a\\wav', '', null])
  if (sb.media(p)) check('not media is refused: ' + p, false);
check('documents, keys, databases and look-alikes are refused', true);
// Every format the converter can write must be servable (the converter
// result is played and dragged through /file).
const fmtExts = [...src.matchAll(/^\s+\w+:\s+\{ ext: '(\.\w+)'/gm)].map((m) => m[1]);
check('every converter output format is servable', fmtExts.length >= 8 && fmtExts.every((x) => sb.media('a' + x)), fmtExts.join(' '));
const w = sb.reveal('C:\\Users\\me\\evil.exe', false, 'win32');
check('a file is revealed, not run (explorer /select,)', w.cmd === 'explorer.exe' && w.args[0] === '/select,' && w.args[1] === 'C:\\Users\\me\\evil.exe');
check('a folder is opened', JSON.stringify(sb.reveal('C:\\Music', true, 'win32').args) === '["C:\\\\Music"]');
check('macOS reveals with open -R; Linux opens the parent folder',
  JSON.stringify(sb.reveal('/a/b.app', false, 'darwin').args) === '["-R","/a/b.app"]' && sb.reveal('/a/b.sh', false, 'linux').args[0] === '/a');

const mb = {};
vm.createContext(mb);
vm.runInContext(core(mainSrc, 'OPEN PATH SAFETY CORE') + '\nthis.act = openPathAction;', mb);
check('open-path: folders and audio open', mb.act('C:\\Music', true) === 'open' && mb.act('C:\\Music\\a.wav', false) === 'open');
check('open-path: programs and scripts are only revealed',
  ['C:\\x\\setup.exe', 'C:\\x\\a.bat', 'C:\\x\\a.cmd', 'C:\\x\\a.ps1', 'C:\\x\\a.lnk', 'C:\\x\\a.vbs', 'C:\\x\\a.wav.scr'].every((p) => mb.act(p, false) === 'reveal'));

// ── 2. Wiring ──
const fileRoute = src.slice(src.indexOf("app.get('/file'"), src.indexOf("app.get('/file'") + 1100);
check('/file checks the type before touching the disk', fileRoute.indexOf('isServableMedia(p)') > 0 && fileRoute.indexOf('isServableMedia(p)') < fileRoute.indexOf('existsSync'));
const ofRoute = src.slice(src.indexOf("app.get('/open-folder'"), src.indexOf("app.get('/open-folder'") + 900);
check('/file and /open-folder check network paths before touching the disk',
  fileRoute.indexOf('networkPathRefused(p, res.locals.apiCaller)') > 0 && fileRoute.indexOf('networkPathRefused(') < fileRoute.indexOf('existsSync')
  && ofRoute.indexOf('networkPathRefused(p, res.locals.apiCaller)') > 0 && ofRoute.indexOf('networkPathRefused(') < ofRoute.indexOf('existsSync'));
check('the guard records who is calling', /res\.locals\.apiCaller = d\.reason;/.test(src));
check('/open-folder goes through revealCommand only', /revealCommand\(p, fs\.statSync\(p\)\.isDirectory\(\), process\.platform\)/.test(ofRoute) && !/spawn\('explorer\.exe', \[p\]/.test(src));
check('open-path IPC goes through openPathAction', /ipcMain\.on\('open-path',[\s\S]{0,200}openPathAction\(p, isDir\)/.test(mainSrc) && !/ipcMain\.on\('open-path', \(_, p\) => shell\.openPath\(p\)\)/.test(mainSrc));
// Every /file caller fetches audio (stems, history tracks, downloads).
const callers = (app.match(/\/file\?path=/g) || []).length + (panel.match(/\/file\?path=/g) || []).length;
check('known /file callers unchanged (all audio)', callers === 6, String(callers));

// ── 3. Real server ──
let canRun = true;
try { require.resolve('express', { paths: [ROOT] }); } catch { try { require.resolve('express'); } catch { canRun = false; } }
function req(port, p, headers) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: headers || {} }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', (e) => resolve({ status: 0, body: e.message }));
    r.end();
  });
}
(async () => {
  if (!canRun) {
    console.log('  skip real-server checks: node_modules not installed');
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-files-'));
    const doc = path.join(work, 'passwords.txt');
    fs.writeFileSync(doc, 'my private notes');
    const wav = path.join(work, 'beat.wav');
    fs.writeFileSync(wav, 'RIFF....WAVEfmt ');
    const PORT = 47000 + Math.floor(Math.random() * 900);
    const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), USER_DATA: path.join(work, 'data'), RESOURCES_PATH: ROOT, FREQPHULL_NO_CRASH_REPORT: '1', FREQPHULL_API_TOKEN: 'tok' },
    });
    let log = '';
    srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
    try {
      for (let t = 0; t < 150 && !/listening on port/.test(log); t++) await new Promise((r) => setTimeout(r, 100));
      check('server started', /listening on port/.test(log));
      // Round 84 (later): the guard only trusts the user's own Freq.Phull
      // extension (known folders / approved ids), so another extension's
      // Origin is refused at the door. Its GETs carry
      // no Origin at all (Sec-Fetch-Site: none, measured in Round 81), so
      // those still pass the guard - which is why /file must limit itself.
      const otherExt = { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' };
      const ourExt = { Origin: 'chrome-extension://' + bundledExtId(), 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' };
      const extGet = { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'cors' };
      // The app hears about a refused extension (an old Freq.Phull copy).
      let sse = '';
      const evReq = http.get({ host: '127.0.0.1', port: PORT, path: '/events', headers: { 'X-FreqPhull-Token': 'tok' } }, (res) => res.on('data', (d) => { sse += d; }));
      evReq.on('error', () => {});
      await new Promise((r) => setTimeout(r, 300));
      let r = await req(PORT, '/health', otherExt);
      check('another extension (Origin) is refused at the guard', r.status === 403, String(r.status));
      for (let t = 0; t < 20 && !/event: extension-refused/.test(sse); t++) await new Promise((res) => setTimeout(res, 100));
      check('...and the app is told once (old Freq.Phull copy hint)', (sse.match(/event: extension-refused/g) || []).length === 1, sse.slice(0, 80));
      await req(PORT, '/health', otherExt); await new Promise((res) => setTimeout(res, 200));
      check('...only once per run', (sse.match(/event: extension-refused/g) || []).length === 1);
      evReq.destroy();
      r = await req(PORT, '/health', ourExt);
      check('the Freq.Phull extension (bundled folder) is let in', r.status === 200, String(r.status));
      r = await req(PORT, '/health', extGet);
      check('gate: an Origin-less extension GET still passes the guard (why /file must limit itself)', r.status === 200, String(r.status));
      r = await req(PORT, '/file?path=' + encodeURIComponent(doc), extGet);
      check('THE HOLE: another extension reading a document -> 403, no data', r.status === 403 && !/private notes/.test(r.body), String(r.status));
      r = await req(PORT, '/file?path=' + encodeURIComponent(doc), { 'X-FreqPhull-Token': 'tok' });
      check('...refused even for the app itself (no caller needs it)', r.status === 403, String(r.status));
      r = await req(PORT, '/file?path=' + encodeURIComponent(wav), ourExt);
      check('audio is still served', r.status === 200 && /RIFF/.test(r.body), String(r.status));
      r = await req(PORT, '/file?path=' + encodeURIComponent(path.join(work, 'gone.wav')), { 'X-FreqPhull-Token': 'tok' });
      check('a missing audio file is still a 404', r.status === 404, String(r.status));
      check('refusals are logged', /Refused \/file \(not audio, video or a picture\)/.test(log));
      // 192.0.2.1 is a documentation address: nothing answers, so a missing
      // check would show up as a slow 404 instead of an instant 403.
      for (const [route, hdr] of [['/file', ourExt], ['/file', extGet], ['/open-folder', ourExt], ['/open-folder', extGet]]) {
        r = await req(PORT, route + '?path=' + encodeURIComponent('\\\\192.0.2.1\\share\\x.wav'), hdr);
        check('network path via ' + route + ' (' + (hdr.Origin ? 'extension with Origin' : 'extension GET') + ') -> 403', r.status === 403 && /Network paths/.test(r.body), String(r.status));
      }
    } finally {
      srv.kill();
      await new Promise((r) => setTimeout(r, 300));
      try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    }
  }
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall file-route checks passed');
  process.exit(fails ? 1 : 0);
})();
