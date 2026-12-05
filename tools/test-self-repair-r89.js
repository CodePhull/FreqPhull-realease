// 0.7.49: "Make sure everything has a gateway that fixes it themselves" and
// "make sure it can pop a notification to tell people what to do in case it
// happens and clearly lead them to something".
//
// SELF REPAIR (server.js) finds what stops the app working and fixes what it
// can by itself (yt-dlp, ffmpeg/ffprobe, the YouTube helper); what only the
// user can fix (antivirus, a full drive) becomes a notification with a button
// that opens the right Windows page. SELF REPAIR NOTICE CORE (app.js) turns
// each event into that notification.
//
// Runs headless: the real cores and the real repair runner, extracted with
// vm, with the network, disk and tools stubbed. Gates: the pre-0.7.49 bin()
// (bundled copy only) does not find the repaired copy, and a spawn failure
// used to schedule nothing.
//
// Run:  node tools/test-self-repair-r89.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name);
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const cut = (src, a, b) => { const s = src.indexOf(a), e = src.indexOf(b, s + 1); if (s < 0 || e < 0) throw new Error(a + ' not found'); return src.slice(s, e); };

// ── 1. What is wrong (SELF REPAIR CORE) ──
const sb = { Math, Array };
vm.createContext(sb);
vm.runInContext(cut(server, '// ─── BEGIN SELF REPAIR CORE ───', '// ─── END SELF REPAIR CORE ───') +
  '\nthis.f = { selfRepairProblems, pickFfmpegAssets, WINDOWS_PAGES, SELF_REPAIR_TOOLS };', sb);
const F = sb.f;
const NOW = 1e12, all = { 'yt-dlp': true, ffmpeg: true, ffprobe: true };
const P = (s) => JSON.parse(JSON.stringify(F.selfRepairProblems(Object.assign({ present: all, now: NOW, repairedAt: {}, freeGb: 50, jsRuntimeOk: true }, s))));
check('everything in place: nothing to do', P({}).length === 0);
check('yt-dlp missing: repaired automatically', JSON.stringify(P({ present: Object.assign({}, all, { 'yt-dlp': false }) })) === '[{"id":"tool-missing","tool":"yt-dlp","auto":true}]');
check('gone again within a day of a repair: antivirus advice, no endless re-download',
  JSON.stringify(P({ present: Object.assign({}, all, { ffmpeg: false }), repairedAt: { ffmpeg: NOW - 3600e3 } })) === '[{"id":"antivirus","tool":"ffmpeg","auto":false}]');
check('...but a day later it is downloaded again', P({ present: Object.assign({}, all, { ffmpeg: false }), repairedAt: { ffmpeg: NOW - 25 * 3600e3 } })[0].id === 'tool-missing');
check('present but would not start (spawn ENOENT/EPERM): antivirus advice', JSON.stringify(P({ spawnFailed: ['yt-dlp'] })) === '[{"id":"antivirus","tool":"yt-dlp","auto":false}]');
check('missing AND failed to start: one repair, not two problems', P({ present: Object.assign({}, all, { 'yt-dlp': false }), spawnFailed: ['yt-dlp'] }).length === 1);
check('drive almost full: advice with the free space', JSON.stringify(P({ freeGb: 0.24 })) === '[{"id":"disk-low","auto":false,"freeGb":0.2}]');
check('free space unknown: no advice', P({ freeGb: null }).length === 0);
check('YouTube helper missing: reinstalled; not checked yet: left alone', P({ jsRuntimeOk: false })[0].id === 'js-runtime' && P({ jsRuntimeOk: undefined }).length === 0);
check('only two fixed Windows pages can be opened', JSON.stringify(F.WINDOWS_PAGES) === '{"storage":"ms-settings:storagesense","security":"windowsdefender://threat"}');
{
  const a = F.pickFfmpegAssets([{ name: 'ffmpeg-master-latest-win64-gpl-shared.zip' }, { name: 'checksums.sha256' }, { name: 'ffmpeg-master-latest-win64-gpl.zip' }]);
  check('the ffmpeg download: the static win64 build and its checksum list', a.zip && a.zip.name === 'ffmpeg-master-latest-win64-gpl.zip' && a.sums && a.sums.name === 'checksums.sha256');
  check('...and nothing when the release has neither', F.pickFfmpegAssets(null).zip === null && F.pickFfmpegAssets([{ name: 'x' }]).sums === null);
}
{
  // The checksum line format BtbN publishes, read by the yt-dlp updater's checksumFor.
  const s2 = {}; vm.createContext(s2);
  vm.runInContext(cut(server, 'function checksumFor(', '\n}\n') + '\n}\nthis.c = checksumFor;', s2);
  const sha = 'a'.repeat(64);
  check('the published checksum is found for the zip', s2.c('b'.repeat(64) + '  ffmpeg-n7.1-latest-win64-gpl-7.1.zip\n' + sha + '  ffmpeg-master-latest-win64-gpl.zip\n', 'ffmpeg-master-latest-win64-gpl.zip') === sha);
}

// ── 2. bin(): the repaired copy is used, a missing tool asks for a repair ──
function makeBin(src, files) {
  const asked = [];
  const s = {
    path: path.win32, DATA: 'C:\\U\\freqphull', process: { platform: 'win32' },
    fs: { existsSync: (p) => files.includes(p) },
    userYtdlpPath: () => null,
    binBundled: (name) => (files.includes('B:\\' + name + '.exe') ? 'B:\\' + name + '.exe' : name),
    scheduleSelfRepair: (t) => asked.push(t || '(missing)'),
  };
  vm.createContext(s);
  vm.runInContext(src + '\nthis.bin = bin;', s);
  return { bin: s.bin, asked };
}
const newBin = cut(server, 'function binResolve(name) {', '\nfunction binBundled(');
const oldBin = 'function bin(name) { return binBundled(name); }';
const REPAIRED = 'C:\\U\\freqphull\\bin\\ffmpeg.exe';
{
  const o = makeBin(oldBin, [REPAIRED]);
  check('gate: the old bin() does not find the repaired copy', o.bin('ffmpeg') === 'ffmpeg');
  const n = makeBin(newBin, [REPAIRED]);
  check('bundled ffmpeg gone, repaired copy there: it is used', n.bin('ffmpeg') === REPAIRED && n.asked.length === 0);
  const m = makeBin(newBin, []);
  check('no copy anywhere: falls back to PATH and asks for a repair', m.bin('ffprobe') === 'ffprobe' && m.asked.length === 1);
  const k = makeBin(newBin, ['B:\\yt-dlp.exe']);
  check('bundled copy present: used, no repair asked', k.bin('yt-dlp') === 'B:\\yt-dlp.exe' && k.asked.length === 0);
  const both = makeBin(newBin, [REPAIRED, 'B:\\ffmpeg.exe']);
  check('a repaired (or hand-placed) ffmpeg wins over a bundled copy that may be blocked', both.bin('ffmpeg') === REPAIRED);
  const z = makeBin(newBin, []);
  check('python and other names never trigger a repair', z.bin('deno') === 'deno' && z.asked.length === 0);
}

// ── 3. The repair runner, with the network and tools stubbed ──
function runner(opts) {
  const events = [], reports = [];
  // checking: a startup/daily check already running; it ends after opts.checkEndsAfter waits (never if null)
  const ytState = { checking: !!opts.checking }; let waits = 0;
  const present = Object.assign({ 'yt-dlp': true, ffmpeg: true, ffprobe: true }, opts.present);
  let now = 1e12;
  const s = {
    path: path.win32, os: { tmpdir: () => 'T:' }, Buffer, Promise, JSON, Date: { now: () => now }, Set, Object, Error, String, Number, Math,
    process: { platform: 'win32' },
    DATA: 'C:\\U', USER_BIN: 'C:\\U\\bin', USER_YTDLP: 'C:\\U\\bin\\yt-dlp.exe',
    fs: { existsSync: (p) => (p === 'C:\\U\\bin\\yt-dlp.exe' ? present['yt-dlp'] : true), statfsSync: () => ({ bavail: (opts.freeGb || 50) * 1073741824, bsize: 1 }) },
    binResolve: (n) => (present[n] ? 'C:\\bin\\' + n + '.exe' : n),
    jsRuntimeState: { status: 'ok' }, ytdlpUpdateState: ytState,
    broadcastEvent: (type, d) => events.push(type + ':' + d.id + ':' + (d.tool || '') + ':' + d.state),
    slog() {}, report: (c) => reports.push(c),
    // like the real one: while a check runs, it returns at once with nothing downloaded
    checkAndUpdateYtdlp: async () => { if (ytState.checking) return { lastResult: null }; if (opts.ytdlpFails) return { lastResult: 'offline' }; present['yt-dlp'] = true; return {}; },
    ensureDeno: async () => ({ status: 'ok' }),
    setTimeout: (fn) => { waits++; if (opts.checkEndsAfter != null && waits >= opts.checkEndsAfter) ytState.checking = false; fn(); },
  };
  vm.createContext(s);
  vm.runInContext(cut(server, '// ─── BEGIN SELF REPAIR CORE ───', "app.get('/repair/status'") +
    '\nrepairFfmpeg = async function () { if (OPTS.ffmpegFails) throw new Error("offline"); PRESENT.ffmpeg = true; PRESENT.ffprobe = true; };' +
    '\nthis.check = selfRepairCheck; this.schedule = scheduleSelfRepair;', Object.assign(s, { OPTS: opts, PRESENT: present }));
  return { s, events, reports, tick: (ms) => { now += ms; } };
}
const flush = () => new Promise((r) => setImmediate(r));
(async () => {
  {
    const r = runner({ present: { 'yt-dlp': false } });
    await r.s.check('startup'); await flush();
    check('yt-dlp missing: "repairing" then "fixed" notifications', r.events.join(',') === 'self-repair:tool-missing:yt-dlp:start,self-repair:tool-missing:yt-dlp:done', r.events.join(','));
  }
  {
    const r = runner({ present: { ffmpeg: false, ffprobe: false } });
    await r.s.check('startup'); await flush();
    check('ffmpeg and ffprobe missing: ONE download, not two', r.events.join(',') === 'self-repair:tool-missing:ffmpeg:start,self-repair:tool-missing:ffmpeg:done', r.events.join(','));
  }
  {
    const r = runner({ present: { 'yt-dlp': false }, ytdlpFails: true });
    await r.s.check('startup'); await flush();
    check('a failed repair says so (with Try again) and is reported', r.events.join(',') === 'self-repair:tool-missing:yt-dlp:start,self-repair:tool-missing:yt-dlp:failed' && r.reports[0] === 'self-repair.failed', r.events.join(','));
    r.events.length = 0;
    await r.s.check('missing'); await flush();
    check('...not retried by itself for 10 minutes (no notification storm while offline)', r.events.length === 0, r.events.join(','));
    await r.s.check('manual'); await flush();
    check('...but Try again / Repair everything always runs it', r.events.join(',').includes(':start'), r.events.join(','));
    r.events.length = 0; r.tick(11 * 60e3);
    await r.s.check('missing'); await flush();
    check('...and after 10 minutes it tries again by itself', r.events.join(',').includes(':start'));
  }
  {
    const r = runner({});
    r.s.schedule('yt-dlp'); await flush();
    check('a tool that would not start: antivirus advice (gate: the old call sites scheduled nothing)', r.events.join(',') === 'self-repair:antivirus:yt-dlp:advice', r.events.join(','));
    r.s.schedule('yt-dlp'); await flush();
    check('...shown once per session, not on every failed download', r.events.length === 1);
    r.events.length = 0;
    await r.s.check('manual'); await flush();
    check('Repair now on a blocked tool downloads a fresh copy (not the same advice again)', r.events.join(',') === 'self-repair:tool-blocked:yt-dlp:start,self-repair:tool-blocked:yt-dlp:done', r.events.join(','));
  }
  {
    const r = runner({});
    r.s.jsRuntimeState.status = 'downloading';
    await r.s.check('startup'); await flush();
    check('YouTube helper still downloading: no repair, no "failed" notice (gate: it was counted as missing)', r.events.length === 0, r.events.join(','));
    r.s.jsRuntimeState.status = 'missing';
    await r.s.check('startup'); await flush();
    check('...but a failed install is repaired', r.events.join(',') === 'self-repair:js-runtime::start,self-repair:js-runtime::done', r.events.join(','));
  }
  {
    const g = runner({ present: { 'yt-dlp': false }, checking: true, checkEndsAfter: null });
    await g.s.check('startup'); await flush();
    check('gate: a yt-dlp repair while the update check runs, and the check never ends -> "failed" (the stub returns at once, like the real one)', g.events.join(',').endsWith(':failed'), g.events.join(','));
    const w = runner({ present: { 'yt-dlp': false }, checking: true, checkEndsAfter: 3 });
    await w.s.check('startup'); await flush();
    check('a yt-dlp repair while the update check runs waits for it, then downloads (no false "failed")', w.events.join(',') === 'self-repair:tool-missing:yt-dlp:start,self-repair:tool-missing:yt-dlp:done', w.events.join(','));
  }
  {
    const r = runner({ freeGb: 0.3 });
    await r.s.check('startup'); await flush();
    check('drive almost full: advice', r.events.join(',') === 'self-repair:disk-low::advice', r.events.join(','));
  }

  // ── 4. The notification: text, and a button that leads somewhere ──
  const dict = (lang) => {
    const i = app.indexOf(lang === 'en' ? "    selfHealFailed:'Automatic engine" : "    selfHealFailed:'Échec de la réparation");
    const block = app.slice(i, i + 20000), out = {};
    for (const m of block.matchAll(/^    ((?:sr|rc)\w+):(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"),$/gm)) out[m[1]] = m[2] != null ? m[2] : m[3];
    return out;
  };
  const EN = dict('en'), FR = dict('fr');
  const keys = [...new Set([...app.matchAll(/'((?:sr|rc)[A-Z]\w+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('_')))]
    .concat(['rcUse_ytdlp', 'rcUse_ffmpeg', 'rcUse_ffprobe', 'rcSource_bundled', 'rcSource_repaired', 'rcSource_rescued']);
  check('every notification text exists in English and French (' + keys.length + ' keys)', keys.length >= 70 && keys.every((k) => EN[k] && FR[k]), keys.filter((k) => !EN[k] || !FR[k]).join(','));
  const nb = {}; vm.createContext(nb);
  vm.runInContext(cut(app, '// ─── BEGIN SELF REPAIR NOTICE CORE ───', '// ─── END SELF REPAIR NOTICE CORE ───') + '\nthis.n = selfRepairNotice;', nb);
  for (const [lang, D] of [['en', EN], ['fr', FR]]) {
    const n = (d) => nb.n(d, (k) => D[k]);
    const disk = n({ id: 'disk-low', state: 'advice', freeGb: 0.2 });
    const av = n({ id: 'antivirus', tool: 'yt-dlp', state: 'advice' });
    const fail = n({ id: 'tool-missing', tool: 'ffmpeg', state: 'failed', error: 'offline' });
    const start = n({ id: 'tool-missing', tool: 'yt-dlp', state: 'start' });
    const fresh = n({ id: 'tool-blocked', tool: 'ffmpeg', state: 'start' });
    check(lang + ': a fresh download of a blocked tool says so', fresh.text === D.srStartBlocked.replace('{tool}', 'ffmpeg'));
    const done = n({ id: 'tool-missing', tool: 'yt-dlp', state: 'done' });
    check(lang + ': full drive -> stays up, button opens Storage settings', disk.action === 'storage' && disk.ms === 0 && disk.text.includes(lang === 'fr' ? '0,2' : '0.2') && disk.label === D.srBtnStorage);
    check(lang + ': antivirus -> stays up, button opens Windows Security, names the tool', av.action === 'security' && av.ms === 0 && av.text.startsWith('yt-dlp') && av.label === D.srBtnSecurity);
    check(lang + ': failed -> a warning (not reported a second time) with Try again and the reason', fail.type === 'warn' && fail.action === 'retry' && fail.text.includes('offline') && fail.text.includes('ffmpeg'));
    check(lang + ': repairing / fixed -> short notices, no button', start.type === 'info' && !start.action && done.type === 'done' && !done.action && done.ms > 0);
    check(lang + ': no placeholder left in any text', [disk, av, fail, start, done].every((x) => !/\{\w+\}/.test(x.text)));
  }
  check('progress events make no toast (one per 10% would bury the stack)', nb.n({ id: 'tool-missing', tool: 'ffmpeg', state: 'progress', pct: 40 }, (k) => k) === null);

  // ── 5. Wiring ──
  const blocks = [...server.matchAll(/if \(SPAWN_ENOENT_RE\.test\([^)]*\)\) \{\s*\n\s*scheduleSelfRepair\('(yt-dlp|ffmpeg)'\);/g)].length;
  const allBranches = [...server.matchAll(/if \(SPAWN_ENOENT_RE\.test\([^)]*\)\) \{/g)].length;
  check('every "missing or blocked" error starts a repair (' + blocks + '+1 of ' + allBranches + ')', blocks + 1 === allBranches && /if \(SPAWN_ENOENT_RE\.test\(msg\)\) \{ scheduleSelfRepair\('ffmpeg'\);/.test(server));
  check('...and tells the user it is being repaired', (server.match(/\+ SELF_REPAIR_NOTE;/g) || []).length === allBranches);
  check('/repair/open only opens the fixed pages and two fixed folders',
    /const folder = page === 'tools-folder' \? USER_BIN : page === 'app-folder' \? path\.dirname\(RES\) : null;/.test(server)
    && /const target = WINDOWS_PAGES\[page\];\s*if \(!target/.test(server));
  check("ffmpeg is unpacked with Windows' own tar.exe, by full path (Git's GNU tar on PATH cannot read zip: exit 2)",
    /await run\(path\.join\(process\.env\.SystemRoot \|\| 'C:\\\\Windows', 'System32', 'tar\.exe'\), \['-xf', zipPath/.test(server) && !/run\('tar\.exe'/.test(server));
  check('the check runs by itself at startup', /setTimeout\(\(\) => \{ selfRepairCheck\('startup'\)/.test(server));
  check('the app listens for self-repair events', /es\.addEventListener\('self-repair', \(ev\) => \{\s*try \{ showSelfRepairNotice\(JSON\.parse/.test(app));
  check('notifications can carry buttons, each running its own fix (text set with textContent)',
    /b\.className = 'app-notif-action';\s*b\.dataset\.i = String\(i\);\s*b\.textContent = String\(a\.label\);/.test(app)
    && /const ab = ev\.target\.closest\('\.app-notif-action'\);\s*if \(ab && _actions\[\+ab\.dataset\.i\]\)/.test(app));
  check('every repair notice with a fix also offers All fixes (the Repair center)', /\{ label: n\.label, fn: onClick \}, \{ label: t\('srBtnAllFixes'\), fn: openRepairCenter \}/.test(app)
    && /\[\{ label: t\('rcBtnEnginesSetup'\), fn: _openEnginesSettings \}, \{ label: t\('srBtnAllFixes'\), fn: openRepairCenter \}\]/.test(app));
  check('Settings > Maintenance opens the Repair center', /id="repair-center-btn" onclick="openRepairCenter\(\)"/.test(app));
  check('Settings > Maintenance has Repair everything', /id="repair-all-btn" onclick="runSelfRepairNow\(this\)"/.test(app));

  // ── 6. REPAIR CENTER: every problem, several fixes, a button for each ──
  const rc = { Array, String, Object }; vm.createContext(rc);
  vm.runInContext(cut(app, '// ─── BEGIN REPAIR CENTER CORE ───', '// ─── END REPAIR CENTER CORE ───') + '\nthis.m = repairCenterModel; this.P = RC_PAGES;', rc);
  const actSrc = cut(app, 'async function repairCenterAct(', '\n}\n');
  const handled = (a) => !!rc.P[a] || actSrc.includes("'" + a + "'");
  const OK = { tools: { 'yt-dlp': { state: 'ok', source: 'bundled' }, ffmpeg: { state: 'ok', source: 'repaired' }, ffprobe: { state: 'ok', source: 'rescued' } },
    freeGb: 120.5, jsRuntime: 'ok', portable: false, engines: { installed: true, ok: true, broken: [] } };
  const W = (patch) => JSON.parse(JSON.stringify(Object.assign({}, OK, patch)));
  for (const [lang, D] of [['en', EN], ['fr', FR]]) {
    const M = (st) => JSON.parse(JSON.stringify(rc.m(st, (k) => D[k])));
    const item = (m, id) => m.items.find((i) => i.id === id);
    const acts = (it) => it.fixes.map((f) => f.buttons.map((b) => b.action).join('+'));
    const good = M(OK);
    check(lang + ': all good -> no problems; where each tool came from is shown', good.problems === 0 && item(good, 'tool-ffmpeg').detail === D.rcSource_repaired && item(good, 'tool-ffprobe').detail === D.rcSource_rescued);
    check(lang + ': "Still not working?" is always there: restart, copy a report', acts(item(good, 'still')).join(',') === 'restart,copy-report');
    const miss = M(W({ tools: Object.assign({}, OK.tools, { 'yt-dlp': { state: 'missing', source: 'none' } }), portable: true }));
    check(lang + ': yt-dlp missing, portable -> 5 fixes in order: repair, antivirus restore, exclusions, installer, manual',
      miss.problems === 1 && acts(item(miss, 'tool-yt-dlp')).join(',') === 'repair,security,app-folder+tools-folder,installer,page-yt-dlp+tools-folder+check', acts(item(miss, 'tool-yt-dlp')).join(','));
    const missI = M(W({ tools: Object.assign({}, OK.tools, { ffprobe: { state: 'missing' } }) }));
    check(lang + ': installed build -> no installer fix; ffprobe points to the ffmpeg download', acts(item(missI, 'tool-ffprobe')).join(',') === 'repair,security,app-folder+tools-folder,page-ffmpeg+tools-folder+check');
    const blk = M(W({ tools: Object.assign({}, OK.tools, { ffmpeg: { state: 'blocked', source: 'bundled' } }) }));
    check(lang + ': blocked -> the antivirus fixes first, re-download after', acts(item(blk, 'tool-ffmpeg')).join(',') === 'security,app-folder+tools-folder,repair,page-ffmpeg+tools-folder+check');
    const busy = M(W({ tools: Object.assign({}, OK.tools, { ffmpeg: { state: 'repairing' } }) }));
    check(lang + ': being repaired -> shown as busy, not a problem', item(busy, 'tool-ffmpeg').state === 'busy' && busy.problems === 0);
    const disk = M(W({ freeGb: 0.4 }));
    check(lang + ': drive full -> Windows clean-up, library storage, and a third tip', acts(item(disk, 'disk')).join(',') === 'storage,storage-breakdown,' && item(disk, 'disk').detail.includes(lang === 'fr' ? '0,4 Go' : '0.4 GB'));
    const js = M(W({ jsRuntime: 'failed' }));
    check(lang + ': YouTube helper missing -> repair, or install it yourself', acts(item(js, 'js-runtime')).join(',') === 'repair,page-deno+check');
    check(lang + ': YouTube helper still downloading -> busy, not a problem', item(M(W({ jsRuntime: 'downloading' })), 'js-runtime').state === 'busy');
    const eng = M(W({ engines: { installed: true, ok: false, broken: ['torch', 'demucs'] } }));
    check(lang + ': AI engines broken -> check, setup again, antivirus; names the packages', acts(item(eng, 'engines')).join(',') === 'engines-verify,engines-setup,security' && item(eng, 'engines').detail.includes('torch, demucs'));
    const none = M(W({ engines: { installed: false } }));
    check(lang + ': AI engines not installed -> info (optional), with the setup', item(none, 'engines').state === 'info' && acts(item(none, 'engines')).join(',') === 'engines-setup' && none.problems === 0);
    const worst = M(W({ tools: { 'yt-dlp': { state: 'missing' }, ffmpeg: { state: 'blocked' }, ffprobe: { state: 'missing' } }, freeGb: 0.1, jsRuntime: 'failed', portable: true, engines: { installed: true, ok: false, broken: [] } }));
    const probs = worst.items.filter((i) => i.state === 'problem');
    check(lang + ': everything broken -> 6 problems, each with at least 2 fixes (extra solutions)', worst.problems === 6 && probs.every((i) => i.fixes.length >= 2));
    const allActs = worst.items.concat(M(OK).items).flatMap((i) => i.fixes.flatMap((f) => f.buttons.map((b) => b.action)));
    check(lang + ': every button does something (' + new Set(allActs).size + ' actions, all handled)', allActs.every(handled), allActs.filter((a) => !handled(a)).join(','));
    check(lang + ': no placeholder or missing text anywhere', worst.items.concat(good.items).every((i) => ![i.title, i.detail].concat(i.fixes.map((f) => f.text), i.fixes.flatMap((f) => f.buttons.map((b) => b.label))).some((x) => /\{\w+\}|undefined|^(rc|sr)[A-Z]/.test(x))));
  }
  check('the outside links are fixed https pages (yt-dlp, ffmpeg, Deno, the Freq.Phull installer)', Object.values(rc.P).every((u) => /^https:\/\/(github\.com\/(yt-dlp|BtbN|CodePhull)\/|deno\.com\/)/.test(u)) && Object.keys(rc.P).length === 4);
  const rend = cut(app, 'async function renderRepairCenter(', '\nfunction _openEnginesSettings');
  check('the Repair center puts status text on the page with textContent only (paths and errors cannot inject HTML)', !/innerHTML/.test(rend) && /textContent = f\.text/.test(rend));
  check('an error answer from the backend is not shown as "every tool missing", and Repair everything does not say "Nothing to repair" on one',
    /if \(!_rcStatus \|\| typeof _rcStatus\.tools !== 'object'\) throw/.test(rend)
    && /fetch\(API \+ '\/repair\/run', \{ method: 'POST' \}\)\.then\(\(r\) => \{ if \(!r\.ok\) throw/.test(app));
  check('an open Repair center follows a repair as it runs; Esc closes it',
    /if \(rcOpen && rcOpen\.style\.display !== 'none' && d && \(d\.state === 'start' \|\| d\.state === 'done' \|\| d\.state === 'failed' \|\| d\.state === 'progress'\)\) renderRepairCenter\(d\.state === 'progress'\);/.test(app)
    && /ev\.key === 'Escape' && modal\.style\.display !== 'none'\) closeRepairCenter\(\)/.test(app));
  {
    const nb2 = {}; vm.createContext(nb2);
    vm.runInContext(cut(app, '// ─── BEGIN SELF REPAIR NOTICE CORE ───', '// ─── END SELF REPAIR NOTICE CORE ───') + '\nthis.n = selfRepairNotice;', nb2);
    const x = nb2.n({ id: 'tool-missing', tool: 'ffmpeg', state: 'failed', error: 'got $& and $1' }, (k) => EN[k]);
    check('an error message with $& or $1 is shown as is (not expanded by replace)', x.text.includes('got $& and $1'), x.text);
  }
  {
    // server: what each tool's state is
    const s3 = { path: path.win32, fs: { existsSync: (p) => !/missing/.test(p) }, USER_BIN: 'C:\\U\\bin', PORTABLE_RESCUE_DIR: 'C:\\U\\portable-files\\x', Date: { now: () => 5e9 } };
    vm.createContext(s3);
    vm.runInContext('const _selfRepairPct = {}; const _selfRepairRunning = new Set(RUN); const _toolBlockedAt = BLK; const TOOL_BLOCKED_MS = 3600e3; function binResolve(n) { return PATHS[n]; }\n' + cut(server, 'function toolBlockedRecently(name) {', '\nfunction scheduleSelfRepair(') + '\n' + cut(server, 'function toolStatus(name) {', "\napp.get('/repair/status'") + '\nthis.ts = toolStatus;',
      Object.assign(s3, { RUN: ['tool-missing:ffmpeg'], BLK: { 'yt-dlp': { at: 5e9 - 60e3, path: 'C:\\app\\bin\\yt-dlp.exe' }, ffmpeg: { at: 5e9 - 60e3, path: 'C:\\app\\bin\\ffmpeg.exe' } }, PATHS: { 'yt-dlp': 'C:\\app\\bin\\yt-dlp.exe', ffmpeg: 'C:\\U\\bin\\ffmpeg.exe', ffprobe: 'ffprobe-missing', deno: 'C:\\U\\portable-files\\x\\bin\\deno.exe' } }));
    const st = (n) => JSON.stringify(s3.ts(n));
    check('server: a tool that would not start in the last hour is "blocked"', JSON.parse(st('yt-dlp')).state === 'blocked');
    check('server: ffmpeg being repaired is "repairing", and so is ffprobe (same download)', JSON.parse(st('ffmpeg')).state === 'repairing' && JSON.parse(st('ffprobe')).state === 'repairing');
    s3.RUN.length = 0;
    vm.runInContext('_selfRepairRunning.clear();', s3);
    check('server: a new copy of a blocked tool (repaired, or put there by hand) is not "blocked"', JSON.parse(st('ffmpeg')).state === 'ok');
    check('server: missing, repaired copy and rescued copy are told apart', JSON.parse(st('ffprobe')).state === 'missing' && JSON.parse(st('ffmpeg')).source === 'repaired' && JSON.parse(st('deno')).source === 'rescued');
  }

  console.log(fails ? '\n' + fails + ' FAILED' : '\nall self-repair checks passed');
  process.exitCode = fails ? 1 : 0;
})();
