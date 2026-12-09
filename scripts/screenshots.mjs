/* global document, window, NodeFilter */
// Regenerates the README screenshots from Labelore's own .planning/ (run: `npm run screenshots`).
//
//   node scripts/screenshots.mjs [--only <name>]... [--prove-gate]
//
// It starts an isolated server on this checkout (a scratch LABELORE_CONFIG_DIR that registers only this
// repo, NODE_ENV=production, an OS-chosen loopback port), photographs every view at 1440x900 in the light
// and the dark theme into docs/screenshots/{view}-{light|dark}.png, and stops the server. The live
// instance and ./dist are never touched: a stale web build goes to a scratch directory and the isolated
// server is pointed at it with LABELORE_DIST_DIR.
//
// The repo is public, so nothing private may reach a picture. The private words and hosts are read at run
// time from the gitignored .leak-names.local.json (the run refuses to start without them). Every text node,
// form value and split-across-nodes element is masked with the repo's own leak rule, home paths become "~",
// and a text gate scans the page before and after the shot: a PNG is written only when both scans are clean.
// Findings are reported by kind and list index, never by the term itself.
//
//   --only <name>   shoot just that view (repeatable); an unknown name is a FAIL
//   --prove-gate    plant a private word, a host and a home path in a page and require the gate to catch
//                   them; writes no PNG
//
// Output lines: BUILD reuse ./dist | BUILD scratch, SERVER port=<n> slug=<slug>, SHOT <name>-<theme> ok,
// LEAK <name>-<theme>: <kind> #<index>, FAIL <reason>, GATE OK (<n> findings caught), SERVER stopped.
// Chrome: LABELORE_CHROME, else LABELORE_E2E_CHROME, else /usr/bin/google-chrome, else Playwright's own.
// The exit code is 1 when any FAIL or LEAK line was printed.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { readNamesFile, scanText, wordRegex } from './lib/leak-scan.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const OUT_DIR = join(REPO, 'docs', 'screenshots');
const VIEWPORT = { width: 1440, height: 900 };
const THEME_STORAGE_KEY = 'labelore-theme';
const THEMES = ['light', 'dark'];
const LIVE_PORT = 4173;

/** Waits until window.scrollY holds still (two equal reads 250 ms apart), up to 3 s. */
async function settleScroll(page) {
  let last = await page.evaluate(() => window.scrollY);
  for (let waited = 0; waited < 3000; waited += 250) {
    await page.waitForTimeout(250);
    const now = await page.evaluate(() => window.scrollY);
    if (now === last) return;
    last = now;
  }
}

/** Scrolls the pace chart to just under the sticky header, so the figure and its chart fill the frame. */
async function preparePace(page) {
  const rail = page.locator('.pace-rail').first();
  if ((await rail.count()) === 0) return 'the pace rail (.pace-rail) is missing';
  await rail.evaluate((element) => {
    const top = element.getBoundingClientRect().top + window.scrollY - 88;
    window.scrollTo({ top, behavior: 'instant' });
  });
  await page.waitForTimeout(1000);
  return null;
}

/** Opens the sidebar drawer and walks it to a phase's plans. */
async function prepareSidebar(page) {
  const trigger = page.locator('.sidebar-trigger').first();
  if ((await trigger.count()) === 0) return 'the sidebar trigger (.sidebar-trigger) is missing';
  await trigger.click();
  const drawer = page.locator('.sidebar-drawer');
  await drawer.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  if (!(await drawer.isVisible())) return 'the sidebar drawer did not open';
  const milestone = drawer.locator('.places-row', { hasText: 'Wayfinding' }).first();
  if ((await milestone.count()) === 0) return 'the "Wayfinding" milestone row is missing from the drawer';
  await milestone.click();
  const phase = page.locator('.places-row', { hasText: 'Several Projects and a Switcher' }).first();
  await phase.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  if ((await phase.count()) === 0) return 'the "Several Projects and a Switcher" phase row is missing';
  await phase.click();
  await page.waitForTimeout(400);
  return null;
}

/**
 * The views. `address` follows /<slug>; every address except `/` and `/research` must be an artifact key in
 * the project's presentation payload. `prepare(page)` runs before masking and returns a FAIL reason or null.
 */
const SHOTS = [
  { name: 'dashboard', address: '/', prepare: async () => null },
  { name: 'dashboard-pace', address: '/', prepare: preparePace },
  { name: 'roadmap', address: '/v2.1/roadmap', prepare: async (page) => (await settleScroll(page), null) },
  { name: 'research', address: '/research', prepare: async () => null },
  { name: 'traceability', address: '/v2.1/requirements', prepare: async (page) => (await settleScroll(page), null) },
  { name: 'sidebar', address: '/', prepare: prepareSidebar },
  { name: 'review', address: '/v2.1/phase-13/review', prepare: async () => null },
];

const failures = [];
/** Prints one FAIL or LEAK line and remembers that the run failed. */
function report(line) {
  failures.push(line);
  console.log(line);
}

/** The text a viewer could read on the page, as one string, for the leak gate. */
async function collectText(page) {
  return page.evaluate(() => {
    const parts = [document.body.innerText];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.nodeValue ?? '');
    for (const field of document.querySelectorAll('input, textarea')) parts.push(field.value ?? '');
    return parts.join('\n');
  });
}

/** Gate findings for the page as it stands: private words and hosts, plus any home path. */
async function gate(page, names) {
  const text = await collectText(page);
  const findings = scanText(text, names).map((f) => ({ kind: f.kind, index: f.index }));
  if (/\/(?:home|Users)\//.test(text)) findings.push({ kind: 'home-path', index: -1 });
  return findings;
}

/** Replaces private words, hosts and home paths in the page's text, form values and split elements. */
async function maskPage(page, sources) {
  await page.evaluate(({ words, hosts }) => {
    const wordRes = words.map((source) => new RegExp(source, 'gi'));
    const hostRes = hosts.map((source) => new RegExp(source, 'gi'));
    const homeRe = /\/(?:home|Users)\/[^\s/"'`)\]}>]+/g;
    const mask = (text) => {
      let out = text;
      for (const re of wordRes) out = out.replace(re, 'example-project');
      for (const re of hostRes) out = out.replace(re, 'example-host');
      return out.replace(homeRe, '~');
    };
    const dirty = (text) => mask(text) !== text;
    const skipped = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
    for (const node of nodes) {
      const parent = node.parentElement;
      if (parent && skipped.has(parent.tagName)) continue;
      const value = node.nodeValue ?? '';
      const masked = mask(value);
      if (masked !== value) node.nodeValue = masked;
    }
    for (const field of document.querySelectorAll('input, textarea')) {
      const masked = mask(field.value ?? '');
      if (masked !== field.value) field.value = masked;
    }
    // Names split across nodes (for example around inline markup): rewrite the deepest element that still matches.
    for (const element of document.body.querySelectorAll('*')) {
      if (skipped.has(element.tagName) || element.closest('script, style, noscript, template')) continue;
      if (!dirty(element.textContent ?? '')) continue;
      const deeper = [...element.children].some((child) => dirty(child.textContent ?? ''));
      if (!deeper) element.textContent = mask(element.textContent ?? '');
    }
  }, sources);
}

/** The free port the OS hands out for 127.0.0.1, never the live instance's. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => (port === LIVE_PORT ? reject(new Error('the OS chose the live port')) : resolve(port)));
    });
  });
}

/** The newest mtime under `dir`, recursively (0 when it does not exist). */
function newestMtime(path) {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, entry)));
  return newest;
}

/** Serves ./dist when it is newer than every web input, else builds into a scratch dir. Returns the plan. */
function prepareBuild(scratch) {
  const index = join(REPO, 'dist', 'index.html');
  const inputs = [
    join(REPO, 'src'),
    join(REPO, 'public'),
    join(REPO, 'index.html'),
    join(REPO, 'vite.config.ts'),
    join(REPO, 'package-lock.json'),
  ];
  const newestInput = Math.max(...inputs.map(newestMtime));
  if (existsSync(index) && statSync(index).mtimeMs >= newestInput) {
    console.log('BUILD reuse ./dist');
    return { distDir: null };
  }
  const outDir = join(scratch, 'dist');
  console.log('BUILD scratch');
  const result = spawnSync(
    process.execPath,
    [join(REPO, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', outDir, '--emptyOutDir'],
    { cwd: REPO, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`vite build failed (exit ${result.status})\n${result.stdout}\n${result.stderr}`);
  return { distDir: outDir };
}

/** Starts the isolated server and waits for its one project. Returns { base, slug, stop }. */
async function startServer(distDir) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const configDir = mkdtempSync(join(tmpdir(), 'labelore-screenshots-config-'));
  const env = { ...process.env, NODE_ENV: 'production', LABELORE_CONFIG_DIR: configDir };
  if (distDir) env.LABELORE_DIST_DIR = distDir;
  const child = spawn(process.execPath, ['src/server/index.ts', REPO, '--port', String(port)], {
    cwd: REPO,
    stdio: 'ignore',
    env,
  });
  const alive = () => child.exitCode === null && child.signalCode === null;
  const cleanup = () => {
    if (alive()) child.kill('SIGKILL');
    rmSync(configDir, { recursive: true, force: true });
  };
  const onSignal = () => {
    cleanup();
    process.exit(1);
  };
  process.once('exit', cleanup);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const stop = async () => {
    process.removeListener('exit', cleanup);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (alive()) {
      const exited = new Promise((done) => child.once('exit', () => done()));
      child.kill('SIGTERM');
      const timer = setTimeout(cleanup, 3000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(configDir, { recursive: true, force: true });
    const stillUp = await fetch(`${base}/api/projects`).then(
      () => true,
      () => false,
    );
    if (stillUp) report(`FAIL server: still answering on port ${port} after stop`);
    else console.log('SERVER stopped');
  };

  const deadline = Date.now() + 60_000;
  let slug = '';
  while (Date.now() < deadline && slug === '' && alive()) {
    try {
      const response = await fetch(`${base}/api/projects`);
      if (response.status === 200) {
        const body = await response.json();
        const projects = body.projects ?? [];
        if (projects.length !== 1 || projects[0].target !== REPO) {
          await stop();
          throw new Error(`FAIL isolation: expected exactly this repo, got ${projects.length} project(s)`);
        }
        slug = projects[0].slug;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('FAIL isolation')) throw error;
    }
    if (slug === '') await new Promise((done) => setTimeout(done, 300));
  }
  if (slug === '') {
    await stop();
    throw new Error('FAIL server: it did not become ready');
  }
  console.log(`SERVER port=${port} slug=${slug}`);
  return { base, slug, stop };
}

/** A new context at the fixed viewport that seeds the theme the way the app stores it. */
async function newPage(browser, theme) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, colorScheme: theme });
  await context.addInitScript(
    ([key, value]) => {
      try {
        localStorage.setItem(key, value);
      } catch {
        /* a page with no storage */
      }
    },
    [THEME_STORAGE_KEY, theme],
  );
  return context.newPage();
}

const trimSlash = (path) => path.replace(/\/+$/, '');

/** Opens a shot's address and runs the structural checks. Returns { page, ok }. */
async function openShot(browser, server, address, theme, label) {
  const page = await newPage(browser, theme);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const response = await page.goto(`${server.base}/${server.slug}${address}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('h1', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  let ok = true;
  const fail = (reason) => {
    ok = false;
    report(`FAIL ${label}: ${reason}`);
  };
  if (response === null || response.status() >= 400) fail(`the server answered ${response === null ? 'nothing' : response.status()}`);
  const want = trimSlash(`/${server.slug}${address}`);
  if (trimSlash(new URL(page.url()).pathname) !== want) fail('the address redirected');
  const headings = await page.locator('h1').count();
  if (headings !== 1) fail(`${headings} h1 elements, expected 1`);
  if (pageErrors.length > 0) fail(`${pageErrors.length} page error(s)`);
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  if (isDark !== (theme === 'dark')) fail(`the page is not in the ${theme} theme`);
  return { page, ok };
}

/** Photographs one view in one theme behind the leak gate. */
async function shoot(browser, server, names, sources, shot, theme) {
  const label = `${shot.name}-${theme}`;
  const { page, ok } = await openShot(browser, server, shot.address, theme, label);
  try {
    if (!ok) return false;
    const problem = await shot.prepare(page);
    if (problem) {
      report(`FAIL ${label}: ${problem}`);
      return false;
    }
    await page.mouse.move(1439, 899);
    await maskPage(page, sources);
    const before = await gate(page, names);
    const buffer = await page.screenshot({ animations: 'disabled', caret: 'hide', fullPage: false });
    const after = await gate(page, names);
    const findings = [...before, ...after];
    if (findings.length > 0) {
      const seen = new Set();
      for (const finding of findings) {
        const key = `${finding.kind}#${finding.index}`;
        if (seen.has(key)) continue;
        seen.add(key);
        report(finding.kind === 'home-path' ? `LEAK ${label}: home-path` : `LEAK ${label}: ${finding.kind} #${finding.index}`);
      }
      return false;
    }
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, `${label}.png`), buffer);
    console.log(`SHOT ${label} ok`);
    return true;
  } finally {
    await page.context().close();
  }
}

/** Plants a private word, a host and a home path, and requires the gate to catch each. */
async function proveGate(browser, server, names, sources) {
  const { page } = await openShot(browser, server, '/', 'light', 'prove-gate');
  try {
    await maskPage(page, sources);
    const clean = await gate(page, names);
    if (clean.length > 0) {
      report('FAIL gate: the masked page was not clean before planting');
      return;
    }
    const hostPlanted = names.hosts.length > 0;
    await page.evaluate(
      ({ word, host, hasHost }) => {
        const root = document.querySelector('#main-content') ?? document.body;
        const span = document.createElement('span');
        span.textContent = `${word} /home/someone/x`;
        root.append(span);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.textContent = hasHost ? host : word;
        svg.append(text);
        root.append(svg);
      },
      {
        word: names.words[0],
        host: hostPlanted ? names.hosts[0] : '',
        hasHost: hostPlanted,
      },
    );
    const findings = await gate(page, names);
    const has = (kind, index) => findings.some((f) => f.kind === kind && (index === undefined || f.index === index));
    const missed = [];
    if (!has('word', 0)) missed.push('word #0');
    if (hostPlanted ? !has('host', 0) : !has('word', names.words.length - 1)) missed.push(hostPlanted ? 'host #0' : 'word (svg)');
    if (!has('home-path')) missed.push('home-path');
    if (missed.length > 0) report(`FAIL gate: missed ${missed.join(', ')}`);
    else console.log(`GATE OK (${findings.length} findings caught)`);
  } finally {
    await page.context().close();
  }
}

function parseArgs(argv) {
  const options = { only: [], proveGate: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--prove-gate') options.proveGate = true;
    else if (flag === '--only' && argv[index + 1] !== undefined) options.only.push(argv[++index]);
    else {
      console.log('usage: node scripts/screenshots.mjs [--only <name>]... [--prove-gate]');
      process.exit(1);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  let names;
  try {
    names = readNamesFile(join(REPO, '.leak-names.local.json'));
  } catch (error) {
    console.log(`FAIL names: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const sources = {
    words: names.words.map((term) => wordRegex(term, 'gi').source),
    hosts: names.hosts.map((term) => wordRegex(term, 'gi').source),
  };
  for (const wanted of options.only) {
    if (!SHOTS.some((shot) => shot.name === wanted)) {
      console.log(`FAIL only: unknown view "${wanted}" (known: ${SHOTS.map((s) => s.name).join(', ')})`);
      process.exit(1);
    }
  }
  const chosen = options.only.length > 0 ? SHOTS.filter((shot) => options.only.includes(shot.name)) : SHOTS;

  const scratch = mkdtempSync(join(tmpdir(), 'labelore-screenshots-'));
  let server = null;
  let browser = null;
  try {
    const build = prepareBuild(scratch);
    server = await startServer(build.distDir);
    const executablePath =
      process.env.LABELORE_CHROME ||
      process.env.LABELORE_E2E_CHROME ||
      (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
    browser = await chromium.launch({ executablePath, args: executablePath ? ['--headless=new'] : [] });

    if (options.proveGate) {
      await proveGate(browser, server, names, sources);
    } else {
      const payload = await fetch(`${server.base}/api/projects/${server.slug}/presentation`).then((r) => r.json());
      const keys = new Set((payload.artifacts ?? []).map((artifact) => artifact.key));
      let allOk = true;
      for (const shot of chosen) {
        if (shot.address !== '/' && shot.address !== '/research' && !keys.has(shot.address)) {
          report(`FAIL ${shot.name}: ${shot.address} is not in the project's payload`);
          allOk = false;
          continue;
        }
        for (const theme of THEMES) {
          try {
            if (!(await shoot(browser, server, names, sources, shot, theme))) allOk = false;
          } catch (error) {
            report(`FAIL ${shot.name}-${theme}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
            allOk = false;
          }
        }
      }
      if (allOk && options.only.length === 0 && failures.length === 0) {
        const written = new Set(SHOTS.flatMap((shot) => THEMES.map((theme) => `${shot.name}-${theme}.png`)));
        for (const file of readdirSync(OUT_DIR)) {
          if (file.endsWith('.png') && !written.has(file)) rmSync(join(OUT_DIR, file));
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    report(message.startsWith('FAIL') ? message : `FAIL run: ${message}`);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (server) await server.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(failures.length > 0 ? 1 : 0);
}

await main();
