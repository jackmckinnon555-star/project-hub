/**
 * Project Hub — auto-sync discovery engine.
 *
 * Scans the two project roots, classifies every folder, reads live git state,
 * and merges three layers into one catalog (highest priority first):
 *   1. projects.json overrides (full trust — curated name/category/type/dev/app/prod)
 *   2. .claude/launch.json dev configs (human-authored run commands for new folders)
 *   3. pure inference (folder appears with sensible defaults, launch-gated off)
 *
 * Security: this module never launches user processes. The only thing it spawns
 * is git.exe with fixed arguments against paths found by its own fs scan.
 * PROJECTS.md is regenerated (atomically) whenever the catalog actually changes.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execSync } = require('node:child_process');

const CLAUDE_ROOT = 'D:\\Claude';
const DESKTOP_ROOT = 'C:\\Users\\you\\OneDrive\\Desktop';
const MANIFEST = path.join(__dirname, 'projects.json');
const LAUNCH_JSON = path.join(CLAUDE_ROOT, '.claude', 'launch.json');
const PROJECTS_MD = path.join(CLAUDE_ROOT, 'PROJECTS.md');
const SCAN_TTL_MS = 10_000;

const RUNNABLE = new Set(['dev-vite', 'dev-electron', 'dev-node', 'dev-static-serve']);
const IGNORE_EXACT = new Set(['node_modules', 'project-hub', 'css', 'js']);
const IGNORE_RE = [/^\./, /^tmp[_-]/i];

// ── git.exe, resolved once (same pattern as CODE_CMD in server.js) ───────────
const GIT_CMD = (() => {
  const candidate = 'C:\\Program Files\\Git\\cmd\\git.exe';
  if (fs.existsSync(candidate)) return candidate;
  try {
    const found = execSync('where git', { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
    if (found) return found;
  } catch { /* git absent — branch info degrades to null */ }
  return null;
})();

// ── small helpers ─────────────────────────────────────────────────────────────
const normPath = (p) => path.win32.resolve(p).toLowerCase();

function slugify(name) {
  return name.toLowerCase().replace(/[ _]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '') || 'project';
}

function titleCase(name) {
  return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bTra\b/g, 'TRA').replace(/\bRot\b/g, 'ROT');
}

function isIgnored(name, extraIgnore) {
  const lower = name.toLowerCase();
  if (IGNORE_EXACT.has(lower)) return true;
  if (extraIgnore.has(lower)) return true;
  return IGNORE_RE.some((re) => re.test(name));
}

function listDirs(root, extraIgnore) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && !isIgnored(e.name, extraIgnore))
    .map((e) => path.join(root, e.name));
}

function readJson(file) {
  // strip a UTF-8 BOM — editors/PowerShell add one and JSON.parse rejects it
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return null; }
}

// ── classification ────────────────────────────────────────────────────────────
// Probe root, then web/, then frontend/ for a package.json (Vite apps often
// live in a subfolder — tra-trendscout/web is the canonical example).
// `prevType` is the folder's classification from the previous scan: when a
// package.json EXISTS but is momentarily unreadable (editor save, npm write,
// AV lock), we keep the last known type instead of downgrading a dev project
// to a folder — otherwise its LAUNCH button transiently vanishes and
// PROJECTS.md churns on a timing fluke.
function classify(dir, prevType = null) {
  for (const sub of ['', 'web', 'frontend']) {
    const appDir = sub ? path.join(dir, sub) : dir;
    const pkgPath = path.join(appDir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = readJson(pkgPath);
    if (!pkg) return { type: prevType || 'code-folder', appDir };   // present but locked/half-written
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if ('electron' in deps) return { type: 'dev-electron', appDir };
    if ('vite' in deps) return { type: 'dev-vite', appDir };
    if ('express' in deps || fs.existsSync(path.join(appDir, 'server.js'))) return { type: 'dev-node', appDir };
    return { type: 'code-folder', appDir };
  }
  let htmlCount = 0;
  try { htmlCount = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.html')).length; }
  catch { /* unreadable */ }
  if (htmlCount >= 3) return { type: 'static-archive', appDir: dir };
  if (/^ROT-/i.test(path.basename(dir))) return { type: 'game-asset', appDir: dir };
  return { type: 'media-folder', appDir: dir };
}

// ── live git state ────────────────────────────────────────────────────────────
// Resolves { out } on success, { timeout: true } when the probe was killed by
// its own timeout (system under load — NOT a statement about the repo), and
// { fail: true } on a genuine non-zero git exit.
function gitExec(args, cwd) {
  return new Promise((resolve) => {
    execFile(GIT_CMD, ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500, windowsHide: true },
      (err, stdout) => {
        if (!err) return resolve({ out: stdout.trim() });
        if (err.killed || err.signal) return resolve({ timeout: true });
        return resolve({ fail: true });
      });
  });
}

// `prev` = this repo's git fields from the previous scan. On a probe timeout we
// carry the last known state forward instead of reporting null/detached — a
// starved git spawn under build load must not flip the catalog hash and churn
// PROJECTS.md with false "detached" badges.
async function gitInfo(dir, prev = null) {
  if (!GIT_CMD || !fs.existsSync(path.join(dir, '.git'))) return { gitBranch: null, gitDetached: false };
  // symbolic-ref works even on 0-commit (unborn) repos; rev-parse does not.
  const sym = await gitExec(['symbolic-ref', '--short', 'HEAD'], dir);
  if (sym.out) return { gitBranch: sym.out, gitDetached: false };
  if (sym.timeout) return prev ? { gitBranch: prev.gitBranch, gitDetached: prev.gitDetached } : { gitBranch: null, gitDetached: false };
  const rev = await gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
  if (rev.timeout && prev) return { gitBranch: prev.gitBranch, gitDetached: prev.gitDetached };
  return { gitBranch: null, gitDetached: rev.out === 'HEAD' };   // only a literal HEAD means detached
}

// ── launch.json dev-config matching (for discovered folders only) ─────────────
function loadLaunchConfigs() {
  const lj = readJson(LAUNCH_JSON);
  if (!lj || !Array.isArray(lj.configurations)) return [];
  return lj.configurations
    .filter((c) => c.name !== 'project-hub' && c.runtimeExecutable)
    .map((c) => ({ ...c, resolvedCwd: path.resolve(CLAUDE_ROOT, c.cwd || '.') }))
    .filter((c) => normPath(c.resolvedCwd) !== normPath(CLAUDE_ROOT)); // cwd==root is ambiguous
}

function matchLaunch(dir, configs) {
  const dirNorm = normPath(dir);
  const matches = configs.filter((c) => {
    const cw = normPath(c.resolvedCwd);
    return cw === dirNorm || cw.startsWith(dirNorm + path.sep);
  });
  if (!matches.length) return null;
  // Prefer a non-preview config when both a dev and a `vite preview` config match.
  const pick = matches.find((c) => !(c.runtimeArgs || []).includes('preview')) || matches[0];
  return {
    runtimeExecutable: pick.runtimeExecutable,
    runtimeArgs: pick.runtimeArgs || [],
    cwd: pick.resolvedCwd,
    port: pick.port,
  };
}

// ── PROJECTS.md generation (atomic, hash-gated by caller) ─────────────────────
function typeLabel(t) {
  return { 'dev-vite': 'Vite', 'dev-electron': 'Electron', 'dev-node': 'Node', 'dev-static-serve': 'Static (serve)',
           'code-folder': 'Code', 'static-archive': 'HTML archive', 'media-folder': 'Folder', 'game-asset': 'Game assets' }[t] || t;
}

function writeProjectsMd(snapshot) {
  const lines = [
    '# PROJECTS — Master Index',
    '',
    `> GENERATED by project-hub — do not hand-edit. Regenerated whenever the catalog changes.`,
    `> Last scan: ${new Date(snapshot.scanTime).toISOString()} · ${snapshot.catalog.length} projects` +
      (snapshot.catalog.filter((p) => p.discovered).length ? ` (${snapshot.catalog.filter((p) => p.discovered).length} newly discovered)` : '') +
      (snapshot.missing.length ? ` · ${snapshot.missing.length} missing from disk` : ''),
    '>',
    '> Launch everything from the **Project Hub** desktop shortcut. Curate entries in `project-hub\\projects.json`;',
    '> dev commands for new folders come from `.claude\\launch.json`.',
    '',
  ];
  for (const cat of snapshot.categories) {
    const list = snapshot.catalog.filter((p) => p.category === cat);
    if (!list.length) continue;
    lines.push(`## ${cat}`, '', '| Name | Path | Type | Port | Git | Notes |', '|---|---|---|---|---|---|');
    for (const p of list) {
      const port = p.dev ? `:${p.dev.port}` : '—';
      const git = p.gitDetached ? '⚠ detached' : (p.gitBranch ? `⎇ ${p.gitBranch}` : '—');
      const notes = [p.discovered ? '**NEW**' : '', p.notes || ''].filter(Boolean).join(' · ');
      lines.push(`| ${p.name} | \`${p.path}\` | ${typeLabel(p.type)} | ${port} | ${git} | ${notes} |`);
    }
    lines.push('');
  }
  if (snapshot.missing.length) {
    lines.push('## Missing from disk', '', 'Curated entries whose folders no longer exist:', '');
    for (const m of snapshot.missing) lines.push(`- **${m.name}** — \`${m.path}\``);
    lines.push('');
  }
  const tmp = PROJECTS_MD + '.tmp';
  fs.writeFileSync(tmp, lines.join('\n'));
  fs.renameSync(tmp, PROJECTS_MD);
}

// ── the scan ──────────────────────────────────────────────────────────────────
let lastSnapshot = null;
let lastHash = null;
let scanInFlight = null;

function catalogHash(catalog, missing) {
  // Hash the FULL entries (sorted by id) so any content change — including
  // names/notes/one-liners — regenerates PROJECTS.md. Deterministic: every
  // field derives from on-disk state, and key order is construction order.
  const stable = [...catalog].sort((a, b) => a.id.localeCompare(b.id));
  const miss = missing.map((m) => m.id).sort();
  return crypto.createHash('md5').update(JSON.stringify([stable, miss])).digest('hex');
}

function scan() {
  if (scanInFlight) return scanInFlight;
  scanInFlight = (async () => {
    const t0 = Date.now();
    const manifest = readJson(MANIFEST) || { categories: [], projects: [] };
    const extraIgnore = new Set((manifest.ignore || []).map((s) => String(s).toLowerCase()));
    const launchConfigs = loadLaunchConfigs();

    const onDisk = [...listDirs(CLAUDE_ROOT, extraIgnore), ...listDirs(DESKTOP_ROOT, extraIgnore)];
    const diskByNorm = new Map(onDisk.map((d) => [normPath(d), d]));

    const catalog = [];
    const missing = [];
    const usedIds = new Set();

    // Layer 1: curated overrides — included if their path exists ANYWHERE
    // (even outside the scan roots), flagged missing otherwise.
    for (const ov of manifest.projects || []) {
      if (fs.existsSync(ov.path)) {
        catalog.push({ ...ov, discovered: false });
        usedIds.add(ov.id);
        diskByNorm.delete(normPath(ov.path));
      } else {
        missing.push({ id: ov.id, name: ov.name, path: ov.path });
      }
    }

    // Previous scan's entries by normalized path — lets classify/gitInfo hold
    // last known state through transient read failures and probe timeouts.
    const prevByPath = new Map(
      (lastSnapshot ? lastSnapshot.catalog : []).map((p) => [normPath(p.path), p])
    );

    // Layers 2+3: folders on disk with no curated entry.
    for (const dir of diskByNorm.values()) {
      const prev = prevByPath.get(normPath(dir));
      const { type } = classify(dir, prev ? prev.type : null);
      let id = slugify(path.basename(dir));
      for (let n = 2; usedIds.has(id); n++) id = `${slugify(path.basename(dir))}-${n}`;
      usedIds.add(id);
      const dev = RUNNABLE.has(type) ? matchLaunch(dir, launchConfigs) : null;
      catalog.push({
        id,
        name: titleCase(path.basename(dir)),
        category: 'Discovered',
        type,
        path: dir,
        ...(dev ? { dev } : {}),
        oneLiner: dev
          ? `Auto-discovered ${typeLabel(type)} app — run command from launch.json.`
          : `Auto-discovered ${typeLabel(type).toLowerCase()} — curate in projects.json to enable more actions.`,
        liveUrl: null,
        discovered: true,
      });
    }

    // Live git state, all repos in parallel (previous state carried through timeouts).
    await Promise.all(catalog.map(async (p) =>
      Object.assign(p, await gitInfo(p.path, prevByPath.get(normPath(p.path)) || null))));

    const hasDiscovered = catalog.some((p) => p.discovered);
    const categories = [...(hasDiscovered ? ['Discovered'] : []), ...(manifest.categories || [])];

    const hash = catalogHash(catalog, missing);
    const snapshot = { catalog, missing, categories, scanTime: Date.now(), scanMs: Date.now() - t0, hash };
    if (hash !== lastHash) {
      // Advance lastHash only after a SUCCESSFUL write, so a locked file
      // (editor open, AV scan) is retried on the next scan instead of the
      // regeneration silently stopping forever.
      try {
        writeProjectsMd(snapshot);
        lastHash = hash;
      } catch (err) {
        console.warn('  PROJECTS.md write failed (will retry next scan):', err.message);
        try { fs.unlinkSync(PROJECTS_MD + '.tmp'); } catch { /* no stranded tmp */ }
      }
    }
    lastSnapshot = snapshot;
    return snapshot;
  })();
  scanInFlight.finally(() => { scanInFlight = null; });
  return scanInFlight;
}

const getSnapshot = () => lastSnapshot;

module.exports = { scan, getSnapshot, SCAN_TTL_MS, RUNNABLE };
