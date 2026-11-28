// 0.7.47: "After a certain amount of time the history stops refreshing"
// (0.7.47 build; no History render error in the logs, the event stream
// connected on the server the whole session).
//
// Two ways History could stop updating for good, both closed:
//   1. A /history fetch that never answered left _histRefreshInFlight true
//      forever; every later event only set _histRefreshAgain. Now each fetch
//      is abandoned after a timeout and the guard is always released.
//   2. Events that never arrived (a stream the browser gave up on - it does
//      for good when a reconnect gets an error answer - or one left dead by
//      sleep). The server counts History changes (GET /history/version); the
//      page checks every 30 s and on focus, and refreshes when behind.
//
// Runs the real HISTORY REFRESH COALESCE block on a fake server. Gate: the
// copy from before (an app.js passed as argument) stays stuck forever.
//
// Run:  node tools/test-history-live-r87.js [old app.js for the gate]
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const block = (src) => src.slice(src.indexOf('// ─── BEGIN HISTORY REFRESH COALESCE ───'), src.indexOf('// ─── END HISTORY REFRESH COALESCE ───'));

// A fake server: /history/version and /history; `hang` makes requests never answer.
function makeEnv(src, timeoutMs) {
  const env = { version: 0, boot: 'b1', rows: [{ id: 1 }], hang: false, fetches: [], renders: 0, logs: [], intervals: [], listeners: {} };
  const fetch = (url, opts) => {
    env.fetches.push(String(url).replace('http://x', ''));
    return new Promise((resolve, reject) => {
      if (opts && opts.signal) opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
      if (env.hang) return;                                   // never answers
      const body = /\/history\/version$/.test(url) ? { version: env.version, boot: env.boot } : env.rows.slice();
      setTimeout(() => resolve({ json: async () => body }), 1);
    });
  };
  const sb = {
    API: 'http://x', fetch, AbortController, setTimeout, clearTimeout, Array,
    setInterval: (f, ms) => { env.intervals.push({ f, ms }); return 0; },
    window: { addEventListener: (ev, f) => { env.listeners[ev] = f; } },
    document: { hidden: false, addEventListener: (ev, f) => { env.listeners[ev] = f; } },
    renderHistory: () => { env.renders++; }, diagLog: (m) => env.logs.push(m),
  };
  vm.createContext(sb);
  let code = 'var histData = [];\n' + block(src);
  if (timeoutMs) code = code.replace(/const HISTORY_REFRESH_TIMEOUT_MS = \d+;/, 'const HISTORY_REFRESH_TIMEOUT_MS = ' + timeoutMs + ';');
  vm.runInContext(code + '\nthis.api = { requestHistoryRefresh, get inFlight() { return _histRefreshInFlight; }, get seen() { return typeof _histSeen === "undefined" ? null : _histSeen; }, get rows() { return histData; },' +
    ' check: typeof checkHistoryVersion === "function" ? checkHistoryVersion : null, behind: typeof historyIsBehind === "function" ? historyIsBehind : null };', sb);
  env.api = sb.api;
  return env;
}

(async () => {
  // ── 1. A refresh that never answers no longer blocks the next ones ──
  const e = makeEnv(app, 60);
  e.hang = true;
  e.api.requestHistoryRefresh();
  await sleep(700);   // 200 ms debounce + two 60 ms timeouts, with room
  check('a /history request that never answers is abandoned, and the guard released', e.api.inFlight === false, 'in flight: ' + e.api.inFlight);
  check('...and it is logged', e.logs.some((m) => /History refresh timed out/.test(m)), e.logs.join(' | '));
  e.hang = false; e.rows = [{ id: 2 }, { id: 1 }]; e.version = 1;
  e.api.requestHistoryRefresh();
  await sleep(600);
  check('the next download refreshes History again', e.api.rows.length === 2 && e.renders >= 1, e.api.rows.length + ' rows, ' + e.renders + ' renders');

  // Gate: the block from before this fix stays stuck for good.
  const oldPath = process.argv[2];
  if (oldPath && fs.existsSync(oldPath)) {
    const o = makeEnv(fs.readFileSync(oldPath, 'utf8'));
    o.hang = true;
    o.api.requestHistoryRefresh();
    await sleep(600);
    o.hang = false; const before = o.fetches.length;
    o.api.requestHistoryRefresh(); o.api.requestHistoryRefresh();
    await sleep(600);
    check('gate: the old refresh stays stuck - later downloads never refresh', o.api.inFlight === true && o.fetches.length === before && o.renders === 0, 'fetches after: ' + (o.fetches.length - before));
  }

  // ── 2. Changes whose event never arrived ──
  const b = e.api.behind;
  check('behind when the server counted more changes', b({ version: 3, boot: 'b1' }, { version: 5, boot: 'b1' }) === true);
  check('not behind when equal', b({ version: 5, boot: 'b1' }, { version: 5, boot: 'b1' }) === false);
  check('a restarted server (counter back to 0) still counts as behind', b({ version: 9, boot: 'b1' }, { version: 0, boot: 'b2' }) === true);
  check('no answer: not behind', b({ version: 1, boot: 'b1' }, null) === false);

  const m = makeEnv(app, 60);
  m.api.requestHistoryRefresh();
  await sleep(600);
  check('a refresh records which change it is up to', m.api.seen && m.api.seen.version === 0 && m.api.seen.boot === 'b1', JSON.stringify(m.api.seen));
  m.version = 4; m.rows = [{ id: 3 }, { id: 2 }, { id: 1 }];                  // 4 changes, no event arrived
  const f0 = m.fetches.length;
  await m.api.check('timer');
  await sleep(600);
  check('the 30 s check finds the missed changes and refreshes', m.api.rows.length === 3 && m.api.seen.version === 4, m.api.rows.length + ' rows, seen ' + JSON.stringify(m.api.seen));
  check('...and logs it', m.logs.some((x) => /History was behind the server/.test(x)));
  const f1 = m.fetches.length;
  await m.api.check('timer');
  await sleep(50);
  check('when up to date, the check only reads the counter (no /history fetch)', m.fetches.slice(f1).every((u) => /\/history\/version$/.test(u)) && m.fetches.length - f1 === 1, m.fetches.slice(f1).join(','));
  check('it runs every 30 s, on focus and when the window is shown',
    m.intervals.some((i) => i.ms === 30000) && typeof m.listeners.focus === 'function' && typeof m.listeners.visibilitychange === 'function');

  // ── 3. Wiring ──
  check('the start-up load records the counter too', /async function loadHistory\(\)\{[\s\S]{0,600}fetch\(API \+ '\/history\/version'\)[\s\S]{0,400}_histSeen = \{ version: ver\.version/.test(app));
  check('a stream the browser closed for good is reopened, and drops are logged',
    /if \(es\.readyState === EventSource\.CLOSED\) \{[\s\S]{0,200}_eventsSubscribed = false;\s*setTimeout\(\(\) => \{ subscribeToServerEvents\(\); checkHistoryVersion\('stream reopened'\); \}, 3000\);/.test(app)
    && /Live updates stream dropped/.test(app));
  check('server: every history-changed counts and carries the count', /if \(type === 'history-changed'\) \{ historyVersion\+\+; data = Object\.assign\(\{\}, data \|\| \{\}, \{ version: historyVersion \}\); \}\s*if \(!eventClients\.size\) return;/.test(server));
  check('...counted even with no window listening (before the early return)', server.indexOf('historyVersion++') < server.indexOf('if (!eventClients.size) return;', server.indexOf('function broadcastEvent(')));
  check('...GET /history/version answers the count and the server\'s boot id', /app\.get\('\/history\/version', \(req, res\) => \{\s*res\.json\(\{ version: historyVersion, boot: HISTORY_BOOT_ID \}\);/.test(server));

  console.log(fails ? '\n' + fails + ' FAILED' : '\nall live-history checks passed');
  process.exitCode = fails ? 1 : 0;
})();
