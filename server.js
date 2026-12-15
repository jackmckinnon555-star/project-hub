/**
 * Project Hub — zero-dependency launcher server.
 *
 * Serves hub.html (a catalog of every project) and exposes a small set of
 * locked-down action endpoints. Binds to loopback only. The browser never
 * sends a path or a command — only a project `id`, which the server resolves
 * against projects.json (the whitelist). This makes path/command injection
 * structurally impossible.
 *
 * Run:  node server.js        (started hidden by start-hub-hidden.vbs)
 * Open: http://localhost:7777/
 */

'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execSync, execFileSync } = require('node:child_process');

const discover = require('./discover');

const HERE = __dirname;
const HOST = '127.0.0.1';
const ID_RE = /^[a-z0-9-]+$/;
const RUNNABLE = discover.RUNNABLE;              // dev-vite | dev-electron | dev-node | dev-static-serve
const VSCODE_OK = new Set([...RUNNABLE, 'code-folder', 'static-archive']);
const NEEDS_NODE_MODULES = new Set(['dev-vite', 'dev-electron', 'dev-node']);
const LOG_DIR = path.join(HERE, 'logs');         // per-launch logs/<key>.log
const running = new Map();                       // key ('dev-<id>'|'prod-<id>'|'build-<id>') -> { pid, port, child } while alive
const builds = new Map();                        // key 'build-<id>' -> { code, at } : outcome of the last finished build
const launching = new Set();                     // keys with an in-flight launch (guards the portLive→spawn race)

// ── Manifest (hubPort only; the catalog itself comes from discover.scan()) ──
let manifest;
try {
  // strip a UTF-8 BOM — editors/PowerShell add one and JSON.parse rejects it
  manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'projects.json'), 'utf8').replace(/^\uFEFF/, ''));
} catch (err) {
  console.error('FATAL: could not read projects.json —', err.message);
  process.exit(1);
}
const PORT = manifest.hubPort || 7777;

// The live catalog — rebuilt atomically after every scan (reference swap, so
// in-flight requests keep a consistent view).
let BY_ID = new Map();
let lastConflictHash = null;

function applySnapshot(snapshot) {
  BY_ID = new Map(snapshot.catalog.map((p) => [p.id, p]));
  if (snapshot.hash !== lastConflictHash) {
    lastConflictHash = snapshot.hash;
    const seen = new Map();
    for (const p of snapshot.catalog) {
      for (const [kind, port] of [['dev', p.dev && p.dev.port], ['prod', p.prod && p.prod.port]]) {
        if (!port) continue;
        if (seen.has(port)) console.warn(`  port conflict: ${p.id} (${kind}) and ${seen.get(port)} both use :${port}`);
        else seen.set(port, `${p.id}:${kind}`);
      }
    }
  }
  return snapshot;
}

// Stale-while-revalidate: callers always get the latest snapshot immediately;
// a background rescan refreshes it when older than the TTL.
function freshSnapshot() {
  const snap = discover.getSnapshot();
  if (!snap) return discover.scan().then(applySnapshot);   // first call (boot awaits this)
  if (Date.now() - snap.scanTime > discover.SCAN_TTL_MS) {
    discover.scan().then(applySnapshot).catch((e) => console.warn('  rescan failed:', e.message));
  }
  return Promise.resolve(snap);
}

// ── Resolve VS Code CLI once at boot ─────────────────────────────────────────
const CODE_CMD = (() => {
  const candidate = path.join(
    process.env.LOCALAPPDATA || 'C:\\Users\\you\\AppData\\Local',
    'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'
  );
  if (fs.existsSync(candidate)) return candidate;
  try {
    const found = execSync('where code', { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
    if (found) return found;
  } catch { /* not on PATH */ }
  return 'code'; // last resort
})();

// ── Helpers ──────────────────────────────────────────────────────────────────
function isLoopback(req) {
  const host = (req.headers.host || '').split(':')[0];
  return host === '127.0.0.1' || host === 'localhost';
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

// Probe whether something is listening on a localhost port. Vite/Node bind
// "localhost" as IPv4 (127.0.0.1) OR IPv6 (::1) depending on version/config,
// so we probe BOTH families and treat either as live.
function probeHost(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port }, () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.setTimeout(600, () => { sock.destroy(); resolve(false); });
  });
}
function portLive(port) {
  return Promise.all([probeHost('127.0.0.1', port), probeHost('::1', port)]).then((r) => r.some(Boolean));
}

// Run a command line through cmd.exe verbatim, hidden and fire-and-forget.
// `line` must already be quoted exactly as cmd expects. Used only with
// server-built strings (never client input).
function runViaCmd(line) {
  const child = spawn('cmd.exe', ['/c', line], {
    windowsVerbatimArguments: true,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

// Short, PATH-based executable name (avoids spaces-in-Program-Files quoting).
function shortExe(runtimeExecutable) {
  const base = path.basename(runtimeExecutable).toLowerCase();
  if (base.startsWith('npx')) return 'npx';
  if (base.startsWith('node')) return 'node';
  if (base.startsWith('npm')) return 'npm';
  return base.replace(/\.(cmd|exe)$/i, '');
}

// Launch `line` HIDDEN (no console window, no flash) in `cwd`, streaming
// stdout+stderr to logs/<key>.log. The visible window used to come purely from
// the `start … cmd /k` verb; here we spawn cmd.exe /c with windowsHide:true
// (CREATE_NO_WINDOW) so the console object is never shown. `line` is built only
// from manifest values — never client input.
//
// Output is captured via PIPES read by the hub (then written to the log file),
// NOT via inherited file descriptors: on Windows an inherited file fd does not
// propagate through cmd → npx → node to grandchildren, so vite/serve output is
// lost. A pipe is inheritable down the whole chain and captures everything. The
// trade-off is that launched processes are tied to this hub session (they don't
// survive a hub restart) — acceptable, and Stop/cleanup work by port regardless.
// Because they die with the hub, `running` (in-memory) is the single source of
// truth for "is it alive" — no pid sidecar files (those invite PID-reuse kills).
function runHiddenLogged(key, cwd, line, port = null) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${key}.log`);
  const ws = fs.createWriteStream(logPath, { flags: 'a' });   // append; preserves prior runs
  ws.write(`\r\n===== ${new Date().toISOString()}  ${key}  ${line}  (cwd=${cwd}) =====\r\n`);
  const child = spawn('cmd.exe', ['/c', line], {
    cwd,
    windowsHide: true,                  // the whole point — no window, no flash
    windowsVerbatimArguments: true,     // we own the quoting in `line`
    stdio: ['ignore', 'pipe', 'pipe'],  // pipe captures the FULL cmd→npx→node pipeline
  });
  // Backpressure: pause the readables when the file buffer fills, resume on drain.
  const onData = (d) => { if (!ws.write(d)) { child.stdout.pause(); child.stderr.pause(); } };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  ws.on('drain', () => { child.stdout.resume(); child.stderr.resume(); });
  child.on('error', (e) => { try { ws.write(`\r\n[spawn error] ${e.message}\r\n`); ws.end(); } catch { /* ignore */ } running.delete(key); });
  child.on('close', (code) => {
    try { ws.write(`\r\n===== exited (code ${code}) =====\r\n`); ws.end(); } catch { /* ignore */ }
    if (key.startsWith('build-')) builds.set(key, { code, at: Date.now() });   // outcome read by /api/build-status
    running.delete(key);
  });
  running.set(key, { pid: child.pid, port, child });
  return { pid: child.pid, logPath };
}

// PIDs LISTENING on a localhost port (IPv4 / IPv6 / 0.0.0.0), via netstat.
// Use plain `-ano` (no `-p tcp`): the proto filter can drop the IPv6 ([::1])
// listener that Vite binds. We filter to TCP rows ourselves.
function pidsOnPort(port) {
  let out = '';
  try { out = execFileSync('netstat.exe', ['-ano'], { encoding: 'utf8', windowsHide: true }); }
  catch { return []; }
  const pids = new Set();
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('TCP')) continue;        // skip UDP (4 cols, no state) + headers
    const cols = line.split(/\s+/);               // TCP  local  remote  STATE  PID
    if (cols.length < 5) continue;
    const local = cols[1], remote = cols[2], pid = cols[4];
    const m = local.match(/:(\d+)$/);             // port at end of local address ([::1]:5176, 127.0.0.1:5176)
    // A listening socket has a wildcard remote (…:0) in every OS locale, so match
    // on that instead of the localized "LISTENING" string (ESCUCHANDO/ABHÖREND/…).
    if (m && Number(m[1]) === port && remote && remote.endsWith(':0') && /^\d+$/.test(pid) && pid !== '0') pids.add(pid);
  }
  return [...pids];
}

function killTree(pid) {
  try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return true; }
  catch { return false; }                          // already gone / race — fine
}

// Stop a server by port (restart-safe via netstat), plus reap the tracked
// launch-cmd parent so no orphan lingers. /T kills the whole node tree.
function stopByPort(port, key) {
  let killed = 0;
  for (const pid of pidsOnPort(port)) { if (killTree(pid)) killed++; }     // free the port (restart-safe)
  if (key && running.has(key)) { if (killTree(running.get(key).pid)) killed++; }  // reap the launch cmd parent
  if (key) running.delete(key);
  return { ok: killed > 0, message: killed > 0 ? `Stopped :${port}.` : `Nothing was running on :${port}.` };
}

// Stop a portless task (e.g. a build) by its tracked child pid. No sidecar
// fallback: launched processes die with the hub, so an untracked key means
// nothing is running — avoids killing a reused PID.
function stopByKey(key) {
  const entry = running.get(key);
  if (!entry) return { ok: false, message: 'Nothing running to stop.' };
  const ok = killTree(entry.pid);
  running.delete(key);
  return { ok, message: ok ? 'Stopped.' : `Could not stop pid ${entry.pid}.` };
}

// Launch a built executable / installer directly (detached, no console).
function openExe(exe) {
  const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
  child.unref();
}

// Decorate a project for the client (computed flags only).
function decorate(p) {
  let needsInstall = false;
  if (p.dev && NEEDS_NODE_MODULES.has(p.type)) {
    needsInstall = !fs.existsSync(path.join(p.dev.cwd, 'node_modules'));
  }
  const appExeExists = !!(p.app && p.app.exe && fs.existsSync(p.app.exe));
  const installerExists = !!(p.app && p.app.installer && fs.existsSync(p.app.installer));
  const prodBuilt = !!(p.prod && p.prod.dir && fs.existsSync(path.join(p.prod.dir, 'index.html')));
  return { ...p, needsInstall, appExeExists, installerExists, prodBuilt };
}

// ── Actions ──────────────────────────────────────────────────────────────────
function openFolder(p) {
  // explorer handles spaces natively when the path is a single argv element.
  const child = spawn('explorer.exe', [p.path], { detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true, message: `Opened folder: ${p.name}` };
}

function openVscode(p) {
  // code.cmd is a batch file; wrap the whole command in an extra quote pair so
  // cmd /c's quote-stripping rule leaves a valid `"code.cmd" "path"`.
  runViaCmd(`""${CODE_CMD}" "${p.path}""`);
  return { ok: true, message: `Opening ${p.name} in VS Code…` };
}

async function startDev(p) {
  const key = `dev-${p.id}`;
  const url = `http://localhost:${p.dev.port}`;
  // Claim synchronously BEFORE the await so two concurrent requests can't both
  // pass the portLive check and spawn duplicates.
  if (launching.has(key) || running.has(key)) {
    return { ok: true, already: true, message: `${p.name} already running on :${p.dev.port}.`, url };
  }
  launching.add(key);
  try {
    if (await portLive(p.dev.port)) {
      return { ok: true, already: true, message: `${p.name} already running on :${p.dev.port}.`, url };
    }
    const exe = shortExe(p.dev.runtimeExecutable);
    runHiddenLogged(key, p.dev.cwd, `${exe} ${p.dev.runtimeArgs.join(' ')}`, p.dev.port);
    return { ok: true, message: `Starting ${p.name} on :${p.dev.port} (hidden — view Logs)…`, url };
  } finally { launching.delete(key); }
}

function openUrl(p) {
  if (!p.liveUrl) return { ok: false, message: 'No live URL set for this project.' };
  runViaCmd(`start "" "${p.liveUrl}"`);
  return { ok: true, message: `Opening ${p.liveUrl}` };
}

// Launch the built/installed desktop app.
function openApp(p) {
  if (!p.app || !p.app.exe) return { code: 403, body: { ok: false, message: 'No desktop app for this project.' } };
  if (!fs.existsSync(p.app.exe)) {
    return { code: 409, body: { ok: false, message: `${p.name} isn't built yet — use "Build App" first.` } };
  }
  openExe(p.app.exe);
  return { code: 200, body: { ok: true, message: `Launching ${p.name}…` } };
}

// Launch the installer (existing signed setup). Clearly an install/update action.
function runInstaller(p) {
  if (!p.app || !p.app.installer) return { code: 403, body: { ok: false, message: 'No installer for this project.' } };
  if (!fs.existsSync(p.app.installer)) {
    return { code: 409, body: { ok: false, message: 'Installer not found on disk.' } };
  }
  openExe(p.app.installer);
  return { code: 200, body: { ok: true, message: `Launching the ${p.name} installer…` } };
}

// Build the desktop app in the background (hidden); progress goes to its log.
function buildApp(p) {
  if (!p.app || !p.app.build) return { code: 403, body: { ok: false, message: 'No build command for this project.' } };
  const key = `build-${p.id}`;
  if (running.has(key)) return { code: 200, body: { ok: true, already: true, message: `${p.name} is already building.` } };
  builds.delete(key);   // clear the previous outcome before a fresh build
  runHiddenLogged(key, p.app.build.cwd, p.app.build.cmd);
  return { code: 200, body: { ok: true, message: `Building ${p.name} in the background — view Logs for progress.` } };
}

// Serve the built production bundle locally (hidden) and return its URL.
async function serveProd(p) {
  if (!p.prod || !p.prod.dir) return { code: 403, body: { ok: false, message: 'No production build configured.' } };
  if (!fs.existsSync(path.join(p.prod.dir, 'index.html'))) {
    return { code: 409, body: { ok: false, message: 'No production build yet — run the project build first.' } };
  }
  const key = `prod-${p.id}`;
  const url = `http://localhost:${p.prod.port}`;
  if (launching.has(key) || running.has(key)) {
    return { code: 200, body: { ok: true, already: true, message: `${p.name} already serving on :${p.prod.port}.`, url } };
  }
  launching.add(key);
  try {
    if (await portLive(p.prod.port)) {
      return { code: 200, body: { ok: true, already: true, message: `${p.name} already serving on :${p.prod.port}.`, url } };
    }
    runHiddenLogged(key, p.path, `npx serve "${p.prod.dir}" -l ${p.prod.port}`, p.prod.port);
    return { code: 200, body: { ok: true, message: `Serving ${p.name} on :${p.prod.port} (hidden — view Logs)…`, url } };
  } finally { launching.delete(key); }
}

// ── Request router ───────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  // Any throw anywhere in the router becomes a 500 instead of a hung socket.
  handle(req, res).catch((err) => {
    try { send(res, 500, { ok: false, message: err.message }); } catch { /* socket already gone */ }
  });
});

async function handle(req, res) {
  if (!isLoopback(req)) return send(res, 403, { ok: false, message: 'Loopback only.' });

  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const route = url.pathname;

  // Static / read endpoints (GET)
  if (req.method === 'GET') {
    if (route === '/' || route === '/index.html') {
      try {
        return send(res, 200, fs.readFileSync(path.join(HERE, 'hub.html'), 'utf8'), 'text/html; charset=utf-8');
      } catch {
        return send(res, 500, '<h1>hub.html missing</h1>', 'text/html');
      }
    }
    // /api/* GETs require the hub's own header too (the page itself does not).
    if (route.startsWith('/api/') && req.headers['x-hub'] !== '1') return send(res, 403, { ok: false, message: 'Forbidden.' });
    if (route === '/api/projects') {
      const snap = await freshSnapshot();
      return send(res, 200, {
        categories: snap.categories,
        hubPort: PORT,
        projects: snap.catalog.map(decorate),
        missing: snap.missing,
        scanTime: snap.scanTime,
        hash: snap.hash,
      });
    }
    if (route === '/api/status-all') {
      // One parallel probe over every dev/prod port in the catalog.
      const snap = discover.getSnapshot();
      const portSet = new Set();
      if (snap) for (const p of snap.catalog) {
        if (p.dev && p.dev.port) portSet.add(p.dev.port);
        if (p.prod && p.prod.port) portSet.add(p.prod.port);
      }
      const entries = await Promise.all([...portSet].map(async (pt) => [pt, await portLive(pt)]));
      return send(res, 200, { ports: Object.fromEntries(entries) });
    }
    if (route === '/api/status') {
      const id = url.searchParams.get('id') || '';
      const p = BY_ID.get(id);
      const portParam = parseInt(url.searchParams.get('port'), 10);
      const probePort = (Number.isInteger(portParam) && portParam > 0 && portParam < 65536)
        ? portParam
        : (p && p.dev ? p.dev.port : null);
      if (!probePort) return send(res, 200, { id, running: false });
      return send(res, 200, { id, port: probePort, running: await portLive(probePort) });
    }
    if (route === '/api/log') {
      const key = url.searchParams.get('id') || '';
      const mk = key.match(/^(?:dev|prod|build)-([a-z0-9-]+)$/);   // prefix + slug; no dots/slashes => no traversal
      if (!mk || !BY_ID.has(mk[1])) return send(res, 400, 'Bad log id.', 'text/plain; charset=utf-8');
      const file = path.join(LOG_DIR, `${key}.log`);
      // clamp to [1, 1024] KB — a negative tail would send a negative length into Buffer.allocUnsafe
      const kb = Math.min(Math.max(parseInt(url.searchParams.get('tail'), 10) || 64, 1), 1024);
      let fd;
      try { fd = fs.openSync(file, 'r'); } catch { return send(res, 404, '(no log yet — has it been launched?)', 'text/plain; charset=utf-8'); }
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, kb * 1024);
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = len > 0 ? fs.readSync(fd, buf, 0, len, size - len) : 0;   // only stringify what we actually read
        return send(res, 200, bytesRead > 0 ? buf.toString('utf8', 0, bytesRead) : '(no output yet)', 'text/plain; charset=utf-8');
      } finally { fs.closeSync(fd); }
    }
    if (route === '/api/build-status') {
      const id = url.searchParams.get('id') || '';
      if (!ID_RE.test(id)) return send(res, 400, { id, building: false, built: false });
      const p = BY_ID.get(id);
      if (!p || !p.app) return send(res, 200, { id, building: false, built: false });
      const key = `build-${id}`;
      const last = builds.get(key) || null;   // outcome of the most recent finished build (code, at)
      return send(res, 200, {
        id,
        building: running.has(key),            // the build cmd is alive iff the entry exists
        lastExit: last ? last.code : null,     // 0 = success; non-zero = failed; null = none yet
        built: !!(p.app.exe && fs.existsSync(p.app.exe)),
      });
    }
    return send(res, 404, { ok: false, message: 'Not found' });
  }

  // Action endpoints (POST) — require the hub's own header (blocks drive-by posts).
  if (req.method === 'POST') {
    if (req.headers['x-hub'] !== '1') return send(res, 403, { ok: false, message: 'Forbidden.' });
    if (route === '/api/rescan') {           // no project id — force a fresh scan
      const snap = applySnapshot(await discover.scan());
      return send(res, 200, { ok: true, projects: snap.catalog.length, missing: snap.missing.length, scanMs: snap.scanMs, hash: snap.hash });
    }
    const body = await readJsonBody(req);
    if (!body || typeof body.id !== 'string' || !ID_RE.test(body.id)) {
      return send(res, 400, { ok: false, message: 'Bad request.' });
    }
    const p = BY_ID.get(body.id);
    if (!p) return send(res, 400, { ok: false, message: 'Unknown project.' });

    try {
      switch (route) {
        case '/open-folder':
          return send(res, 200, openFolder(p));
        case '/open-vscode':
          if (!VSCODE_OK.has(p.type)) return send(res, 403, { ok: false, message: 'Not a code project.' });
          return send(res, 200, openVscode(p));
        case '/start-dev':
          if (!p.dev || !RUNNABLE.has(p.type)) return send(res, 403, { ok: false, message: 'Not runnable.' });
          return send(res, 200, await startDev(p));
        case '/open-url':
          return send(res, 200, openUrl(p));
        case '/open-app': { const r = openApp(p); return send(res, r.code, r.body); }
        case '/run-installer': { const r = runInstaller(p); return send(res, r.code, r.body); }
        case '/build-app': { const r = buildApp(p); return send(res, r.code, r.body); }
        case '/serve-prod': { const r = await serveProd(p); return send(res, r.code, r.body); }
        case '/stop-dev':
          if (!p.dev) return send(res, 403, { ok: false, message: 'Not a server.' });
          return send(res, 200, stopByPort(p.dev.port, `dev-${p.id}`));
        case '/stop-prod':
          if (!p.prod) return send(res, 403, { ok: false, message: 'No production server.' });
          return send(res, 200, stopByPort(p.prod.port, `prod-${p.id}`));
        case '/stop-build':
          return send(res, 200, stopByKey(`build-${p.id}`));
        default:
          return send(res, 404, { ok: false, message: 'Not found' });
      }
    } catch (err) {
      return send(res, 500, { ok: false, message: err.message });
    }
  }

  return send(res, 405, { ok: false, message: 'Method not allowed' });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Project Hub already running on http://localhost:${PORT}/ — exiting.`);
    process.exit(0); // single-instance: let the existing server keep serving
  }
  console.error('Server error:', err.message);
  process.exit(1);
});

// Boot: complete the first scan before listening so the first page load
// always sees the full, current catalog.
discover.scan().then((snap) => {
  applySnapshot(snap);
  server.listen(PORT, HOST, () => {
    const discovered = snap.catalog.filter((p) => p.discovered).length;
    console.log(`\n  Project Hub → http://localhost:${PORT}/`);
    console.log(`  ${snap.catalog.length} projects (${discovered} discovered) · scan ${snap.scanMs}ms · VS Code: ${CODE_CMD}\n`);
    if (snap.missing.length) console.warn(`  missing from disk: ${snap.missing.map((m) => m.id).join(', ')}`);
  });
}).catch((err) => {
  console.error('FATAL: initial scan failed —', err.message);
  process.exit(1);
});
