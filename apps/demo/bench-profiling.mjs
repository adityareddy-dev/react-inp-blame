import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { chromium } from '@playwright/test';

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(demoDir, '../..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function parseArgs(argv) {
  const opts = { runs: 30, slowRuns: 10, warmup: 2, json: null, scenarios: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') opts.runs = Number(argv[++i]);
    else if (a === '--slow-runs') opts.slowRuns = Number(argv[++i]);
    else if (a === '--warmup') opts.warmup = Number(argv[++i]);
    else if (a === '--json') opts.json = path.resolve(argv[++i]);
    else if (a === '--scenarios') opts.scenarios = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function buildDemo(outDir, profiling) {
  const env = { ...process.env };
  delete env.INP_DEMO_HOSTED;
  delete env.INP_REACT_LEGACY;
  if (profiling) env.INP_REACT_PROFILING = '1';
  else delete env.INP_REACT_PROFILING;
  execFileSync('npx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir'], {
    cwd: demoDir,
    env,
    stdio: 'pipe',
  });
}

function measureBundle(outDir) {
  const assetsDir = path.join(outDir, 'assets');
  const files = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js')).sort();
  let totalRaw = 0;
  let totalGz = 0;
  let reactDom = null;
  for (const name of files) {
    const buf = fs.readFileSync(path.join(assetsDir, name));
    const gz = zlib.gzipSync(buf, { level: 9 }).length;
    totalRaw += buf.length;
    totalGz += gz;
    if (/^(client|profiling)-.+\.js$/.test(name) && buf.length > 50_000) {
      reactDom = { file: name, raw: buf.length, gz };
    }
  }
  return { jsFiles: files.length, totalRaw, totalGz, reactDom };
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const target = path.resolve(rootDir, rel);
      if (!target.startsWith(rootDir) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(target);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!clean.length) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0],
    p10: percentile(sorted, 10),
    p25: percentile(sorted, 25),
    p50: percentile(sorted, 50),
    p75: percentile(sorted, 75),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1],
    iqr: percentile(sorted, 75) - percentile(sorted, 25),
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapMedianCI(deltas, resamples = 10_000, seed = 20261204) {
  const clean = deltas.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!clean.length) return null;
  const rand = mulberry32(seed);
  const n = clean.length;
  const meds = new Array(resamples);
  const sample = new Array(n);
  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < n; i++) sample[i] = clean[Math.floor(rand() * n)];
    sample.sort((a, b) => a - b);
    meds[b] = sample[Math.ceil(0.5 * n) - 1];
  }
  meds.sort((a, b) => a - b);
  return {
    lo: meds[Math.floor(0.025 * resamples)],
    hi: meds[Math.min(resamples - 1, Math.floor(0.975 * resamples))],
  };
}

const SCENARIOS = [
  {
    id: 'context-storm',
    label: 'Context storm (800 LineItem)',
    hash: 'context-storm',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'report',
  },
  {
    id: 'big-list',
    label: 'Big list (filter 3,000 rows)',
    hash: 'big-list',
    act: (page) => page.locator('[data-test=trigger]').pressSequentially('7'),
    wait: 'report',
  },
  {
    id: 'lifted-state',
    label: 'Lifted state (600 NavItem)',
    hash: 'lifted-state',
    act: (page) => page.locator('[data-test=trigger]').pressSequentially('a'),
    wait: 'report',
  },
  {
    id: 'layout-thrash',
    label: 'Layout thrash (400 PriceTicker + layout)',
    hash: 'layout-thrash',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'layout',
  },
  {
    id: 'cascading-effect',
    label: 'Cascading effect (click + 400 Detail follow-up)',
    hash: 'cascading-effect',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'followup',
  },
  {
    id: 'slow-render',
    label: 'Slow render (250 Section)',
    hash: 'slow-render',
    slow: true,
    act: (page) => page.click('[data-test=trigger]', { timeout: 30_000 }),
    wait: 'report',
  },
  {
    id: 'handler-hog',
    label: 'Handler hog (120 ms handler, 0 commits)',
    hash: 'handler-hog',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'frames',
  },
  {
    id: 'restyle-storm',
    label: 'Restyle storm (1 component, 30,000 cells)',
    hash: 'restyle-storm',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'frames',
  },
  {
    id: 'fine',
    label: 'Control (memoised, 1 component)',
    hash: 'fine',
    act: (page) => page.click('[data-test=trigger]'),
    wait: 'commit',
  },
];

async function runSingle(browser, baseUrl, scenario) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/#${scenario.hash}`, { waitUntil: 'load' });
    await page.waitForSelector('[data-test=trigger]');
    await page.evaluate(
      () => new Promise((resolve) => ('requestIdleCallback' in window ? requestIdleCallback(() => resolve(), { timeout: 2000 }) : setTimeout(resolve, 300))),
    );
    await page.evaluate(() => window.__REACT_INP_BLAME__.clear());

    await scenario.act(page);

    if (scenario.wait === 'commit') {
      await page.waitForFunction(() => window.__REACT_INP_BLAME__.debug.commits().length > 0, null, { timeout: 8_000 });
      await page.waitForTimeout(120);
      return await page.evaluate(() => {
        const api = window.__REACT_INP_BLAME__;
        const r = api.last();
        const c = api.debug.commits()[0] ?? null;
        return {
          duration: r ? r.duration : null,
          processing: r ? r.processing : null,
          walkMs: r ? r.walkMs : (c ? c.walkMs : null),
          overheadMs: r ? r.overheadMs : null,
          reactBuild: r ? r.reactBuild : null,
          hasDurations: c ? c.hasDurations : null,
          blameConfidence: r ? r.explanation.blame.confidence : null,
          rendered: c ? c.rendered : 0,
          commitTotal: c && c.hasDurations ? c.total : null,
        };
      });
    }

    await page.waitForFunction(() => window.__REACT_INP_BLAME__.last() !== null, null, { timeout: 15_000 });
    if (scenario.wait === 'layout') {
      await page
        .waitForFunction(() => (window.__REACT_INP_BLAME__.last()?.frames ?? []).reduce((a, f) => a + f.forcedLayout, 0) > 4, null, { timeout: 5_000 })
        .catch(() => {});
    } else if (scenario.wait === 'frames') {
      await page.waitForFunction(() => (window.__REACT_INP_BLAME__.last()?.frames?.length ?? 0) > 0, null, { timeout: 5_000 }).catch(() => {});
    } else if (scenario.wait === 'followup') {
      await page.waitForFunction(() => (window.__REACT_INP_BLAME__.last()?.followUps.length ?? 0) > 0, null, { timeout: 8_000 });
    }

    return await page.evaluate(() => {
      const r = window.__REACT_INP_BLAME__.last();
      const firstCommit = r.commits[0] ?? r.followUps[0] ?? null;
      const followUp = r.followUps[0] ?? null;
      return {
        duration: r.duration,
        processing: r.processing,
        walkMs: r.walkMs,
        overheadMs: r.overheadMs,
        reactBuild: r.reactBuild,
        hasDurations: firstCommit ? firstCommit.hasDurations : null,
        blameConfidence: r.explanation.blame.confidence,
        rendered: firstCommit ? firstCommit.rendered : 0,
        commitTotal: firstCommit && firstCommit.hasDurations ? firstCommit.total : null,
        followUpSpanMs: followUp ? followUp.at - r.start : null,
        followUpTotal: followUp && followUp.hasDurations ? followUp.total : null,
        followUpWalkMs: followUp ? followUp.walkMs : null,
      };
    });
  } finally {
    await context.close();
  }
}

function fmt(n, digits = 1) {
  return n == null ? 'n/a' : n.toFixed(digits);
}

function fmtSigned(n, digits = 1) {
  if (n == null) return 'n/a';
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'react-inp-blame-prof-bench-'));
  const prodDir = path.join(tmpRoot, 'prod');
  const profDir = path.join(tmpRoot, 'profiling');
  let prodSrv = null;
  let profSrv = null;
  let browser = null;

  try {
    console.error('Building standard production and profiling production demos...');
    buildDemo(prodDir, false);
    buildDemo(profDir, true);

    const bundles = {
      prod: measureBundle(prodDir),
      profiling: measureBundle(profDir),
    };

    prodSrv = await startStaticServer(prodDir);
    profSrv = await startStaticServer(profDir);

    browser = await chromium.launch({ headless: true });
    const browserVersion = browser.version();
    const reactVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'node_modules/react-dom/package.json'), 'utf8')).version;
    const playwrightVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'node_modules/@playwright/test/package.json'), 'utf8')).version;
    const loadBefore = os.loadavg();

    const selected = opts.scenarios ? SCENARIOS.filter((s) => opts.scenarios.has(s.id)) : SCENARIOS;
    const results = [];

    for (const scenario of selected) {
      const rounds = scenario.slow ? opts.slowRuns : opts.runs;
      console.error(`Running ${scenario.id} (${opts.warmup} warmup + ${rounds} paired rounds)...`);

      for (let w = 0; w < opts.warmup; w++) {
        await runSingle(browser, prodSrv.url, scenario);
        await runSingle(browser, profSrv.url, scenario);
      }

      const prodRuns = [];
      const profRuns = [];
      for (let r = 0; r < rounds; r++) {
        if (r % 2 === 0) {
          prodRuns.push(await runSingle(browser, prodSrv.url, scenario));
          profRuns.push(await runSingle(browser, profSrv.url, scenario));
        } else {
          profRuns.push(await runSingle(browser, profSrv.url, scenario));
          prodRuns.push(await runSingle(browser, prodSrv.url, scenario));
        }
      }

      const durDeltas = [];
      const procDeltas = [];
      const walkDeltas = [];
      const followUpDeltas = [];
      for (let r = 0; r < rounds; r++) {
        if (prodRuns[r].duration != null && profRuns[r].duration != null) durDeltas.push(profRuns[r].duration - prodRuns[r].duration);
        if (prodRuns[r].processing != null && profRuns[r].processing != null) procDeltas.push(profRuns[r].processing - prodRuns[r].processing);
        if (prodRuns[r].walkMs != null && profRuns[r].walkMs != null) walkDeltas.push(profRuns[r].walkMs - prodRuns[r].walkMs);
        if (prodRuns[r].followUpSpanMs != null && profRuns[r].followUpSpanMs != null) {
          followUpDeltas.push(profRuns[r].followUpSpanMs - prodRuns[r].followUpSpanMs);
        }
      }

      results.push({
        id: scenario.id,
        label: scenario.label,
        rounds,
        prod: {
          duration: summarize(prodRuns.map((x) => x.duration)),
          processing: summarize(prodRuns.map((x) => x.processing)),
          walkMs: summarize(prodRuns.map((x) => x.walkMs)),
          overheadMs: summarize(prodRuns.map((x) => x.overheadMs)),
          followUpSpanMs: summarize(prodRuns.map((x) => x.followUpSpanMs)),
          reactBuild: prodRuns.find((x) => x.reactBuild)?.reactBuild ?? null,
          hasDurations: prodRuns.find((x) => x.hasDurations != null)?.hasDurations ?? null,
          blameConfidence: prodRuns.find((x) => x.blameConfidence)?.blameConfidence ?? null,
        },
        profiling: {
          duration: summarize(profRuns.map((x) => x.duration)),
          processing: summarize(profRuns.map((x) => x.processing)),
          walkMs: summarize(profRuns.map((x) => x.walkMs)),
          overheadMs: summarize(profRuns.map((x) => x.overheadMs)),
          commitTotal: summarize(profRuns.map((x) => x.commitTotal)),
          followUpSpanMs: summarize(profRuns.map((x) => x.followUpSpanMs)),
          followUpTotal: summarize(profRuns.map((x) => x.followUpTotal)),
          reactBuild: profRuns.find((x) => x.reactBuild)?.reactBuild ?? null,
          hasDurations: profRuns.find((x) => x.hasDurations != null)?.hasDurations ?? null,
          blameConfidence: profRuns.find((x) => x.blameConfidence)?.blameConfidence ?? null,
        },
        delta: {
          duration: summarize(durDeltas),
          durationCI95: bootstrapMedianCI(durDeltas),
          processing: summarize(procDeltas),
          processingCI95: bootstrapMedianCI(procDeltas),
          walkMs: summarize(walkDeltas),
          followUpSpanMs: summarize(followUpDeltas),
          followUpSpanCI95: bootstrapMedianCI(followUpDeltas),
        },
      });
    }

    const loadAfter = os.loadavg();
    const report = {
      date: new Date().toISOString(),
      environment: {
        platform: `${os.platform()} ${os.release()} (${os.arch()})`,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        logicalCpus: os.cpus().length,
        memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        node: process.version,
        reactDom: reactVersion,
        playwright: playwrightVersion,
        chromium: browserVersion,
        loadAvgBefore: loadBefore.map((v) => Number(v.toFixed(2))),
        loadAvgAfter: loadAfter.map((v) => Number(v.toFixed(2))),
      },
      options: { runs: opts.runs, slowRuns: opts.slowRuns, warmup: opts.warmup },
      bundles,
      scenarios: results,
    };

    if (opts.json) {
      fs.mkdirSync(path.dirname(opts.json), { recursive: true });
      fs.writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
    }

    console.log('\n=== Bundle size ===');
    const rdProd = bundles.prod.reactDom;
    const rdProf = bundles.profiling.reactDom;
    console.log(
      `Total JS: ${(bundles.prod.totalGz / 1024).toFixed(2)} KiB -> ${(bundles.profiling.totalGz / 1024).toFixed(2)} KiB gzip (+${((bundles.profiling.totalGz - bundles.prod.totalGz) / 1024).toFixed(2)} KiB / +${((bundles.profiling.totalRaw - bundles.prod.totalRaw) / 1024).toFixed(2)} KiB raw)`,
    );
    if (rdProd && rdProf) {
      console.log(
        `react-dom chunk: ${(rdProd.gz / 1024).toFixed(2)} KiB -> ${(rdProf.gz / 1024).toFixed(2)} KiB gzip (+${((rdProf.gz - rdProd.gz) / 1024).toFixed(2)} KiB)`,
      );
    }

    console.log('\n=== Duration & Processing (ms) ===');
    console.log('| Scenario | N | Prod duration p50 (IQR) | Profiling duration p50 (IQR) | Paired duration delta p50 [95% CI] | Prod processing p50 (IQR) | Profiling processing p50 (IQR) | Paired processing delta p50 [95% CI] | Blame confidence |');
    console.log('| --- | ---: | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of results) {
      const pd = s.prod.duration ? `${fmt(s.prod.duration.p50, 0)} (${fmt(s.prod.duration.p25, 0)}–${fmt(s.prod.duration.p75, 0)})` : 'none (<16 ms)';
      const fd = s.profiling.duration ? `${fmt(s.profiling.duration.p50, 0)} (${fmt(s.profiling.duration.p25, 0)}–${fmt(s.profiling.duration.p75, 0)})` : 'none (<16 ms)';
      const dd = s.delta.duration && s.delta.durationCI95
        ? `${fmtSigned(s.delta.duration.p50, 0)} [${fmtSigned(s.delta.durationCI95.lo, 0)}, ${fmtSigned(s.delta.durationCI95.hi, 0)}]`
        : 'n/a';
      const pp = s.prod.processing ? `${fmt(s.prod.processing.p50)} (${fmt(s.prod.processing.p25)}–${fmt(s.prod.processing.p75)})` : 'n/a';
      const fp = s.profiling.processing ? `${fmt(s.profiling.processing.p50)} (${fmt(s.profiling.processing.p25)}–${fmt(s.profiling.processing.p75)})` : 'n/a';
      const dp = s.delta.processing && s.delta.processingCI95
        ? `${fmtSigned(s.delta.processing.p50)} [${fmtSigned(s.delta.processingCI95.lo)}, ${fmtSigned(s.delta.processingCI95.hi)}]`
        : 'n/a';
      const conf = `${s.prod.blameConfidence ?? 'n/a'} -> ${s.profiling.blameConfidence ?? 'n/a'}`;
      console.log(`| ${s.label} | ${s.rounds} | ${pd} | ${fd} | ${dd} | ${pp} | ${fp} | ${dp} | ${conf} |`);
    }
  } finally {
    if (browser) await browser.close();
    if (prodSrv) prodSrv.server.close();
    if (profSrv) profSrv.server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
