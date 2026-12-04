'use strict';
// Offline-export regression tests for the web app: service worker, host config,
// the bundled libraries and the messages around them — plus live backup's
// folders and queue, with sign-in and the upload endpoint stubbed. `npm test` runs them in
// Chromium and WebKit (Chrome and Safari on an iPad are both WebKit);
// `ENGINES=webkit npm test` runs one engine. Needs the playwright dev dependency
// and its browsers (`npx playwright install chromium webkit`). In CI (or with
// --strict) a scenario that cannot run counts as a failure, not a skip.
//
// Each scenario serves snapshots of the app under that snapshot's own
// staticwebapp.config.json (routes, headers, rewrites, fallback, case-sensitive
// names like Azure), drives a persistent browser profile ("relaunch" closes and
// reopens it, as when the app is reopened), and cuts the network by refusing
// connections. Before every offline launch the browser's own HTTP cache is
// cleared, so what loads offline is what the service worker kept. Snapshots:
//   current    the working tree (the files in web-files.txt)
//   baselines  earlier releases from git history: the one before this, and the
//              newest release for each other set of library file names
//   next       current with the version bumped (a later release)
//   renamed    next with JSZip under a new file name (a library upgrade)
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const pw = require('playwright');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nps-offline-test-'));
const ENGINES = (process.env.ENGINES || 'chromium,webkit').split(',').map(e => e.trim()).filter(Boolean);
const STRICT = !!process.env.CI || process.argv.includes('--strict');
const POOL = Math.max(1, +process.env.POOL || 3);
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;   // e.g. ONLY=future-rename, to repeat one scenario
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cleanup = () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} };
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// ---- snapshots ----
const git = (...a) => execFileSync('git', a, { cwd: ROOT, maxBuffer: 256 << 20 });
const versionOf = sw => (String(sw).match(/const CACHE_NAME = 'nps-collector-v([\d.]+)'/) || [])[1];
// The file list the build uses: web-files.txt, a * matching within one folder.
function webFiles(dir) {
  const out = [];
  for (const pattern of fs.readFileSync(path.join(dir, 'web-files.txt'), 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))) {
    const d = path.dirname(pattern), base = path.basename(pattern);
    const re = new RegExp('^' + base.replace(/[.+?^$()|[\]\\{}]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
    const hits = fs.readdirSync(path.join(dir, d)).filter(f => re.test(f)).map(f => path.join(d, f).replace(/^\.\//, ''));
    if (!hits.length) throw new Error('web-files.txt: nothing matches ' + pattern);
    out.push(...hits);
  }
  return out;
}
function copyTree(from, to) {
  for (const f of webFiles(from).concat(['staticwebapp.config.json', 'web-files.txt', 'vendor/README.md'])) {
    fs.mkdirSync(path.join(to, path.dirname(f)), { recursive: true });
    fs.copyFileSync(path.join(from, f), path.join(to, f));
  }
  return to;
}
function archive(ref, to) {
  fs.mkdirSync(to, { recursive: true });
  const tar = to + '.tar';
  fs.writeFileSync(tar, git('archive', ref));
  execFileSync('tar', ['-xf', tar, '-C', to]);
  return to;
}
function edit(dir, file, from, to) {
  const p = path.join(dir, file), s = fs.readFileSync(p, 'utf8');
  if (!s.includes(from)) throw new Error(`${file}: "${from}" not found`);
  fs.writeFileSync(p, s.split(from).join(to));
}
// The library URLs a release's page loads, from its <script> tags.
const libsOf = html => [...String(html).matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
function buildSnapshots() {
  const cur = versionOf(fs.readFileSync(path.join(ROOT, 'sw.js')));
  const S = { current: { name: 'current', dir: copyTree(ROOT, path.join(TMP, 'current')), version: cur } };
  S.current.libs = libsOf(fs.readFileSync(path.join(S.current.dir, 'index.html')));
  // Releases in git history, newest first: one per CACHE_NAME.
  const seen = new Set([cur]), releases = [];
  for (const h of git('log', '--format=%H', '--', 'sw.js').toString().trim().split('\n').filter(Boolean)) {
    const v = versionOf(git('show', `${h}:sw.js`));
    if (!v || seen.has(v)) continue;
    seen.add(v);
    releases.push({ ref: h, version: v, libs: libsOf(git('show', `${h}:index.html`)) });
  }
  // The release before this one, and the newest release for each other set of
  // same-origin library names (CDN-era releases can't be served offline here).
  const key = r => r.libs.join('|'), picked = [];
  if (releases[0]) picked.push(releases[0]);
  const keys = new Set([key(S.current), releases[0] && key(releases[0])]);
  for (const r of releases) if (!keys.has(key(r)) && r.libs.every(u => u.startsWith('vendor/'))) { keys.add(key(r)); picked.push(r); }
  S.baselines = picked.map(r => ({ name: 'v' + r.version + '(' + r.ref.slice(0, 7) + ')', dir: archive(r.ref, path.join(TMP, 'rel-' + r.version)), version: r.version, libs: r.libs }));
  // A later release, and one that upgrades JSZip under a new name as vendor/README says.
  const next = String(Number(cur.split('.')[0]) + 90) + '.0';
  S.next = { name: 'next', dir: copyTree(ROOT, path.join(TMP, 'next')), version: next };
  edit(S.next.dir, 'sw.js', `'nps-collector-v${cur}'`, `'nps-collector-v${next}'`);
  edit(S.next.dir, 'index.html', `const APP_VERSION = '${cur}';`, `const APP_VERSION = '${next}';`);
  S.next.libs = S.current.libs;
  const ren = copyTree(S.next.dir, path.join(TMP, 'renamed'));
  const lib = fs.readdirSync(path.join(ren, 'vendor')).find(f => /^jszip-.*\.js$/.test(f));
  const renamed = lib.replace(/\.min\.js$|\.js$/, '-upgraded$&');
  fs.renameSync(path.join(ren, 'vendor', lib), path.join(ren, 'vendor', renamed));
  edit(ren, 'index.html', `src="vendor/${lib}"`, `src="vendor/${renamed}"`);
  edit(ren, 'sw.js', `'./vendor/${lib}'`, `'./vendor/${renamed}'`);
  // vendor/README step 3: a rewrite that served an old name from this file follows it.
  if (fs.readFileSync(path.join(ren, 'staticwebapp.config.json'), 'utf8').includes(`"/vendor/${lib}"`)) edit(ren, 'staticwebapp.config.json', `"/vendor/${lib}"`, `"/vendor/${renamed}"`);
  S.renamed = { name: 'renamed', dir: ren, version: next, renamedLib: '/vendor/' + renamed };
  S.renamed.libs = libsOf(fs.readFileSync(path.join(ren, 'index.html')));
  return S;
}

// ---- a small Static Web App: routes, rewrites, fallback, global headers ----
const glob = g => new RegExp('^' + g.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\{([^}]*)\}/g, (_, a) => '(?:' + a.split(',').join('|') + ')').replace(/\*/g, '.*') + '$');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain' };
// Azure's file names are case-sensitive; the Mac's disk is not.
function resolveExact(root, rel) {
  let dir = root;
  for (const part of rel.split('/').filter(Boolean)) {
    let names; try { names = fs.readdirSync(dir); } catch (e) { return null; }
    if (!names.includes(part)) return null;
    dir = path.join(dir, part);
  }
  return fs.statSync(dir).isFile() ? dir : null;
}
const site = snap => ({ ...snap, cfg: JSON.parse(fs.readFileSync(path.join(snap.dir, 'staticwebapp.config.json'), 'utf8')), etag: `"${snap.version}"` });
function serve(st, req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.startsWith('/vendor/')) st.vendorHits.push(p);
  const dropped = (p === '/sw.js' && st.blockSw) || (st.drop && st.drop(req, p));
  // 503 fails a request at once; anything else truthy resets the connection.
  // WebKit may keep retrying a reset request, so only a navigation that must
  // fail as a network error is reset; downloads are failed with 503.
  if (dropped === 503) { res.writeHead(503, { 'cache-control': 'no-store' }); res.end(); return; }
  if (dropped) { req.socket.destroy(); return; }
  const cfg = st.site.cfg;
  const route = (cfg.routes || []).find(r => glob(r.route).test(p));
  if (route && route.rewrite) p = route.rewrite;
  if (p === '/') p = '/index.html';
  let file = resolveExact(st.site.dir, p), headers = Object.assign({}, cfg.globalHeaders, route && route.headers);
  if (!file) {
    const fb = cfg.navigationFallback;
    if (!fb || (fb.exclude || []).some(x => glob(x).test(p))) { res.writeHead(404, Object.assign({ 'content-type': 'text/html' }, cfg.globalHeaders)); res.end('Not found'); return; }
    file = resolveExact(st.site.dir, fb.rewrite); headers = Object.assign({}, cfg.globalHeaders);
  }
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (!h['cache-control']) h['cache-control'] = 'public, must-revalidate, max-age=30';
  if (!h['content-type']) h['content-type'] = TYPES[path.extname(file)] || 'application/octet-stream';
  h.etag = st.site.etag;
  if (req.headers['if-none-match'] === st.site.etag) { res.writeHead(304, h); res.end(); return; }
  const body = fs.readFileSync(file);
  res.writeHead(200, Object.assign(h, { 'content-length': body.length }));
  res.end(body);
}
// "Offline" stops the server listening, so every connection is refused at once,
// as with no signal; a dropped download resets one connection.
function startServer() {
  const st = { site: null, blockSw: false, drop: null, vendorHits: [] };
  const server = http.createServer((req, res) => serve(st, req, res));
  const sockets = new Set();
  server.on('connection', c => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
  return new Promise(r => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const srv = { st, base: `http://127.0.0.1:${port}`, offline: false };
    srv.setOffline = on => new Promise(done => {
      if (on === srv.offline) return done();
      srv.offline = on;
      if (on) { server.close(() => done()); sockets.forEach(c => c.destroy()); }
      else server.listen(port, '127.0.0.1', done);
    });
    r(srv);
  }));
}
// Requests the service worker makes itself (its install) carry sw.js as referrer.
const fromWorker = req => /\/sw\.js$/.test(req.headers.referer || '');

// ---- one browser profile per scenario ----
async function session(engine, srv) {
  const dir = fs.mkdtempSync(path.join(TMP, engine + '-profile-'));
  let ctx = null, page = null;
  const s = {
    dir,
    dialogs: [],
    console: [],
    async launch() {
      await s.close();
      ctx = await pw[engine].launchPersistentContext(dir, { serviceWorkers: 'allow' });
      page = ctx.pages()[0] || await ctx.newPage();
      page.on('dialog', d => { s.dialogs.push(d.message()); d.accept(); });
      page.on('console', m => { if (/error|warn/.test(m.type())) s.console.push(m.type() + ': ' + m.text().slice(0, 160)); });
      page.on('pageerror', e => s.console.push('pageerror: ' + e.message.slice(0, 160)));
      return s;
    },
    async open(p = '/index.html') { await page.goto(srv.base + p, { waitUntil: 'load', timeout: 60000 }); return s; },
    page: () => page,
    // On Linux, WebKit's storage process can still be writing to the profile for
    // a moment after the browser closes: wait before reopening it.
    async close() { if (ctx) { const c = ctx; ctx = null; await c.close(); if (process.platform === 'linux') await sleep(1500); } },
    // Empty the browser's HTTP cache, so only the service worker can serve offline.
    async clearHttpCache() {
      if (engine === 'chromium' && ctx) { const cdp = await ctx.newCDPSession(page); await cdp.send('Network.clearBrowserCache'); await cdp.detach(); }
      await s.close();
      // WebKit's HTTP cache: NetworkCache on macOS, WebKitCache on Linux (CI).
      // CacheStorage, the service worker's own cache, stays.
      const walk = (d, depth) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) {
        const full = path.join(d, e.name);
        if (/^(NetworkCache|WebKitCache)$/.test(e.name)) fs.rmSync(full, { recursive: true, force: true });
        else if (depth < 3) walk(full, depth + 1);
      } };
      walk(dir, 0);
    },
    libs: () => page.evaluate(() => ({ JSZip: typeof JSZip, ExcelJS: typeof ExcelJS, docx: typeof docx, app: APP_VERSION, bar: document.getElementById('appVersion').textContent })),
    cache: name => page.evaluate(async n => (await caches.has(n)) ? (await (await caches.open(n)).keys()).map(r => new URL(r.url).pathname) : null, name),
    cacheNames: () => page.evaluate(() => caches.keys()),
    settled: () => page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return !!(r && r.active && r.active.state === 'activated' && !r.installing && !r.waiting); }),
    hashOf: (name, p) => page.evaluate(async ([n, p]) => { const r = await (await caches.open(n)).match(p); if (!r) return null; const d = await crypto.subtle.digest('SHA-256', await r.arrayBuffer()); return 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(d))); }, [name, p]),
  };
  return s;
}
async function until(fn, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await fn()) return; } catch (e) { /* page busy */ } await sleep(200); }
  throw new Error('timed out waiting for ' + what);
}
// The page's and the worker's state, every cache's contents and the console, for a failure report.
async function stateOf(s) {
  let out;
  try {
    out = JSON.stringify(await s.page().evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      const o = { url: location.pathname, app: typeof APP_VERSION !== 'undefined' ? APP_VERSION : null, onLine: navigator.onLine, controlled: !!navigator.serviceWorker.controller,
        parks: typeof forestData !== 'undefined' ? Object.keys(forestData).length : null, questions: typeof tgLoaded !== 'undefined' ? tgLoaded : null,
        sw: r && { active: r.active && r.active.state, installing: !!r.installing, waiting: !!r.waiting } };
      for (const k of await caches.keys()) o[k] = (await (await caches.open(k)).keys()).map(q => new URL(q.url).pathname);
      return o;
    }));
  } catch (e) { out = '(no page: ' + e.message.split('\n')[0] + ')'; }
  return out + (s.console.length ? ' console: ' + JSON.stringify(s.console.slice(-8)) : '');
}
const cacheName = snap => 'nps-collector-v' + snap.version;
const vendorPaths = snap => snap.libs.map(u => '/' + u);
const sha = file => 'sha256-' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64');
// What an install must have stored before a scenario goes on: the page, the
// two data files and the libraries.
const DATA = ['/index.html', '/envirocheck_checklists.json', '/nps_locations.json'];
async function install(s, srv, snap) {
  srv.st.site = site(snap);
  await (await s.launch()).open();
  await until(s.settled, 60000, 'the service worker to activate');
  await until(async () => { const c = (await s.cache(cacheName(snap))) || []; return DATA.concat(vendorPaths(snap)).every(v => c.includes(v)); }, 90000, 'the page, data and libraries in ' + cacheName(snap));
}
async function goOffline(s, srv) {
  await s.clearHttpCache();
  await srv.setOffline(true);
  await (await s.launch()).open();
}
// The libraries may arrive a moment after load (the page loads missing ones itself).
async function libsLoaded(s) {
  try { await s.page().waitForFunction(() => typeof JSZip !== 'undefined' && typeof ExcelJS !== 'undefined' && typeof docx !== 'undefined', null, { timeout: 15000 }); }
  catch (e) { throw new Error('libraries missing offline: ' + JSON.stringify(await s.libs())); }
}

// A finding with a photo, then the ZIP export and the Word Report, both captured
// in the page. Picks the first region, park, question and priority, so a data
// rebuild can't break it.
const step = (page, fn, what) => page.waitForFunction(fn, null, { timeout: 90000 }).catch(e => { throw new Error('offline export: ' + what + ' — ' + e.message.split('\n')[0]); });
async function exportWorks(page) {
  await step(page, () => typeof forestData !== 'undefined' && Object.keys(forestData).length > 0 && tgLoaded, 'park and question data never loaded');
  const firstValue = sel => page.evaluate(sel => [...document.querySelector(sel).options].find(o => o.value).value, sel);
  await page.selectOption('#regionSelect', await firstValue('#regionSelect'));
  await step(page, () => [...document.querySelector('#forestSelect').options].some(o => o.value), 'no parks in the first region');
  await page.selectOption('#forestSelect', await firstValue('#forestSelect'));
  await page.fill('#tgSearch', 'oil');
  await page.waitForSelector('#tgResults .tg-item');
  await page.click('#tgResults .tg-item');
  await page.fill('#entryDetails', 'offline test');
  await page.click('.score-btn');
  const jpg = Buffer.from(await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 640; c.height = 480; c.getContext('2d').fillRect(0, 0, 640, 480); return c.toDataURL('image/jpeg', 0.8).split(',')[1]; }), 'base64');
  await page.setInputFiles('#file_p_main', { name: 'x.jpg', mimeType: 'image/jpeg', buffer: jpg });
  await step(page, () => currentPhotos.p_main && currentPhotos.p_main.unsaved === false, 'the photo was never stored');
  await page.click('#saveBtn');
  await step(page, () => savedEntries.length >= 1, 'the entry was never saved');
  const r = await page.evaluate(async () => {
    const got = {}; window.shareOrDownload = async (blob, name) => { got[name] = blob; return true; };
    exportDateMode = 'all';
    await runExport();
    await generateWordReport();
    const zipName = Object.keys(got).find(n => n.endsWith('.zip'));
    const inZip = zipName ? Object.keys((await JSZip.loadAsync(got[zipName])).files) : [];
    return { inZip, word: Object.keys(got).some(n => n.endsWith('.docx')), toast: document.getElementById('toast').textContent };
  });
  const ok = r.inZip.some(n => n.endsWith('.xlsx')) && r.inZip.some(n => n.endsWith('.csv')) && r.inZip.some(n => n.endsWith('.jpg')) && r.word;
  if (!ok) throw new Error('offline export incomplete: ' + JSON.stringify(r));
}
async function offlineCheck(s, srv, want) {
  await goOffline(s, srv);
  if (want) { const l = await s.libs(); if (l.app !== want.version) throw new Error(`offline the app is v${l.app}, not v${want.version}`); }
  await libsLoaded(s);
  await exportWorks(s.page());
}

// ---- scenarios with a service worker ----
const SCENARIOS = {
  // A fresh install works with no signal.
  async fresh(s, srv, S) {
    await install(s, srv, S.current);
    await offlineCheck(s, srv, S.current);
  },
  // Every library download fails during the first open: the bar says so, and
  // once the signal is back the page loads them itself, without a reload.
  async 'dropped-downloads'(s, srv, S) {
    srv.st.drop = (req, p) => p.startsWith('/vendor/') && 503;
    srv.st.site = site(S.current);
    await (await s.launch()).open();
    await until(s.settled, 60000, 'the service worker to activate');
    const l = await s.libs();
    if (l.JSZip !== 'undefined' || !/export library missing/.test(l.bar)) throw new Error('expected the libraries missing and flagged: ' + JSON.stringify(l));
    srv.st.drop = null;
    await s.page().evaluate(() => window.dispatchEvent(new Event('online')));
    await libsLoaded(s);
    await until(async () => { const c = (await s.cache(cacheName(S.current))) || []; return vendorPaths(S.current).every(v => c.includes(v)); }, 30000, 'the worker to store the libraries the page loaded');
    await until(async () => !/missing/.test((await s.libs()).bar), 10000, 'the bar to clear');
    await offlineCheck(s, srv, S.current);
  },
  // An upgrade copies the libraries it already holds (no downloads), checked by hash.
  async 'upgrade-reuses-libraries'(s, srv, S) {
    await install(s, srv, S.current);
    srv.st.site = site(S.next); srv.st.vendorHits = [];
    srv.st.drop = (req, p) => p.startsWith('/vendor/') && 503;
    await (await s.launch()).open();
    await until(async () => { const k = await s.cacheNames(); return k.length === 1 && k[0] === cacheName(S.next); }, 60000, 'the upgrade to replace the old cache');
    for (const v of vendorPaths(S.next)) if (await s.hashOf(cacheName(S.next), v) !== sha(path.join(S.next.dir, v))) throw new Error(v + ' missing or wrong in the new cache');
    if (srv.st.vendorHits.length) throw new Error('library downloads during the upgrade: ' + srv.st.vendorHits.join(', '));
    srv.st.drop = null;
    await offlineCheck(s, srv, S.next);
  },
  // A damaged library in the old cache is not carried into the new release.
  async 'upgrade-heals-bad-copy'(s, srv, S) {
    await install(s, srv, S.current);
    const bad = vendorPaths(S.current)[0];
    await s.page().evaluate(async ([n, p]) => (await caches.open(n)).put(p, new Response('/* damaged */', { headers: { 'content-type': 'text/javascript' } })), [cacheName(S.current), bad]);
    srv.st.site = site(S.next);
    await (await s.launch()).open();
    await until(async () => { const k = await s.cacheNames(); return k.length === 1 && k[0] === cacheName(S.next); }, 60000, 'the upgrade to replace the old cache');
    if (await s.hashOf(cacheName(S.next), bad) !== sha(path.join(S.next.dir, bad))) throw new Error('the damaged ' + bad + ' was kept');
    await offlineCheck(s, srv, S.next);
  },
  // An upgrade that renames a library stores the new file and reuses the others.
  async 'upgrade-renamed-library'(s, srv, S) {
    await install(s, srv, S.current);
    srv.st.site = site(S.renamed);
    await (await s.launch()).open();
    await until(async () => { const k = await s.cacheNames(); return k.length === 1 && k[0] === cacheName(S.renamed); }, 60000, 'the upgrade to replace the old cache');
    const c = await s.cache(cacheName(S.renamed));
    for (const v of vendorPaths(S.renamed)) if (!c.includes(v)) throw new Error(v + ' missing from the new cache');
    await offlineCheck(s, srv, S.renamed);
  },
  // The libraries are installed before the 4 MB file: a first install whose own
  // downloads are cut from nps_locations.json on still keeps them.
  async 'install-order'(s, srv, S) {
    let cut = false;
    srv.st.drop = (req, p) => {
      if (req.headers['sec-fetch-dest'] === 'script' && p.startsWith('/vendor/')) return 503;   // nothing in the browser's own cache
      if (fromWorker(req) && p === '/nps_locations.json') cut = true;
      return cut && fromWorker(req) && 503;
    };
    srv.st.site = site(S.current);
    await (await s.launch()).open();
    await until(s.settled, 60000, 'the service worker to activate');
    await until(async () => { const c = (await s.cache(cacheName(S.current))) || []; return vendorPaths(S.current).every(v => c.includes(v)); }, 30000, 'the libraries in the cache although the install was cut at nps_locations.json');
  },
  // After an update cut short (the old cache is kept), offline shows this
  // release, and the next online open finishes the update.
  async 'cut-update-precedence'(s, srv, S) {
    await install(s, srv, S.current);
    let navDropped = false;
    srv.st.site = site(S.next);
    srv.st.drop = (req, p) => {
      if (!navDropped && req.headers['sec-fetch-mode'] === 'navigate') { navDropped = true; return true; }   // the old worker serves its cached page
      return fromWorker(req) && p === '/nps_locations.json' && 503;
    };
    await (await s.launch()).open();
    await until(async () => (await s.cacheNames()).length === 2 && await s.settled() && ((await s.cache(cacheName(S.next))) || []).includes('/index.html'), 60000, 'the cut-short update');
    srv.st.drop = null;
    await offlineCheck(s, srv, S.next);
    await srv.setOffline(false);
    await (await s.launch()).open();
    await until(async () => { const k = await s.cacheNames(); return k.length === 1 && k[0] === cacheName(S.next); }, 30000, 'the next online open to retire the old cache');
  },
  // A later release that renames a library, served by this release's worker
  // before its own installs: this worker stores the new file name too.
  async 'future-rename-before-install'(s, srv, S) {
    await install(s, srv, S.current);
    srv.st.site = site(S.renamed); srv.st.blockSw = true;
    await (await s.launch()).open();
    await until(async () => ((await s.cache(cacheName(S.current))) || []).includes(S.renamed.renamedLib), 20000, 'this worker to store ' + S.renamed.renamedLib);
    await offlineCheck(s, srv, S.renamed);
  },
};
// Updating from each baseline release: cut short, and never installed.
function baselineScenarios(S) {
  const out = {};
  for (const b of S.baselines) {
    out['from-' + b.name + '-cut-short'] = async (s, srv) => {
      await install(s, srv, b);
      srv.st.site = site(S.current);
      srv.st.drop = (req, p) => fromWorker(req) && p === '/nps_locations.json' && 503;
      await (await s.launch()).open();
      await until(async () => { const c = (await s.cache(cacheName(S.current))) || []; return (await s.settled()) && vendorPaths(S.current).every(v => c.includes(v)); }, 60000, 'the new install to store the libraries');
      srv.st.drop = null;
      await offlineCheck(s, srv, S.current);
    };
    out['from-' + b.name + '-never-installed'] = async (s, srv) => {
      await install(s, srv, b);
      srv.st.site = site(S.current); srv.st.blockSw = true;
      await (await s.launch()).open();
      await until(async () => { for (const k of await s.cacheNames()) { const t = await s.page().evaluate(async k => { const m = await (await caches.open(k)).match('/index.html'); return m ? m.text() : ''; }, k); if (t.includes(`const APP_VERSION = '${S.current.version}'`)) return true; } return false; }, 20000, 'the old worker to keep the new page');
      await offlineCheck(s, srv, S.current);
    };
  }
  return out;
}

// ---- checks without a browser ----
async function staticChecks(S) {
  const errs = [];
  // The service worker's hashes are the files' hashes, and its list is the page's.
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const listed = Object.fromEntries([...sw.matchAll(/'\.\/(vendor\/[^']+)': '(sha256-[^']+)'/g)].map(m => [m[1], m[2]]));
  for (const [f, h] of Object.entries(listed)) if (!fs.existsSync(path.join(ROOT, f)) || sha(path.join(ROOT, f)) !== h) errs.push(`sw.js hash for ${f} does not match the file`);
  const tags = S.current.libs;
  if (tags.slice().sort().join() !== Object.keys(listed).sort().join()) errs.push(`index.html loads ${tags.join(', ')} but sw.js lists ${Object.keys(listed).join(', ')}`);
  // Every same-origin library name any release has used is still served, with a
  // current library's bytes, and only the versioned .js files are immutable.
  const srv = await startServer(); srv.st.site = site(S.current);
  const get = p => new Promise((r, j) => http.get(srv.base + p, res => { const b = []; res.on('data', d => b.push(d)); res.on('end', () => r({ status: res.statusCode, type: res.headers['content-type'], cc: res.headers['cache-control'], body: Buffer.concat(b) })); }).on('error', j));
  try {
    const current = new Set(fs.readdirSync(path.join(ROOT, 'vendor')).filter(f => f.endsWith('.js')).map(f => sha(path.join(ROOT, 'vendor', f))));
    const everUsed = new Set(tags.filter(u => u.startsWith('vendor/')).map(u => '/' + u));
    for (const h of git('log', '--format=%H', '--', 'index.html').toString().trim().split('\n').filter(Boolean)) for (const u of libsOf(git('show', `${h}:index.html`))) if (u.startsWith('vendor/')) everUsed.add('/' + u);
    const legacy = [...fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').matchAll(/data-legacy="([^"]+)"/g)].map(m => '/' + m[1]);
    for (const u of new Set([...everUsed, ...legacy])) {
      const r = await get(u);
      const h = 'sha256-' + crypto.createHash('sha256').update(r.body).digest('base64');
      if (r.status !== 200 || !/javascript/.test(r.type || '') || !current.has(h)) errs.push(`${u} (used by an earlier release) is not served as a current library: ${r.status} ${r.type}`);
    }
    for (const u of vendorPaths(S.current)) { const r = await get(u); if (!/immutable/.test(r.cc || '')) errs.push(u + ' is not served as immutable'); }
    for (const u of ['/vendor/README.md', '/vendor/LICENSE-docx.txt']) { const r = await get(u); if (r.status !== 200 || /immutable/.test(r.cc || '')) errs.push(u + ' is missing or served as immutable (its name carries no version)'); }
    { const u = vendorPaths(S.current)[0]; const r = await get(u.replace(/\.js$/, '.JS')); if (r.status !== 404) errs.push('a wrong-case library name is served (Azure would 404)'); }
  } finally { await srv.setOffline(true); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the messages, the bars, the toasts, without a service worker ----
async function messages(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  const open = async (width, cut, decline) => {
    const ctx = await b.newContext({ serviceWorkers: 'block', viewport: { width, height: 1000 } });
    const page = await ctx.newPage(); const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); (decline && d.type() === 'confirm') ? d.dismiss() : d.accept(); });
    if (cut) await ctx.route(u => new URL(u).pathname.startsWith('/vendor/' + cut), r => r.abort());
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded, null, { timeout: 30000 });
    return { ctx, page, dialogs };
  };
  const toastOf = page => page.evaluate(() => { const t = document.getElementById('toast'), r = t.getBoundingClientRect(); return { text: t.textContent, cls: t.className, fits: r.left >= 0 && r.right <= innerWidth }; });
  const barFits = page => page.evaluate(() => [...document.querySelectorAll('#bottomActions button')].filter(b => b.offsetParent).every(b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }));
  const note = () => savedEntries.push({ id: 'test', timestamp: new Date().toISOString(), photos: {}, score: NOTE, details: 'a note' });
  try {
    for (const cut of ['jszip', 'exceljs', 'docx']) {
      const { ctx, page, dialogs } = await open(320, cut);
      const r = await page.evaluate(async ([cut, noteSrc]) => {
        const toast = () => document.getElementById('toast').textContent;
        const res = { bar: document.getElementById('appVersion').textContent };
        (new Function(noteSrc))(); exportDateMode = 'all';
        window.__got = {}; window.shareOrDownload = async (blob, name) => { window.__got[name] = blob; return true; };
        if (cut !== 'docx') { await runExport(); res.export = toast(); }
        if (cut === 'exceljs') { await handlePriorFile({ target: { files: [new File(['x'], 'p.xlsx')] } }); res.prior = toast(); }
        if (cut === 'jszip') { await handleTankFile({ target: { files: [new File(['x'], 't.docx')] } }); res.tank = toast(); }
        if (cut === 'docx') {
          await generateWordReport(); res.word = toast();
          await runExport(); res.export = toast();
          const zipName = Object.keys(window.__got).find(n => n.endsWith('.zip'));
          res.inZip = zipName ? Object.keys((await JSZip.loadAsync(window.__got[zipName])).files) : [];
        }
        // "updating…" with a library missing: the warning shows, and the bar still fits.
        await caches.open('nps-collector-v0.1'); _versionTries = 0; paintVersion();
        await new Promise(r => setTimeout(r, 300)); res.barUpdating = document.getElementById('appVersion').textContent;
        return res;
      }, [cut, `(${note.toString()})()`]);
      r.barFits = await barFits(page);
      await page.evaluate(() => caches.delete('nps-collector-v0.1'));
      const want = (k, re) => { if (!re.test(r[k] || '')) errs.push(`${cut}/${k}: ${JSON.stringify(r[k])}`); };
      want('bar', /export library missing/); want('barUpdating', /export library missing/);
      if (!r.barFits) errs.push(cut + ': the bottom-bar buttons run off a 320 px screen');
      if (cut !== 'docx') want('export', /^Export library didn’t load — connect to the internet, then try again/);
      if (cut === 'jszip') want('tank', /^Import library didn’t load/);
      if (cut === 'exceljs') want('prior', /^Excel library didn’t load/);
      if (cut === 'docx') {
        want('word', /^Word library didn’t load/);
        if (!dialogs.some(d => /will NOT include the Notes & Findings document/.test(d))) errs.push('docx: no confirmation before exporting without the Word files: ' + JSON.stringify(dialogs));
        if (!(r.inZip || []).includes('MISSING_WORD_FILES.txt')) errs.push('docx: the ZIP does not say the Word files are missing: ' + JSON.stringify(r.inZip));
        want('export', /without the Notes & Findings document/);
      }
      await ctx.close();
    }
    // Declining the confirmation ships nothing.
    {
      const { ctx, page } = await open(744, 'docx', true);
      const r = await page.evaluate(async noteSrc => {
        (new Function(noteSrc))(); exportDateMode = 'all';
        let sent = 0; window.shareOrDownload = async () => { sent++; return true; };
        await runExport(); return { sent, toast: document.getElementById('toast').textContent };
      }, `(${note.toString()})()`);
      if (r.sent || !/cancelled/.test(r.toast)) errs.push('declining the Word-files confirmation still exported: ' + JSON.stringify(r));
      await ctx.close();
    }
    // A Word document that fails to build is asked about the same way.
    {
      const { ctx, page, dialogs } = await open(744);
      const r = await page.evaluate(async noteSrc => {
        window.buildNotesDocx = async () => { throw new Error('boom'); };
        (new Function(noteSrc))(); exportDateMode = 'all';
        const got = {}; window.shareOrDownload = async (blob, name) => { got[name] = blob; return true; };
        await runExport();
        const zipName = Object.keys(got).find(n => n.endsWith('.zip'));
        return { inZip: zipName ? Object.keys((await JSZip.loadAsync(got[zipName])).files) : [], toast: document.getElementById('toast').textContent };
      }, `(${note.toString()})()`);
      if (!dialogs.some(d => /could not be built/.test(d)) || !r.inZip.includes('MISSING_WORD_FILES.txt')) errs.push('a failed Notes & Findings document was not asked about or recorded: ' + JSON.stringify({ dialogs, r }));
      await ctx.close();
    }
    // A library that failed at load arrives once the signal is back, without a reload.
    {
      const { ctx, page } = await open(744, 'jszip');
      await ctx.unrouteAll({ behavior: 'ignoreErrors' });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      try { await page.waitForFunction(() => typeof JSZip !== 'undefined' && !/missing/.test(document.getElementById('appVersion').textContent), null, { timeout: 10000 }); }
      catch (e) { errs.push('the page did not load the missing library when the signal came back'); }
      await ctx.close();
    }
    // Toasts: they fit, stay up long enough (capped), a warning fades in its own
    // colour, an older timer never hides a newer toast, and a routine reminder
    // waits its turn.
    {
      const { ctx, page } = await open(744);
      await page.evaluate(m => showToast(m, true), 'Exported 40 entries, 120 photos — without the Notes & Findings document and the LOC site forms');
      if (!(await toastOf(page)).fits) errs.push('the longest toast runs off a 744 px screen');
      await sleep(3200);
      if (!(await toastOf(page)).cls.includes('show')) errs.push('a long toast was gone after 3 s');
      await page.evaluate(() => { showToast('first'); setTimeout(() => showToast('⚠ second, and long enough to need more than two and a half seconds on screen', true), 1500); });
      await sleep(3000);
      if (!(await toastOf(page)).cls.includes('show')) errs.push("an earlier toast's timer hid a newer one");
      const delays = await page.evaluate(() => { const seen = []; const orig = window.setTimeout; window.setTimeout = (f, ms) => { seen.push(ms); return orig(f, ms); }; showToast('x'.repeat(2000)); window.setTimeout = orig; return seen; });
      if (Math.max(...delays) > 10000) errs.push('a very long toast stays up more than 10 s: ' + delays);
      await page.evaluate(() => { showToast('⚠ the important one', true); showToast('⚠ Storage 80% full — export soon', true, true); });
      if ((await toastOf(page)).text !== '⚠ the important one') errs.push('a routine reminder replaced a warning on screen');
      const hidden = await page.evaluate(() => new Promise(r => { const t = document.getElementById('toast'); t.addEventListener('transitionstart', () => r(t.className), { once: true }); setTimeout(() => r('no fade: ' + t.className), 11000); }));
      if (!/toast-warn/.test(hidden) || /show/.test(hidden)) errs.push('a warning does not fade out in its own colour: ' + hidden);
      await page.waitForFunction(() => /Storage 80%/.test(document.getElementById('toast').textContent) && document.getElementById('toast').classList.contains('show'), null, { timeout: 5000 })
        .catch(() => errs.push('the waiting storage reminder never showed'));
      const ios = await page.evaluate(() => { window.Capacitor = { isNativePlatform: () => true }; const a = libraryAdvice(); delete window.Capacitor; return a; });
      if (ios !== 'update the app') errs.push('iOS advice: ' + ios);
      await ctx.close();
    }
    // The header fits every iPad width, portrait and landscape, and phones: no
    // sideways scroll, every button on screen, and the title never under them.
    for (const w of [320, 375, 744, 768, 820, 834, 1024, 1133, 1180, 1194]) {
      const { ctx, page } = await open(w);
      const r = await page.evaluate(() => {
        const vis = e => e.offsetParent && e.getBoundingClientRect().width > 0;
        const btns = [...document.querySelectorAll('.header-actions > button, .header-actions .overflow-btn')].filter(vis).map(b => b.getBoundingClientRect());
        const title = [...document.querySelectorAll('.header > div:first-child > *')].filter(vis).map(e => e.getBoundingClientRect());
        const actions = document.querySelector('.header-actions').getBoundingClientRect();
        const titleRight = Math.max(...title.map(t => t.right)), titleBottom = Math.max(...title.map(t => t.bottom));
        return { over: document.documentElement.scrollWidth - innerWidth, offscreen: btns.filter(b => b.left < 0 || b.right > innerWidth).length,
          overlap: titleRight > actions.left + 1 && titleBottom > actions.top + 1 };
      });
      if (r.over > 0) errs.push(`at ${w} px the page scrolls sideways by ${r.over} px`);
      if (r.offscreen) errs.push(`at ${w} px ${r.offscreen} header button(s) are off screen`);
      if (r.overlap) errs.push(`at ${w} px the header title runs under its buttons`);
      await ctx.close();
    }
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- live backup: which folder, which day, what waits, what is sent again ----
// Sign-in and the upload endpoint are stubbed; everything else is the app. The
// audit starts at ACAD on a Monday and moves to SACR on the Friday, with SACR
// picked in the app — the ACAD_SACR audit of September 2026 — and a new audit
// starts three weeks later.
async function liveBackup(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [], uploads = [], dialogs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    await ctx.route(u => ['/.auth/me', '/api/upload'].includes(new URL(u).pathname), r => {
      const req = r.request(), json = o => r.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
      if (new URL(req.url()).pathname === '/.auth/me') return json({ clientPrincipal: { userDetails: 'tester@example.com' } });
      if (req.method() !== 'POST') return json({ ok: true, configured: true, targets: [{ key: 'nps', label: 'NPS — Audits' }] });
      const p = JSON.parse(req.postData() || '{}');
      uploads.push({ folder: p.folder, path: p.path, text: /\.csv$/.test(p.path) ? Buffer.from(p.contentBase64, 'base64').toString('utf8') : '' });
      return json({ ok: true });
    });
    const page = await ctx.newPage();
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded && backupUser, null, { timeout: 30000 });
    // Helpers in the page: a photo's bytes, an entry with one photo, and a drain
    // run until only photos that cannot be read are left.
    await page.evaluate(() => {
      const noon = daysAgo => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(12, 0, 0, 0); return d.getTime(); };
      const ymd = t => { const d = new Date(t); return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };
      window.__t = { monday: noon(40), friday: noon(36), later: noon(12) };
      window.__exp = { acad: 'ACAD/' + new Date(__t.monday).getFullYear() + '/Live Backup', caco: 'CACO/' + new Date(__t.later).getFullYear() + '/Live Backup',
        monDay: ymd(__t.monday + 60000), friDay: ymd(__t.friday + 60000), laterDay: ymd(__t.later + 60000), device: deviceId() };
      window.__store = key => { const c = document.createElement('canvas'); c.width = 8; c.height = 8; c.getContext('2d').fillRect(0, 0, 8, 8);
        return savePhotoToDB(key, dataUrlToUint8Array(c.toDataURL('image/jpeg')).buffer, 'image/jpeg'); };
      window.__entry = async (t, park, stored = true) => {
        const id = 'e_' + t + '_' + Math.random().toString(36).slice(2, 6), key = photoDBKey(id, 'p_main');
        if (stored) await __store(key);
        savedEntries.push({ id, park, location: 'Test site', siteName: 'Test site', score: NOTE, details: 'test', timestamp: new Date(t).toISOString(),
          photos: { p_main: { dbKey: key, timestamp: new Date(t + 60000).toISOString(), fileType: 'image/jpeg', thumbnail: '' } } });
        saveAll();
        return key;
      };
      window.__settle = async () => {
        for (let i = 0; i < 400; i++) {
          if (!_backupBusy) { await drainBackupQueue(); if (!_backupBusy && backupQueue.every(q => q.unreadable)) return; }
          await new Promise(r => setTimeout(r, 50));
        }
        throw new Error('the queue never settled: ' + JSON.stringify(backupQueue));
      };
      window.__badge = () => { const e = document.getElementById('backupBadge'); return { text: e.textContent, title: e.title }; };
      window.exportParkCode = () => 'SACR';            // the park picked in the app is the audit's second one
      backupCfg.on = true; backupCfg.folder = ''; saveBackupCfg();
      document.getElementById('backupOn').checked = true;
    });
    const exp = await page.evaluate(() => __exp);
    const up = (folder, p) => uploads.some(u => u.folder === folder && u.path === p);
    const photo = (key, day) => 'photos/' + day + '/' + key + '.jpg';
    const state = 'state/' + exp.device + '_state.json';

    // One audit across two parks, one photo not readable yet: everything goes to
    // the audit's first park, each photo under the day it was taken, and the
    // unreadable one stays waiting instead of the badge saying backed up.
    const k = await page.evaluate(async () => {
      const a1 = await __entry(__t.monday, 'ACAD'), a2 = await __entry(__t.monday + 3600e3, 'ACAD', false), s1 = await __entry(__t.friday, 'SACR');
      backupQueue = []; backupDone = []; saveBackupQueue(); _backupReconciled = false;   // as after a launch
      await __settle();
      return { a1, a2, s1, queue: backupQueue.map(q => q.key), badge: __badge() };
    });
    if (!up(exp.acad, photo(k.a1, exp.monDay))) errs.push('the Monday ACAD photo is not in ' + exp.acad + '/photos/' + exp.monDay);
    if (!up(exp.acad, photo(k.s1, exp.friDay))) errs.push('the Friday SACR photo is not in the audit folder ' + exp.acad + '/photos/' + exp.friDay);
    if (!up(exp.acad, state)) errs.push('the state file is not in the audit folder ' + exp.acad);
    if (uploads.some(u => /^SACR\//.test(u.folder))) errs.push('something went to the SACR folder picked in the app: ' + JSON.stringify(uploads.filter(u => /^SACR\//.test(u.folder)).map(u => u.folder + '/' + u.path)));
    const csv = (uploads.filter(u => u.folder === exp.acad && /photos_.*\.csv$/.test(u.path)).pop() || {}).text || '';
    if (!/,Folder\r?\n/.test(csv) || !csv.includes(k.a1 + '.jpg') || !csv.includes(exp.acad + '/photos/' + exp.monDay)) errs.push('the photo index does not give each photo its folder: ' + JSON.stringify(csv.slice(0, 300)));
    if (uploads.some(u => u.path.includes(k.a2))) errs.push('a photo with no bytes was uploaded');
    if (!k.queue.includes(k.a2) || !/waiting/.test(k.badge.text) || !/could not be read/.test(k.badge.title)) errs.push('an unreadable photo was dropped or hidden: ' + JSON.stringify(k));

    // Once it can be read it goes up, and a photo nothing refers to any more is dropped.
    const k2 = await page.evaluate(async a2 => {
      await __store(a2);
      backupQueue.push({ k: 'photo', key: 'e_1000000000000_gone__p_main' }); saveBackupQueue();
      await __settle();
      return { queue: backupQueue.map(q => q.key), badge: __badge() };
    }, k.a2);
    if (!up(exp.acad, photo(k.a2, exp.monDay))) errs.push('the photo that became readable never went up');
    if (k2.queue.length || !/backed up/.test(k2.badge.text)) errs.push('after the photo went up the queue is not empty: ' + JSON.stringify(k2));
    if (uploads.some(u => u.path.includes('_gone_'))) errs.push('a photo nothing refers to was uploaded');

    // Weeks later a new audit starts at another park: its own folder.
    const c1 = await page.evaluate(async () => {
      const c1 = await __entry(__t.later, 'CACO');
      queueBackup('photo', c1); backupQueue.push({ k: 'state' }); saveBackupQueue();
      await __settle();
      return c1;
    });
    if (!up(exp.caco, photo(c1, exp.laterDay))) errs.push('the new audit\'s photo is not in ' + exp.caco);
    if (!up(exp.caco, state)) errs.push('the state file did not move to the new audit\'s folder ' + exp.caco);

    // Send everything now: every photo again, including the ones already sent,
    // each to its own audit's folder, after saying how many.
    uploads.length = 0;
    await page.evaluate(async () => { backupEverythingNow(); await __settle(); });
    for (const [key, folder, day] of [[k.a1, exp.acad, exp.monDay], [k.a2, exp.acad, exp.monDay], [k.s1, exp.acad, exp.friDay], [c1, exp.caco, exp.laterDay]])
      if (!up(folder, photo(key, day))) errs.push('Send everything now did not send ' + key + ' again to ' + folder + '/photos/' + day);
    if (!dialogs.some(d => /^Send all 4 photos/.test(d))) errs.push('Send everything now did not ask first: ' + JSON.stringify(dialogs));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the Repeat findings switch: hidden row, blank WASO cell, kept repeats ----
// For an audit without the last audit's report. Off, the form hides the Repeat
// Finding row (unless the entry is already marked as a repeat) and the WASO
// sheet leaves Repeat Finding blank instead of "No"; the switch survives a reload.
async function repeatSwitch(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    const load = async () => {
      await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
      await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded, null, { timeout: 30000 });
    };
    // The row's visibility, and the WASO Repeat Finding cells for an unmarked finding and a marked one.
    const state = () => page.evaluate(() => {
      const row = document.getElementById('repeatGroup');
      const plain = wasoRow({ score: '2b', park: 'ACAD', location: 'Shop — ACAD', timestamp: new Date().toISOString() }, { park: 'ACAD', str: '001' }, '');
      const marked = wasoRow({ score: '2a', park: 'ACAD', location: 'Shop — ACAD', timestamp: new Date().toISOString(), repeatOf: { year: 2021, park: 'ACAD', num: 3, priority: '2b' } }, { park: 'ACAD', str: '002' }, '');
      return { on: repeatFindingsOn, shown: row.style.display !== 'none', plain: plain[14], marked: marked[14] + ' ' + marked[15], stored: localStorage.getItem('nps_repeat_findings') };
    });
    await load();
    let s = await state();
    if (!s.on || !s.shown || s.plain !== 'No') errs.push('by default the switch is not on with the row shown and "No" written: ' + JSON.stringify(s));
    // Off, from Settings as a person would.
    await page.evaluate(() => showSettings());
    await page.uncheck('#repeatOn');
    s = await state();
    if (s.on || s.shown || s.plain !== '' || s.stored !== 'off') errs.push('switched off, the row still shows, the WASO cell is not blank, or it was not stored: ' + JSON.stringify(s));
    if (s.marked !== 'Yes 2021-Finding 003') errs.push('switched off, a finding already marked as a repeat lost it in the export: ' + s.marked);
    // Editing an entry that is already a repeat shows the row, so it can be seen and cleared.
    const edit = await page.evaluate(() => {
      loadNpsFields({ repeatOf: { year: 2021, park: 'ACAD', num: 3, priority: '2b' } });
      const shown = document.getElementById('repeatGroup').style.display !== 'none';
      resetNpsFields();
      return { shown, after: document.getElementById('repeatGroup').style.display !== 'none' };
    });
    if (!edit.shown || edit.after) errs.push('with the switch off, a marked entry hides its repeat, or the row stays after it: ' + JSON.stringify(edit));
    // It survives a reload, and the row is hidden from the first paint.
    await load();
    s = await state();
    if (s.on || s.shown || s.plain !== '') errs.push('after a reload the switch is back on or the row shows: ' + JSON.stringify(s));
    // And back on.
    await page.evaluate(() => showSettings());
    await page.check('#repeatOn');
    s = await state();
    if (!s.on || !s.shown || s.plain !== 'No' || s.stored !== 'on') errs.push('switched back on, the row or "No" did not come back: ' + JSON.stringify(s));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the prior-audit picker: which findings it opens on ----
// Opened from an entry, the list is filtered to the entry's park — unless the
// report has findings under a park the app doesn't have (Ellis Island's ELIS,
// which the app files under STLI) or under none: then it opens on All, so such
// a finding is listed and a search finds it. Synthetic WASO workbooks go
// through the real import.
async function priorPicker(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded && Object.keys(forestData).length > 0 && typeof ExcelJS !== 'undefined', null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const report = async parks => {
        const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Audit Report');
        ws.addRow(['Park', 'Finding Number', 'Audit Date', 'Priority', 'NPS EnviroCheck Sheet', 'Location', 'Finding Description']);
        parks.forEach((p, i) => ws.addRow([p, i + 1, new Date(Date.UTC(2021, 10, 16)), '2b', 'Fuel Storage Management', 'Shop ' + (i + 1),
          'Test finding ' + (i + 1) + (p === 'ELIS' ? ' breakaway' : '')]));
        await handlePriorFile({ target: { files: [new File([await wb.xlsx.writeBuffer()], 'report.xlsx')] } });
      };
      const listed = () => [...document.querySelectorAll('#priorList .tg-item .tg-item-code')]
        .map(e => +e.textContent.replace(/^\d{4}-Finding 0*/, '')).sort((a, c) => a - c).join(',');
      const open = search => {
        showPriorPicker();
        if (search) { document.getElementById('priorSearch').value = search; renderPriorList(); }
        const o = { chip: priorChip || 'All', listed: listed() };
        closePriorAudit();
        return o;
      };
      selectedForest = 'Statue of Liberty National Monument';      // the app files every location there, Ellis Island's too, as STLI
      const out = {};
      await report(['STLI', 'STLI/ELIS', 'ELIS']);
      out.withElis = open(); out.withElisSearch = open('breakaway');
      await report(['STLI', 'ACAD', 'STLI']);                       // every park one the app has: filtered as before
      out.allKnown = open();
      await report(['STLI', '', 'STLI']);                           // a finding under no park
      out.blankPark = open();
      return out;
    });
    if (r.withElis.chip !== 'All' || r.withElis.listed !== '1,2,3') errs.push('a report with ELIS findings did not open on All with every finding: ' + JSON.stringify(r.withElis));
    if (r.withElisSearch.listed !== '3') errs.push('from an STLI entry, a search did not find the ELIS finding: ' + JSON.stringify(r.withElisSearch));
    if (r.allKnown.chip !== 'STLI' || r.allKnown.listed !== '1,3') errs.push("a report whose parks the app all has no longer opens on the entry's park: " + JSON.stringify(r.allKnown));
    if (r.blankPark.chip !== 'All' || r.blankPark.listed !== '1,2,3') errs.push('a report with a finding under no park did not open on All: ' + JSON.stringify(r.blankPark));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the repeat hint: likely repeats by citation and by place ----
// A synthetic report through the real import. The citation clue: word for word,
// the same CFR section, or a non-CFR citation word for word. The place clue: the
// same place on the same island (ELIS / STLI in the report, "Ellis Island - …" /
// "Liberty Island - …" in the app), never the other island's. Citation matches
// come first; the picker opens on Suggested in that order; marking one clears
// the hint; the switch and Note hide it; typing a location and picking a
// question update it; and a fault in it never breaks Save & New.
async function repeatHint(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [], pageErrors = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    page.on('pageerror', e => pageErrors.push(e.message));
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded && Object.keys(forestData).length > 0 && typeof ExcelJS !== 'undefined', null, { timeout: 30000 });
    await page.evaluate(async () => {
      const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Audit Report');
      ws.addRow(['Park', 'Finding Number', 'Audit Date', 'Priority', 'NPS EnviroCheck Sheet', 'Location', 'Citation (for P1, P2a, P2b, and P3)', 'Finding Description']);
      [['STLI', 'ELIS Tank Farm', 'API 653'],
       ['STLI/ELIS', 'STLI/ELIS Park Wide', '40 CFR 112.3'],
       ['STLI/ELIS', 'Multiple Locations: STLI Electrical Room; ELIS Fuel Tank Farm', '40 CFR 370.40-45'],
       ['STLI', 'STLI Grounds Shop', '29 CFR 1910.1200(f)(6)'],
       ['ELIS', 'ELIS Maintenance Shop', 'NFPA 30A, 6.5.2'],
      ].forEach(([park, loc, cite], i) => ws.addRow([park, i + 1, new Date(Date.UTC(2021, 10, 16)), '2b', 'Fuel Storage Management', loc, cite, 'Test finding ' + (i + 1)]));
      await handlePriorFile({ target: { files: [new File([await wb.xlsx.writeBuffer()], 'report.xlsx')] } });
      selectedForest = 'Statue of Liberty National Monument';
      window.__case = (site, cite) => {
        document.getElementById('siteName').value = site ? site + ' — STLI' : '';
        document.getElementById('teamGuideCitation').value = cite || '';
        updateRepeatDisplay();
        return { nums: repeatCandidates().map(c => c.f.num + (c.why ? ':' + c.why : '') + (c.place ? ':place' : '')).join(','),
                 hint: document.getElementById('repeatDisplay').textContent };
      };
    });
    const c = (site, cite) => page.evaluate(([s, t]) => __case(s, t), [site, cite]);
    const want = (what, got, nums, hint) => {
      if (got.nums !== nums) errs.push(`${what}: candidates ${got.nums || '(none)'}, not ${nums || '(none)'}`);
      if (hint && !hint.test(got.hint)) errs.push(`${what}: the row says "${got.hint}"`);
    };
    want('same citation', await c('Ellis Island - Gift Shop', 'SPCC.01 — 40 CFR 112.3(a)'), '2:citation', /Possible repeat of STLI 2021-Finding 002 \(same citation\)/);
    want('same CFR section', await c('Ellis Island - Gift Shop', 'EPR.01 — 40 CFR 370.40'), '3:section', /\(same CFR section\)/);
    want('non-CFR citation word for word', await c('Ellis Island - Gift Shop', 'FSM.20 — NFPA 30A, 6.5.2'), '5:citation');
    want('same place', await c('Ellis Island - Tank Farm', ''), '1:place,3:place', /2 findings from the 2021 audit at this location/);
    want("the other island's place", await c('Ellis Island - Grounds Shop', ''), '', /^Not a repeat of the last audit$/);
    want('same island and place', await c('Liberty Island - Grounds Shop', ''), '4:place');
    want('citation first, then place', await c('Ellis Island - Tank Farm', 'HC.01 — 29 CFR 1910.1200(f)(6)'), '4:citation,1:place,3:place', /Possible repeat of STLI 2021-Finding 004 .* · 2 more/);
    // The picker opens on Suggested, in that order, each saying why; All lists everything.
    const p = await page.evaluate(() => {
      showPriorPicker();
      const nums = () => [...document.querySelectorAll('#priorList .tg-item .tg-item-code')].map(e => +e.textContent.replace(/^\d{4}-Finding 0*/, '')).join(',');
      const out = { chip: priorChip, listed: nums(), whys: document.querySelectorAll('#priorList .tg-item-why').length,
        chips: [...document.querySelectorAll('#priorChips .tg-chip')].map(e => e.textContent).join('|') };
      setPriorChip(''); out.all = nums();
      setPriorChip(PRIOR_SUGGESTED);
      pickPriorFinding(priorFindings().findIndex(f => f.num === 4));
      out.marked = document.getElementById('repeatDisplay').textContent; out.after = repeatCandidates().length;
      return out;
    });
    if (p.chip !== '*suggested' || p.listed !== '4,1,3' || p.whys !== 3 || !/^Suggested \(3\)\|All/.test(p.chips)) errs.push('the picker does not open on the suggestions in order with their reasons: ' + JSON.stringify(p));
    if (p.all.split(',').map(Number).sort((x, y) => x - y).join(',') !== '1,2,3,4,5') errs.push('All does not list every prior finding: ' + p.all);
    if (!/^Repeat of 2021-Finding 004/.test(p.marked) || p.after) errs.push('marking a suggestion did not mark it and clear the hint: ' + JSON.stringify(p));
    // Off, or a Note: no hint.
    const quiet = await page.evaluate(() => {
      clearRepeat(); const before = repeatCandidates().length;
      setRepeatFindings(false, true); const off = repeatCandidates().length; setRepeatFindings(true, true);
      setScoreButtons(NOTE); const note = repeatCandidates().length; setScoreButtons('');
      return { before, off, note };
    });
    if (!quiet.before || quiet.off || quiet.note) errs.push('the hint shows with repeat findings off or on a Note: ' + JSON.stringify(quiet));
    // Typing a location, and picking a question, update it.
    await page.evaluate(() => { document.getElementById('teamGuideCitation').value = ''; document.getElementById('siteName').value = ''; updateRepeatDisplay(); });
    await page.fill('#siteName', 'Liberty Island - Grounds Shop');
    const typed = await page.evaluate(() => document.getElementById('repeatDisplay').textContent);
    if (!/1 finding from the 2021 audit at this location/.test(typed)) errs.push('typing a location did not update the hint: ' + typed);
    const picked = await page.evaluate(() => {
      document.getElementById('siteName').value = 'Ellis Island - Gift Shop — STLI';
      const i = tgCitations.findIndex(t => /40 CFR 112\.3\b/.test(t.r || ''));
      if (i < 0) return 'no question cites 40 CFR 112.3';
      selectCitation(i);
      return document.getElementById('repeatDisplay').textContent;
    });
    if (!/Possible repeat of STLI 2021-Finding 002/.test(picked)) errs.push('picking a question did not update the hint: ' + picked);
    // A fault in the hint costs only the hint: Save & New still clears the form.
    const robust = await page.evaluate(() => {
      const bad = {}; Object.defineProperty(bad, 'park', { get() { throw new Error('a faulty finding'); } });
      const keep = priorAudit.findings; priorAudit.findings = [bad];
      let threw = '';
      try { clearEntryForm(false); autoSaveCurrent(); } catch (e) { threw = e.message; }
      priorAudit.findings = keep;
      return { threw };
    });
    if (robust.threw) errs.push('a fault in the hint broke clearing the form: ' + JSON.stringify(robust));
    // The review's cases (v4.17): citation prefixes and placeholders, CFR forms,
    // islands in comma lists, numbers, other parks, area words elsewhere, search.
    await page.evaluate(async () => {
      const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Audit Report');
      ws.addRow(['Park', 'Finding Number', 'Audit Date', 'Priority', 'NPS EnviroCheck Sheet', 'Location', 'Citation (for P1, P2a, P2b, and P3)', 'Citation (for BMP; BMP-P for positives)', 'Finding Description']);
      [['STLI', 'STLI Maintenance Shop, ELIS Grounds Shop', '29 CFR 1910.120', ''],
       ['ACAD', 'Maintenance Shop', '40 CFR 63 Subpart ZZZZ', ''],
       ['', 'Visitor Center', '40 C.F.R. § 279.22(c)', ''],
       ['STLI', 'ELIS Building 1', '', 'Best Management Practice (BMP)'],
       ['STLI', 'STLI Tank Storage Building', '40 CFR 63.11117(a)', ''],
       ['APIS', 'Sand Island', '', ''],
       ['STLI', 'Ellis Island - Carpentry Shop, Liberty Island - Boiler Room', '', ''],
       ['', 'ELIS Generator Building', '', ''],
      ].forEach(([park, loc, cite, bmp], i) => ws.addRow([park, i + 1, new Date(Date.UTC(2021, 10, 16)), '2b', 'Fuel Storage Management', loc, cite, bmp, 'Second finding ' + (i + 1)]));
      await handlePriorFile({ target: { files: [new File([await wb.xlsx.writeBuffer()], 'report2.xlsx')] } });
      window.__case2 = (site, cite) => {
        document.getElementById('siteName').value = site; document.getElementById('teamGuideCitation').value = cite || ''; updateRepeatDisplay();
        return { nums: repeatCandidates().map(c => c.f.num + (c.why ? ':' + c.why : '') + (c.place ? ':place' : '')).join(','), hint: document.getElementById('repeatDisplay').textContent };
      };
    });
    const c2 = (site, cite) => page.evaluate(([s, t]) => __case2(s, t), [site, cite]);
    want('a citation prefix is not the same citation', await c2('Liberty Island - Gift Shop — STLI', 'HC.01 — 29 CFR 1910.1200(e)(1)'), '');
    want('a placeholder BMP citation matches nothing', await c2('Liberty Island - Gift Shop — STLI', 'STW.12 — Best Management Practice (BMP)'), '');
    want('each place in a comma list keeps its island (Ellis)', await c2('Ellis Island - Grounds Shop — STLI', ''), '1:place');
    want('each place in a comma list keeps its island (Liberty)', await c2('Liberty Island - Grounds Shop — STLI', ''), '');
    want('the Liberty place of a comma list', await c2('Liberty Island - Maintenance Shop — STLI', ''), '1:place');
    want('a bare building number is not a place', await c2('Ellis Island - Powerhouse - Island 1 — STLI', ''), '');
    want('every section of a CFR list is read', await c2('Liberty Island - Gift Shop — STLI', 'AQ.10 — 40 CFR 63.11116(a), 63.11117(a)'), '5:section');
    want('C.F.R. and § read as CFR (blank park kept)', await c2('Liberty Island - Gift Shop — STLI', 'UO.05 — 40 CFR 279.22(c)'), '3:citation');
    want("another known park's finding is never offered", await c2('Liberty Island - Gift Shop — STLI', 'AQ.07 — 40 CFR 63 Subpart ZZZZ'), '');
    want('a subpart is not the whole part', await c2('Maintenance Shop — ACAD', 'AQ.07 — 40 CFR 63.11115'), '2:place');
    want('"island" is an ordinary word outside the Statue of Liberty', await c2('Little Sand Bay — APIS', ''), '');
    want('spelled-out islands in a comma list (Liberty)', await c2('Liberty Island - Boiler Room — STLI', ''), '7:place');
    want('spelled-out islands in a comma list (not Ellis)', await c2('Ellis Island - Boiler Room — STLI', ''), '');
    want('a blank-park finding that names its island', await c2('Ellis Island - Generator Building — STLI', ''), '8:place');
    want('a blank-park finding is never the other island', await c2('Liberty Island - Generator Building — STLI', ''), '');
    const found = await page.evaluate(() => {
      __case2('Ellis Island - Grounds Shop — STLI', '');
      showPriorPicker();
      const chip = priorChip;
      document.getElementById('priorSearch').value = 'tank storage'; renderPriorList();
      const listed = [...document.querySelectorAll('#priorList .tg-item .tg-item-code')].map(e => +e.textContent.replace(/^\d{4}-Finding 0*/, '')).join(',');
      closePriorAudit();
      return { chip, listed };
    });
    if (found.chip !== '*suggested' || found.listed !== '5') errs.push('on Suggested, a search does not find a finding that was not suggested: ' + JSON.stringify(found));
    if (pageErrors.length) errs.push('page errors: ' + pageErrors.join('; '));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- marking a repeat: Priority 2a, and the prior finding's sheet, code and question ----
// Picking a prior finding sets 2a for a repeated 1/2a/2b (a Priority 1 the
// auditor chose stays), keeps a repeated 3 or 4 at its level (unless the auditor
// chose a priority), leaves the priority alone for a repeated P; and takes the
// prior finding's sheet and description code (one chosen by hand stays; the
// report's "Storage/Management" is the form's Storage), and — with no question
// on the entry yet — the question its citation is on: picked when it is one,
// listed under the question box when several (and still listed after the tap
// that picked the finding), none when no question cites it.
async function repeatPick(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [], pageErrors = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    page.on('pageerror', e => pageErrors.push(e.message));
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgLoaded !== 'undefined' && tgLoaded && Object.keys(forestData).length > 0 && typeof ExcelJS !== 'undefined', null, { timeout: 30000 });
    await page.evaluate(async () => {
      const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Audit Report');
      ws.addRow(['Park', 'Finding Number', 'Audit Date', 'Priority', 'NPS EnviroCheck Sheet', 'Location', 'Citation (for P1, P2a, P2b, and P3)', 'Description Code', 'Finding Description']);
      [['2b', 'Used Oil Management', '40 CFR 279.22(c)', 'Label/Signs'],
       ['2a', 'SPCC Planning', '40 CFR 112.3', 'Documentation/Recordkeeping'],
       ['4', 'Fuel Storage Management', 'API 653', 'Storage/Management'],
       ['2b', 'Hazard Communication', '29 CFR 1910.1200(f)(6)', 'Label/Signs'],
       ['3', 'Hazardous Waste Management', '40 CFR 262.11', 'Documentation/Recordkeeping'],
       ['P', 'Used Oil Management', '40 CFR 279.22(c)', ''],
      ].forEach(([pri, sheet, cite, dc], i) => ws.addRow(['STLI', i + 1, new Date(Date.UTC(2021, 10, 16)), pri, sheet, 'STLI Shop', cite, dc, 'Prior finding ' + (i + 1)]));
      await handlePriorFile({ target: { files: [new File([await wb.xlsx.writeBuffer()], 'prior.xlsx')] } });
      selectedForest = 'Statue of Liberty National Monument';
      window.__form = () => ({ score: document.getElementById('entryScore').value, sheet: document.getElementById('protocolArea').value,
        code: document.getElementById('entryDescCode').value, question: document.getElementById('teamGuideCitation').value.split(' — ')[0],
        listed: document.getElementById('tgResults').style.display === 'block' ? [...document.querySelectorAll('#tgResults .tg-item-code')].map(e => e.textContent).join(',') : '' });
      window.__pick = async (num, before) => {
        clearEntryForm(false); if (before) before();
        pickPriorFinding(priorFindings().findIndex(f => f.num === num));
        await new Promise(r => setTimeout(r, 50));
        return __form();
      };
    });
    const pick = (num, before) => page.evaluate(([n, src]) => __pick(n, src ? new Function(src) : null), [num, before || '']);
    let r = await pick(1);
    if (r.score !== '2a' || r.sheet !== 'Used Oil Management' || r.code !== 'Label/Signs' || !/^UO\.\d+$/.test(r.question)) errs.push('a repeat of a 2b with one matching question: ' + JSON.stringify(r));
    r = await pick(2);
    if (r.score !== '2a' || r.question || !r.listed || r.listed.split(',').length < 2 || !r.listed.split(',').every(c => c.startsWith('SPCC.'))) errs.push('a repeat whose citation is on several questions does not list them: ' + JSON.stringify(r));
    r = await pick(3);
    if (r.score !== '4' || r.code !== 'Storage' || r.question || r.listed) errs.push('a repeat of a Priority 4 with "Storage/Management" and no matching question: ' + JSON.stringify(r));
    r = await pick(5);
    if (r.score !== '3') errs.push('a repeat of a Priority 3 did not stay 3: ' + JSON.stringify(r));
    r = await pick(3, "setScoreButtons('2b'); scoreAuto = false;");
    if (r.score !== '2b') errs.push('a priority the auditor chose was replaced by a repeated 4: ' + JSON.stringify(r));
    r = await pick(3, "setScoreButtons('2b'); scoreAuto = true;");
    if (r.score !== '4') errs.push('a suggested priority was not replaced by a repeated 4: ' + JSON.stringify(r));
    r = await pick(6);
    if (r.score === '2a' || r.score === 'P') errs.push('a repeat of a P set the priority (only its question may suggest one): ' + JSON.stringify(r));
    r = await pick(4);
    if (!/^HC\.\d+$/.test(r.question) || r.listed) errs.push('a citation followed by "and (7)" in its question was not matched word for word: ' + JSON.stringify(r));
    r = await pick(1, "setScoreButtons('1'); scoreAuto = false;");
    if (r.score !== '1') errs.push('a Priority 1 the auditor chose did not stay: ' + JSON.stringify(r));
    r = await pick(1, "setScoreButtons('3'); scoreAuto = false;");
    if (r.score !== '2a') errs.push('a Priority 3 was not raised to 2a: ' + JSON.stringify(r));
    r = await pick(1, "selectCitation(tgCitations.findIndex(t => t.c === 'HC.01')); document.getElementById('entryDescCode').value = 'Training'; descCodeManual();");
    if (r.question !== 'HC.01' || r.code !== 'Training') errs.push('a question or description code the auditor chose was replaced: ' + JSON.stringify(r));
    // The real path: tap the finding in the picker; its question list must survive that tap.
    await page.evaluate(() => { clearEntryForm(false); showPriorPicker(); setPriorChip(''); });
    await page.click('#priorList .tg-item:has-text("2021-Finding 002")');
    await page.waitForTimeout(100);
    r = await page.evaluate(() => __form());
    if (!r.listed) errs.push('after tapping the finding, its questions were not listed: ' + JSON.stringify(r));
    if (pageErrors.length) errs.push('page errors: ' + pageErrors.join('; '));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the saved list: date and type filters together ----
async function savedFilter(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof renderSavedPanel === 'function' && typeof NOTE !== 'undefined', null, { timeout: 30000 });
    const r = await page.evaluate(() => {
      const day = n => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(12, 0, 0, 0); return d.toISOString(); };
      savedEntries = [
        { id: 'e_1', location: 'A', score: '2b', timestamp: day(0), photos: {} },
        { id: 'e_2', location: 'B', score: NOTE, timestamp: day(0), photos: {} },
        { id: 'e_3', location: 'C', score: '3', timestamp: day(1), photos: {} },
        { id: 'e_4', location: 'D', score: NOTE, timestamp: day(5), photos: {} },
      ];
      const state = () => ({ chips: [...document.querySelectorAll('#savedPanelBody .saved-filter button')].map(x => x.textContent.trim()).join('|'),
        rows: document.querySelectorAll('#savedPanelBody .saved-item').length, empty: (document.querySelector('#savedPanelBody .saved-empty') || {}).textContent || '' });
      const out = {};
      savedDateFilter = 'all'; savedTypeFilter = 'all'; renderSavedPanel(); out.start = state();
      setSavedType('notes'); out.notes = state();
      setSavedFilter('today'); out.todayNotes = state();
      setSavedFilter('yesterday'); out.yesterdayNotes = state();
      setSavedType('notes'); out.yesterdayAll = state();          // tapping Notes again shows every type
      setSavedFilter('all'); setSavedType('findings'); out.findings = state();
      return out;
    });
    const want = (what, got, chips, rows, empty) => {
      if (got.chips !== chips || got.rows !== rows || (empty && !empty.test(got.empty))) errs.push(`${what}: ${JSON.stringify(got)}`);
    };
    want('start', r.start, 'All 4|Today 2|Yesterday 1|Earlier 1|Findings 2|Notes 2', 4);
    want('notes', r.notes, 'All 2|Today 1|Yesterday 0|Earlier 1|Findings 2|Notes 2', 2);
    want('today and notes', r.todayNotes, 'All 2|Today 1|Yesterday 0|Earlier 1|Findings 1|Notes 1', 1);
    want('yesterday and notes', r.yesterdayNotes, 'All 2|Today 1|Yesterday 0|Earlier 1|Findings 1|Notes 0', 0, /^No notes saved yesterday/);
    want('Notes tapped again', r.yesterdayAll, 'All 4|Today 2|Yesterday 1|Earlier 1|Findings 1|Notes 0', 1);
    want('findings', r.findings, 'All 2|Today 1|Yesterday 1|Earlier 0|Findings 2|Notes 2', 2);
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- the Notes & Findings Word file in the ZIP ----
// Findings and notes together, grouped by location A–Z; in each location the
// findings first, under a red FINDING ### tag numbered as in the workbook, then
// the notes under a grey NOTE tag. A findings-only export gets the file too.
// The Word Report carries the same tags, in its own finding-number order.
async function notesFindingsWord(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.dismiss().catch(() => {}));
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof runExport === 'function' && typeof NOTE !== 'undefined' && typeof docx !== 'undefined' && typeof JSZip !== 'undefined', null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const at = h => new Date(2026, 11, 2, h).toISOString();
      const PH = 'Liberty Island - Power House — STLI', MU = 'Liberty Island - Museum — STLI';
      const finding = (id, location, score, details, h) => ({ id, park: 'STLI', location, score, details, timestamp: at(h), photos: {},
        protocolArea: 'Hazard Communication (HAZCOM)', teamGuideCitation: 'HC.09 — 29 CFR 1910.1200(f)(6)', descCode: 'Label/Signs' });
      const note = (id, location, details, h) => ({ id, park: 'STLI', location, score: NOTE, details, timestamp: at(h), photos: {} });
      const run = async list => {
        savedEntries = list; exportDateMode = 'all';
        const got = {}; window.shareOrDownload = async (blob, name) => { got[name] = blob; return true; };
        await runExport();
        const zipName = Object.keys(got).find(n => n.endsWith('.zip'));
        if (!zipName) return { names: [], toast: document.getElementById('toast').textContent };
        const zip = await JSZip.loadAsync(got[zipName]);
        const names = Object.keys(zip.files);
        const dn = names.find(n => /^NPS_Notes_and_Findings_\d+\.docx$/.test(n));
        const xml = dn ? await (await JSZip.loadAsync(await zip.file(dn).async('uint8array'))).file('word/document.xml').async('string') : '';
        const paras = xml.split('</w:p>').map(p => p.replace(/<[^>]+>/g, '').replace(/ /g, ' ').trim()).filter(Boolean);
        const csv = await zip.file(names.find(n => n.endsWith('.csv'))).async('string');
        return { names, paras, csv, red: (xml.match(/w:fill="A4161A"/g) || []).length, grey: (xml.match(/w:fill="D5DAE0"/g) || []).length };
      };
      const details = ['Antifreeze drum not labeled', 'Day tank for boilers', 'Battery backup needs Tier 2', 'Offload manifold', 'Elevator'];
      const mixed = await run([
        finding('f1', PH, '2b', details[0], 10),
        note('n1', PH, details[1], 9),                                  // earlier than the finding, still after it
        finding('f2', MU, '2a', details[2], 11),
        note('n2', 'Liberty Island - Dock', details[3], 13),           // a typed location with no park suffix
        note('n3', MU, details[4], 12),
      ]);
      mixed.seq = (mixed.paras || []).filter(p => /^(Liberty Island - |FINDING|NOTE\b)/.test(p) || details.includes(p)).map(p => p.replace(/\s{2,}.*/, ''));
      // The Word Report from the same five entries.
      const got = {}; window.shareOrDownload = async (blob, name) => { got[name] = blob; return true; };
      await generateWordReport();
      const logName = Object.keys(got).find(n => /^NPS_Photo_Log_.*\.docx$/.test(n));
      const logXml = logName ? await (await JSZip.loadAsync(await got[logName].arrayBuffer())).file('word/document.xml').async('string') : '';
      const logParas = logXml.split('</w:p>').map(p => p.replace(/<[^>]+>/g, '').replace(/\u00a0/g, ' ').trim()).filter(Boolean);
      const report = { name: logName || '', red: (logXml.match(/w:fill="A4161A"/g) || []).length, grey: (logXml.match(/w:fill="D5DAE0"/g) || []).length,
        seq: logParas.filter(p => /^(Liberty Island - |FINDING|NOTE\b)/.test(p)).map(p => p.replace(/\s{2,}.*/, '')),
        bars: (logXml.match(/<w:left w:val="single" w:color="(A4161A|9AA3AD)"/g) || []).length };
      const only = await run([finding('f3', PH, '2b', details[0], 10)]);
      return { mixed, report, only: { names: only.names, tags: (only.paras || []).filter(p => /^(FINDING|NOTE)\b/.test(p)).map(p => p.replace(/\s{2,}.*/, '')), toast: only.toast } };
    });
    const m = r.mixed;
    const want = ['Liberty Island - Dock', 'NOTE', 'Offload manifold',
      'Liberty Island - Museum', 'FINDING 001', 'Battery backup needs Tier 2', 'NOTE', 'Elevator',
      'Liberty Island - Power House', 'FINDING 002', 'Antifreeze drum not labeled', 'NOTE', 'Day tank for boilers'];
    if (!m.names.some(n => /^NPS_Notes_and_Findings_\d+\.docx$/.test(n))) errs.push('no Notes & Findings Word file in the ZIP: ' + JSON.stringify(m.names));
    else {
      if (JSON.stringify(m.seq) !== JSON.stringify(want)) errs.push('Word file order or tags: ' + JSON.stringify(m.seq));
      if (!m.paras.some(p => /2 findings\s+•\s+3 notes/.test(p))) errs.push('the counts line does not say 2 findings and 3 notes');
      if (m.red !== 2 || m.grey !== 3) errs.push(`tag colours: ${m.red} red FINDING tags, ${m.grey} grey NOTE tags (want 2 and 3)`);
      if (!m.paras.some(p => /^FINDING 001\s+Priority 2a\s+•\s+Hazard Communication/.test(p))) errs.push('a finding tag does not carry its priority and sheet');
      if (!m.paras.some(p => /^NOTE\s+Observation only — not a finding/.test(p))) errs.push('a note tag does not say it is not a finding');
      const rowOf = d => (m.csv.split('\n').find(l => l.includes(d)) || '');
      if (!rowOf('Battery backup').includes('"001"') && !rowOf('Battery backup').includes(',001,')) errs.push('the Word file\'s FINDING 001 is not finding 001 in the CSV: ' + rowOf('Battery backup'));
    }
    const rp = r.report, rpWant = ['FINDING 001', 'Liberty Island - Museum', 'FINDING 002', 'Liberty Island - Power House',
      'NOTE', 'Liberty Island - Dock', 'NOTE', 'Liberty Island - Museum', 'NOTE', 'Liberty Island - Power House'];
    if (!rp.name) errs.push('no Word Report was built');
    else {
      if (JSON.stringify(rp.seq) !== JSON.stringify(rpWant)) errs.push('Word Report order or tags: ' + JSON.stringify(rp.seq));
      if (rp.red !== 2 || rp.grey !== 3) errs.push(`Word Report tag colours: ${rp.red} red FINDING tags, ${rp.grey} grey NOTE tags (want 2 and 3)`);
      if (rp.bars < 10) errs.push(`Word Report: only ${rp.bars} entry paragraphs carry the side bar (want the tag and location line of all 5 entries at least)`);
    }
    if (!r.only.names.some(n => /^NPS_Notes_and_Findings_\d+\.docx$/.test(n)) || JSON.stringify(r.only.tags) !== '["FINDING 001"]')
      errs.push('a findings-only export: ' + JSON.stringify(r.only));
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- export file names carry the audit day, not the export day ----
// Yesterday's entries exported today are named for yesterday, and the ZIP also
// says when it was exported, so it never takes the name of the first export.
// Several days give a range; an export holding only LOC sites goes by the visit.
async function exportFileDates(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.dismiss().catch(() => {}));
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof runExport === 'function' && typeof NOTE !== 'undefined' && typeof docx !== 'undefined' && typeof JSZip !== 'undefined', null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const day = (back, h) => { const d = new Date(); d.setDate(d.getDate() - back); d.setHours(h || 12, 0, 0, 0); return d; };
      const mdy = d => String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + String(d.getFullYear()).slice(2);
      const T = mdy(day(0)), Y = mdy(day(1)), D2 = mdy(day(2)), D3 = mdy(day(3));
      const entry = (id, back, h) => ({ id, park: 'STLI', location: 'Liberty Island - Museum — STLI', score: '2b', details: 'Entry ' + id,
        timestamp: day(back, h).toISOString(), photos: {}, protocolArea: 'Hazard Communication (HAZCOM)', teamGuideCitation: 'HC.09', descCode: 'Label/Signs' });
      const run = async (list, sites) => {
        savedEntries = list; locSites = sites || []; exportDateMode = 'all';
        const got = {}; window.shareOrDownload = async (blob, name) => { got[name] = blob; return true; };
        await runExport();
        const zipName = Object.keys(got).find(n => n.endsWith('.zip')) || '';
        const inZip = zipName ? Object.keys((await JSZip.loadAsync(got[zipName])).files).filter(n => !n.startsWith('photos/')) : [];
        let report = '';
        if (list.length) {
          const g2 = {}; window.shareOrDownload = async (blob, name) => { g2[name] = blob; return true; };
          await generateWordReport();
          report = Object.keys(g2)[0] || '';
        }
        return { zipName, inZip, report };
      };
      return {
        T, Y, D2, D3,
        yesterday: await run([entry('a', 1, 9), entry('b', 1, 16)]),
        today:     await run([entry('c', 0, 9)]),
        span:      await run([entry('d', 2, 10), entry('e', 0, 8)]),
        pastSpan:  await run([entry('f', 1, 10), entry('g', 2, 8)]),
        sitesOnly: await run([], [{ id: 'st_x', park: 'STLI', name: 'Dock fuel station', siteId: '', createdAt: day(3, 10).toISOString(),
          latitude: null, longitude: null, gpsAccuracy: null, gpsAt: null, contacts: '', notes: '', photos: {} }]),
        yearEnd:   auditDateStamp(auditDays([{ timestamp: new Date(2027, 0, 2, 12).toISOString() }, { timestamp: new Date(2026, 11, 31, 12).toISOString() }])),
        entriesWin: auditDateStamp(auditDays([{ timestamp: new Date(2026, 11, 2, 12).toISOString() }], [new Date(2026, 10, 30, 12).toISOString()])),
        otherOnly: auditDateStamp(auditDays([{ timestamp: '' }], [new Date(2026, 10, 30, 12).toISOString()])),
        none:      auditDateStamp(auditDays([{ timestamp: '' }], [])),
      };
    });
    const { T, Y, D2, D3 } = r;
    const zipIs = (what, got, re) => { if (!re.test(got.zipName)) errs.push(`${what}: ZIP named ${JSON.stringify(got.zipName)}, want ${re}`); };
    const insideAre = (what, got, stamp) => {
      for (const want of ['NPS_Report_' + stamp + '.xlsx', 'NPS_Data_' + stamp + '.csv', 'NPS_Notes_and_Findings_' + stamp + '.docx'])
        if (!got.inZip.includes(want)) errs.push(`${what}: no ${want} in the ZIP: ${JSON.stringify(got.inZip)}`);
    };
    const reportIs = (what, got, stamp) => { if (got.report !== 'NPS_Photo_Log_STLI_' + stamp + '.docx') errs.push(`${what}: Word Report named ${JSON.stringify(got.report)}, want NPS_Photo_Log_STLI_${stamp}.docx`); };

    zipIs('yesterday\'s entries', r.yesterday, new RegExp(`^NPS_Export_(?:[A-Z]{4}_)?${Y}_exported${T}_\\d{4}\\.zip$`));
    insideAre('yesterday\'s entries', r.yesterday, Y);
    reportIs('yesterday\'s entries', r.yesterday, Y);
    zipIs('today\'s entries', r.today, new RegExp(`^NPS_Export_(?:[A-Z]{4}_)?${T}_\\d{4}\\.zip$`));
    insideAre('today\'s entries', r.today, T);
    reportIs('today\'s entries', r.today, T);
    zipIs('two days ago to today', r.span, new RegExp(`^NPS_Export_(?:[A-Z]{4}_)?${D2}-${T}_\\d{4}\\.zip$`));
    insideAre('two days ago to today', r.span, D2 + '-' + T);
    reportIs('two days ago to today', r.span, D2 + '-' + T);
    zipIs('two days ago to yesterday', r.pastSpan, new RegExp(`^NPS_Export_(?:[A-Z]{4}_)?${D2}-${Y}_exported${T}_\\d{4}\\.zip$`));
    reportIs('two days ago to yesterday', r.pastSpan, D2 + '-' + Y);
    zipIs('LOC sites only', r.sitesOnly, new RegExp(`^NPS_Export_(?:[A-Z]{4}_)?${D3}_exported${T}_\\d{4}\\.zip$`));
    if (!r.sitesOnly.inZip.includes('NPS_LOC_Sites_' + D3 + '.docx')) errs.push('LOC sites only: no NPS_LOC_Sites_' + D3 + '.docx in the ZIP: ' + JSON.stringify(r.sitesOnly.inZip));
    if (r.yearEnd !== '123126-010227') errs.push('a span over New Year: ' + r.yearEnd + ' (want 123126-010227)');
    if (r.entriesWin !== '120226') errs.push('entries and an earlier LOC site: ' + r.entriesWin + ' (want the entries\' day, 120226)');
    if (r.otherOnly !== '113026') errs.push('undated entries and a LOC site: ' + r.otherOnly + ' (want the site\'s day, 113026)');
    if (r.none !== T) errs.push('nothing dated: ' + r.none + ' (want today, ' + T + ')');
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- locations: area names and places with no map position ----
// The Statue of Liberty data names every place by its island and carries places
// no NPS service gives a position. A search for "ellis" finds every Ellis Island
// place. With a GPS fix the measured places come first, nearest first, and the
// ones with no position follow (in the Nearby list too) with no distance shown;
// GPS never suggests one of them; far from the park, the list shows everything.
async function locations(engine, srv, S) {
  srv.st.site = site(S.current);
  const b = await pw[engine].launch();
  const errs = [];
  try {
    const ctx = await b.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    await page.goto(srv.base + '/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof forestData !== 'undefined' && Object.keys(forestData).length > 0, null, { timeout: 30000 });
    const r = await page.evaluate(() => {
      const PARK = 'Statue of Liberty National Monument';
      const locs = forestData[PARK] || [];
      const inBox = (l, s, w, n, e) => hasPosition(l) && l.lat >= s && l.lat <= n && l.lng >= w && l.lng <= e;
      const noPosition = locs.filter(l => !hasPosition(l)).map(l => l.n);
      const out = {
        total: locs.length, noPosition,
        ellisInData: locs.filter(l => /ellis/i.test(l.n)).length,
        ellisUnnamed: locs.filter(l => inBox(l, 40.6955, -74.0440, 40.7020, -74.0360) && !/ellis island/i.test(l.n)).map(l => l.n),
        libertyUnnamed: locs.filter(l => inBox(l, 40.6875, -74.0480, 40.6915, -74.0420) && !/liberty island/i.test(l.n)).map(l => l.n),
        halfPositions: Object.values(forestData).flat().filter(l => ('lat' in l) !== ('lng' in l)).length,
      };
      // The picker as the List button opens it, with the search typed in.
      selectedForest = PARK;
      const listed = search => {
        showLocationPicker();
        document.getElementById('locationPickerSearch').value = search || '';
        filterLocationPicker();
        const rows = [...document.querySelectorAll('#locationPickerList .loc-item')].map(e => e.textContent);
        closeLocationPicker();
        return rows;
      };
      const measured = t => /^(< 0\.1|\d+\.\d) mi/.test(t);   // the distance comes first in a row
      currentGPS = null;
      out.ellisNoGps = listed('ellis').length;
      currentGPS = { latitude: 40.69911, longitude: -74.03955, accuracy: 5 };   // at the Main Building on Ellis Island
      locationRadius = 'nearby';
      const rows = listed('');
      out.nearbyCount = rows.length; out.first = rows[0]; out.nan = rows.filter(t => /NaN/.test(t)).length;
      const cut = rows.findIndex(t => !measured(t));
      out.unmeasuredInNearby = cut < 0 ? 0 : rows.length - cut;
      out.measuredAfterUnmeasured = cut < 0 ? 0 : rows.slice(cut).filter(measured).length;
      out.grounds = listed('grounds shop');
      // The All list with the same fix: sorted, not just split, the same way.
      locationRadius = 'all';
      const all = listed('');
      const cutAll = all.findIndex(t => !measured(t));
      out.allUnmeasuredAtEnd = cutAll >= 0 && all.length - cutAll === noPosition.length && !all.slice(cutAll).some(measured);
      locationRadius = 'nearby';
      document.getElementById('siteName').value = '';
      autoSuggestLocation();
      out.suggested = document.getElementById('siteName').value;
      currentGPS = { latitude: 44.35, longitude: -68.21, accuracy: 5 };          // in Maine, far from the park
      out.farCount = listed('').length;
      return out;
    });
    if (r.ellisUnnamed.length || r.libertyUnnamed.length) errs.push('places on the islands whose names do not say which: ' + JSON.stringify([r.ellisUnnamed, r.libertyUnnamed]));
    if (r.ellisInData < 60 || r.ellisNoGps !== r.ellisInData) errs.push(`a search for "ellis" lists ${r.ellisNoGps} of the ${r.ellisInData} Ellis Island places`);
    if (!r.noPosition.includes('Ellis Island - Grounds Shop') || !r.noPosition.includes('Liberty Island - Grounds Shop')) errs.push('the places with no position are missing: ' + JSON.stringify(r.noPosition));
    if (r.halfPositions) errs.push(r.halfPositions + ' locations carry a latitude without a longitude, or the reverse');
    if (r.nan) errs.push(r.nan + ' rows show NaN for a distance');
    if (!/^(< 0\.1|\d+\.\d) mi/.test(r.first || '') || !/Ellis Island/.test(r.first)) errs.push('with a fix on Ellis Island the nearest row is not an Ellis Island place with a distance: ' + r.first);
    if (r.unmeasuredInNearby !== r.noPosition.length || r.measuredAfterUnmeasured) errs.push(`the Nearby list holds ${r.unmeasuredInNearby} of the ${r.noPosition.length} places with no position, not all after the measured ones (${r.measuredAfterUnmeasured} out of order)`);
    if (r.grounds.length !== 2) errs.push('with a GPS fix, a search for "grounds shop" does not list both islands\' shops: ' + JSON.stringify(r.grounds));
    if (!r.allUnmeasuredAtEnd) errs.push('in the All list with a GPS fix, the places with no position are not all after the measured ones');
    if (!/^Ellis Island - /.test(r.suggested) || r.noPosition.some(n => r.suggested.startsWith(n + ' '))) errs.push('GPS suggested a place with no position, or not an Ellis Island one: ' + r.suggested);
    if (r.farCount !== r.total) errs.push(`far from the park the list shows ${r.farCount} of ${r.total} places`);
    await ctx.close();
  } finally { await b.close(); }
  if (errs.length) throw new Error(errs.join('; '));
}

// ---- run ----
async function pool(items, n, fn) {
  const q = items.slice(); const workers = [];
  for (let i = 0; i < n; i++) workers.push((async () => { while (q.length) await fn(q.shift()); })());
  await Promise.all(workers);
}
(async () => {
  let S;
  try { S = buildSnapshots(); } catch (e) { console.log('FAIL  snapshots — ' + e.message); cleanup(); process.exit(1); }
  console.log(`current v${S.current.version}; baselines: ${S.baselines.map(b => b.name).join(', ') || 'none (a shallow clone?)'}`);
  let failed = 0, skipped = 0;
  const report = (status, engine, name, note) => {
    if (status === 'FAIL') failed++;
    if (status === 'SKIP') skipped++;
    console.log(`${status}  ${engine}  ${name}${note ? ' — ' + note : ''}`);
  };
  try { await staticChecks(S); report('PASS', '-', 'static-checks'); } catch (e) { report('FAIL', '-', 'static-checks', e.message); }
  if (!S.baselines.length) report(STRICT ? 'FAIL' : 'SKIP', '-', 'update-from-earlier-releases', 'no earlier release in git history (a shallow clone needs fetch-depth: 0)');
  const PAGE_CHECKS = { messages, 'live-backup': liveBackup, 'repeat-switch': repeatSwitch, 'prior-picker': priorPicker, 'repeat-hint': repeatHint, 'repeat-pick': repeatPick, 'saved-filter': savedFilter, 'notes-findings-word': notesFindingsWord, 'export-file-dates': exportFileDates, locations };   // run without a service worker
  const all = Object.entries(Object.assign({}, SCENARIOS, baselineScenarios(S))).concat(Object.keys(PAGE_CHECKS).map(n => [n, null])).filter(([n]) => !ONLY || ONLY.test(n));
  await Promise.all(ENGINES.map(engine => pool(all, POOL, async ([name, fn]) => {
    if (!pw[engine]) { report('FAIL', engine, name, 'no such engine'); return; }
    let srv = null, s = null;
    try {
      srv = await startServer();
      if (fn) { s = await session(engine, srv); await fn(s, srv, S); }
      else await PAGE_CHECKS[name](engine, srv, S);
      report('PASS', engine, name);
    } catch (e) {
      report('FAIL', engine, name, e.message.split('\n')[0] + (s ? ' — state: ' + await stateOf(s) : ''));
    } finally {
      if (s) { await s.close().catch(() => {}); fs.rmSync(s.dir, { recursive: true, force: true }); }
      if (srv) await srv.setOffline(true).catch(() => {});
    }
  })));
  cleanup();
  console.log(failed ? `${failed} failed` : skipped ? `all that ran passed (${skipped} skipped)` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); cleanup(); process.exit(1); });
