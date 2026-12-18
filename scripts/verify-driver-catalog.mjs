// Checks the live driver catalogs against the vendors' official sites. Run inside Electron
// (npm run verify:catalog) because intel.com only answers Chromium's network stack.
//   1. Matching: sample GPU / CPU names resolve to the right AMD product or Intel driver package.
//   2. Catalogs: every catalog is non-empty and well formed, and its newest download links answer
//      the in-app downloader's exact request (Range: bytes=0-0, so no installer is downloaded).
// Pass --all to probe every link instead of the newest few per catalog.
import { app } from 'electron';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { getDriverCatalog, probeDownloadUrl } = require('../dist-electron/services/driverService.js');
const { loadAmdProductTree, matchAmdProduct } = require('../dist-electron/services/catalog/amdCatalog.js');
const {
  INTEL_DRIVER_INDEX_URL,
  parseIntelDriverIndex,
  selectIntelPackage,
} = require('../dist-electron/services/catalog/intelCatalog.js');
const { fetchOfficialPage } = require('../dist-electron/services/catalog/http.js');
const { getNvidiaCatalogLists, matchNvidiaProduct } = require('../dist-electron/services/catalog/nvidiaCatalog.js');

const PROBE_ALL = process.argv.includes('--all');
const PROBES_PER_CATALOG = 8;
// AMD's Tencent EdgeOne front answers 567 to bursts of requests; it is transient, not a dead link.
const RATE_LIMIT_STATUS = 567;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
};

// Expected results were read off NVIDIA's product lookup lists, amd.com's product tree and Intel's
// "List of Drivers for Intel Graphics" article (support article 000090440).
const NVIDIA_CASES = [
  ['NVIDIA GeForce RTX 4070', /^(NVIDIA )?GeForce RTX 4070$/],
  ['NVIDIA GeForce RTX 4070 Laptop GPU', /^(NVIDIA )?GeForce RTX 4070 Laptop GPU$/],
  ['NVIDIA GeForce RTX 5080', /^(NVIDIA )?GeForce RTX 5080$/],
  ['NVIDIA GeForce RTX 3060 Ti', /^(NVIDIA )?GeForce RTX 3060 Ti$/],
  ['NVIDIA GeForce GTX 1660 SUPER', /^(NVIDIA )?GeForce GTX 1660 SUPER$/],
  ['Microsoft Basic Display Adapter', null],
];

const AMD_CASES = [
  ['AMD Radeon RX 7800 XT', '', 'graphics/radeon-rx/radeon-rx-7000-series/amd-radeon-rx-7800-xt'],
  ['AMD Radeon(TM) RX 9070 XT', '', 'graphics/radeon-rx/radeon-rx-9000-series/amd-radeon-rx-9070-xt'],
  ['AMD Radeon RX 7900 XTX', '', 'graphics/radeon-rx/radeon-rx-7000-series/amd-radeon-rx-7900-xtx'],
  ['AMD Radeon(TM) Graphics', 'AMD Ryzen 9 9950X3D 16-Core Processor', 'processors/ryzen/ryzen-9000-series/amd-ryzen-9-9950x3d'],
  ['AMD Radeon 780M Graphics', 'AMD Ryzen 7 7840HS w/ Radeon 780M Graphics', 'processors/ryzen/ryzen-7000-series/amd-ryzen-7-7840hs'],
  ['AMD Radeon(TM) Graphics', 'Intel(R) Core(TM) i7-12700K', null],
];

const INTEL_CASES = [
  ['Intel(R) Arc(TM) A770 Graphics', 'Intel(R) Core(TM) i7-12700K', '785597'],
  ['Intel(R) Graphics', 'Intel(R) Core(TM) Ultra 9 285K', '785597'],
  ['Intel(R) Arc(TM) Pro B60 Graphics', 'AMD Ryzen 9 9950X3D 16-Core Processor', '741626'],
  ['Intel(R) UHD Graphics 770', '12th Gen Intel(R) Core(TM) i7-12700K', '864990'],
  ['Intel(R) Iris(R) Xe Graphics', '11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz', '864990'],
  ['Intel(R) Iris(R) Xe MAX Graphics', '11th Gen Intel(R) Core(TM) i7-1185G7 @ 3.00GHz', '864990'],
  ['Intel(R) UHD Graphics 630', 'Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz', '776137'],
  ['Intel(R) Iris(R) Plus Graphics', 'Intel(R) Core(TM) i7-1065G7 CPU @ 1.30GHz', '776137'],
  ['Intel(R) HD Graphics 530', 'Intel(R) Core(TM) i7-6700K CPU @ 4.00GHz', '762755'],
  ['Intel(R) UHD Graphics', 'Intel(R) Pentium(R) Silver N5030 CPU @ 1.10GHz', null],
];

const CATALOG_TARGETS = [
  { vendor: 'nvidia', gpuName: 'NVIDIA GeForce RTX 4070' },
  { vendor: 'amd', gpuName: 'AMD Radeon RX 7800 XT' },
  { vendor: 'amd', gpuName: 'AMD Radeon(TM) Graphics', cpuName: 'AMD Ryzen 9 9950X3D 16-Core Processor' },
  { vendor: 'intel', gpuName: 'Intel(R) Arc(TM) A770 Graphics', cpuName: 'Intel(R) Core(TM) i7-12700K' },
  { vendor: 'intel', gpuName: 'Intel(R) UHD Graphics 770', cpuName: '12th Gen Intel(R) Core(TM) i7-12700K' },
];

async function checkMatching() {
  console.log('=== 1. Model matching against live official data ===');
  const nv = await getNvidiaCatalogLists();
  console.log(`NVIDIA lookup lists: ${nv.series.length} series, ${nv.products.length} products`);
  for (const [gpu, expected] of NVIDIA_CASES) {
    const got = matchNvidiaProduct(gpu, nv.series, nv.products)?.name ?? null;
    const ok = expected === null ? got === null : got !== null && expected.test(got);
    if (ok) console.log(`  OK   ${gpu} -> ${got}`);
    else fail(`NVIDIA ${gpu}: expected ${expected}, got ${got}`);
  }

  const tree = await loadAmdProductTree();
  console.log(`AMD product tree: ${tree.series.length} series, ${tree.products.length} products`);
  for (const [gpu, cpu, expected] of AMD_CASES) {
    const got = matchAmdProduct(gpu, cpu, tree.products)?.id ?? null;
    if (got === expected) console.log(`  OK   ${gpu} / ${cpu || '-'} -> ${got}`);
    else fail(`AMD ${gpu} / ${cpu}: expected ${expected}, got ${got}`);
  }

  const packages = parseIntelDriverIndex(await fetchOfficialPage(INTEL_DRIVER_INDEX_URL));
  console.log(`Intel driver packages: ${packages.map((p) => `${p.downloadId} ${p.title}`).join(' | ')}`);
  for (const [gpu, cpu, expected] of INTEL_CASES) {
    const got = selectIntelPackage(gpu, cpu, packages)?.downloadId ?? null;
    if (got === expected) console.log(`  OK   ${gpu} / ${cpu} -> ${got}`);
    else fail(`Intel ${gpu} / ${cpu}: expected ${expected}, got ${got}`);
  }
}

async function probeWithRetry(url, referer) {
  let res = await probeDownloadUrl(url, referer);
  if (res.status === RATE_LIMIT_STATUS) {
    await sleep(8000);
    res = await probeDownloadUrl(url, referer);
  }
  return res;
}

async function checkCatalogs() {
  console.log('\n=== 2. Live catalogs and download links ===');
  for (const target of CATALOG_TARGETS) {
    const catalog = await getDriverCatalog({ ...target, installedFriendlyVersion: '未知' });
    const label = `${target.vendor} ${target.gpuName}${target.cpuName ? ` / ${target.cpuName}` : ''}`;
    console.log(`\n${label}\n  matched="${catalog.matchedModelName}" source=${catalog.source} drivers=${catalog.drivers.length}`);
    if (catalog.warning) console.log(`  warning: ${catalog.warning}`);
    if (catalog.drivers.length < 3) {
      fail(`${label}: expected at least 3 drivers, got ${catalog.drivers.length}`);
      continue;
    }
    for (const d of catalog.drivers) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.releaseDate)) fail(`${label} ${d.version}: release date "${d.releaseDate}" is not ISO`);
      if (!/^https:\/\//.test(d.downloadUrl)) fail(`${label} ${d.version}: bad download URL ${d.downloadUrl}`);
    }
    const dates = catalog.drivers.map((d) => d.releaseDate);
    if (dates.some((date, i) => i > 0 && date > dates[i - 1])) fail(`${label}: drivers are not sorted newest first`);

    const toProbe = PROBE_ALL ? catalog.drivers : catalog.drivers.slice(0, PROBES_PER_CATALOG);
    for (const d of toProbe) {
      try {
        const res = await probeWithRetry(d.downloadUrl, d.referer);
        const ok = res.status === 200 || res.status === 206;
        const size = res.totalBytes ? `${(res.totalBytes / 1048576).toFixed(0)} MB` : '-';
        if (ok) console.log(`  OK   ${d.version.padEnd(15)} ${d.releaseDate}  ${size.padStart(8)}  ${d.downloadUrl.split('/').pop()}`);
        else if (res.status === RATE_LIMIT_STATUS) console.log(`  RATE ${d.version.padEnd(15)} still rate limited (567), not counted as broken`);
        else fail(`${label} ${d.version}: HTTP ${res.status} ${res.finalUrl}`);
      } catch (err) {
        fail(`${label} ${d.version}: ${err.message}`);
      }
      await sleep(1200);
    }
  }
}

app.whenReady().then(async () => {
  try {
    await checkMatching();
    await checkCatalogs();
  } catch (err) {
    fail(`unexpected error: ${err.stack || err}`);
  }
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join('\n  ')}`);
    app.exit(1);
  } else {
    console.log('\nAll driver catalog checks passed.');
    app.exit(0);
  }
});
