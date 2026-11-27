'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const bitcoin = require('bitcoinjs-lib');
const { Test } = require('@nestjs/testing');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { API_PREFIX } = require('@solo-pool/shared');
const { AppController } = require('../dist/app.controller');
const { ClientController } = require('../dist/controllers/client/client.controller');
const { CACHE_MANAGER } = require('../dist/cache');
const { registerDashboard } = require('../dist/http-ui');
const { BlocksService } = require('../dist/ORM/blocks/blocks.service');
const { ClientService } = require('../dist/ORM/client/client.service');
const { ClientStatisticsService } = require('../dist/ORM/client-statistics/client-statistics.service');
const { MinerStatisticsService } = require('../dist/ORM/miner-statistics/miner-statistics.service');
const { BitcoinRpcService } = require('../dist/services/bitcoin-rpc.service');
const { of } = require('rxjs');

const root = path.resolve(__dirname, '../ui/dist/solo-pool');
const report = { startedAt: new Date().toISOString(), node: process.version, status: 'running', cases: [], browserErrors: [] };
const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 1), network: bitcoin.networks.regtest }).address;
const mainnet = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const stamp = new Date('2026-11-26T08:44:51.000Z');
let network = 'regtest', publicUrl = null, delay = 0, missingSession = false, requests = [];
const points = Array.from({ length: 36 }, (_, i) => ({ label: new Date(Date.UTC(2026, 10, 26) + i * 10 * 60 * 1000).toISOString(), data: 1000 + i * 10 }));
const workers = [
  { address, clientName: 'rack', sessionId: 'session-one', userAgent: 'ESP-Miner/1.0', hashRate: 1.9, bestDifficulty: 5, startTime: stamp, updatedAt: stamp },
  { address, clientName: 'rack', sessionId: 'session-two', userAgent: 'ESP-Miner/1.0', hashRate: 2.9, bestDifficulty: 7, startTime: stamp, updatedAt: stamp },
  { address, clientName: '__proto__', sessionId: 'safe-session', userAgent: 'ESP-Miner/1.0', hashRate: 6.1, bestDifficulty: 8, startTime: stamp, updatedAt: stamp },
];
const blocks = Array.from({ length: 21 }, (_, i) => ({ height: 900000 + i, minerAddress: address, worker: 'rack', sessionId: 'session-one', status: 'active', confirmations: i + 1, hash: i.toString(16).padStart(64, '0') }));
const poolCache = new Map();
const providers = [
  { provide: CACHE_MANAGER, useValue: {
    async get(key) { return poolCache.get(key); },
    async set(key, value) { poolCache.set(key, structuredClone(value)); },
    async del(key) { return poolCache.delete(key); },
    async clear() { poolCache.clear(); },
  } },
  { provide: ClientService, useValue: {
    async getUserAgents() { return [{ userAgent: 'ESP-Miner/1.0', count: 3, totalHashRate: 10000, bestDifficulty: 50 }]; },
    async getByAddress() { return workers; },
    async getByName(_address, name) { return workers.filter(worker => worker.clientName === name); },
    async getBySessionId(_address, name, sessionId) {
      if (sessionId === 'missing') return missingSession ? null : { address, clientName: name, sessionId, bestDifficulty: 7, startTime: stamp };
      return workers.find(worker => worker.clientName === name && worker.sessionId === sessionId) ?? null;
    },
  } },
  { provide: ClientStatisticsService, useValue: {
    async getChartDataForSite() { return points; },
    async getChartDataForAddress() { return points; },
    async getChartDataForGroup() { return points; },
    async getChartDataForSession() { return points; },
  } },
  { provide: BlocksService, useValue: { async getFoundBlocks() { return blocks; } } },
  { provide: MinerStatisticsService, useValue: {
    async getHighScores() { return [{ bestDifficulty: 12345, bestDifficultyUserAgent: 'winner', updatedAt: stamp }]; },
    async getStatistics() { return { bestDifficulty: 8 }; },
  } },
  { provide: BitcoinRpcService, useValue: { newBlock$: of({ blocks: 900001, difficulty: 100000, networkhashps: 1000000000000000 }) } },
];

async function startServer() {
  process.env.NETWORK = network;
  process.env.STRATUM_PORT = '3333';
  process.env.STRATUM_HOST = '0.0.0.0';
  const module = await Test.createTestingModule({
    controllers: [AppController, ClientController],
    providers,
  }).compile();
  const app = module.createNestApplication(new FastifyAdapter());
  app.setGlobalPrefix(API_PREFIX);
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', async request => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (!pathname.startsWith('/api/')) return;
    requests.push(pathname);
    if (delay && pathname !== '/api/config') await new Promise(resolve => setTimeout(resolve, delay));
  });
  await registerDashboard(fastify, root);
  await app.init();
  await fastify.ready();
  await app.listen(0, '127.0.0.1');
  const addressInfo = fastify.server.address();
  assert(addressInfo && typeof addressInfo === 'object');
  return { app, origin: `http://127.0.0.1:${addressInfo.port}` };
}

async function main() {
  assert.equal(process.versions.node.split('.')[0], '26');
  assert(fs.existsSync(path.join(root, 'index.html')), 'Build UI before UI tests');
  const candidates = [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome',
    '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  const executablePath = candidates.find(candidate => fs.existsSync(candidate));
  assert(executablePath, 'Set CHROME_BIN to an installed Chrome/Chromium');

  const { app, origin } = await startServer();
  let browser, context;
  try {
    browser = await chromium.launch({ headless: true, executablePath });
    report.browser = browser.version();
    context = await browser.newContext({ timezoneId: 'America/Los_Angeles', viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', error => report.browserErrors.push(error.message));
    async function run(name, callback) {
      const started = Date.now();
      try { await callback(); report.cases.push({ name, status: 'passed', durationMs: Date.now() - started }); console.log(`PASS UI: ${name}`); }
      catch (error) { report.cases.push({ name, status: 'failed', error: error.message }); throw error; }
    }
    const text = () => page.locator('body').innerText();

    await run('serves dashboard and API routes from the real Nest Fastify application', async () => {
      await page.goto(origin);
      await page.getByRole('heading', { name: 'Solo Pool', exact: true }).waitFor();
      assert.deepEqual(await (await page.request.get(`${origin}/api/config`)).json(),
        { name: 'Solo Pool', network: 'regtest', stratumPort: 3333, stratumPublicUrl: null });
      assert(requests.includes('/api/info') && requests.includes('/api/network'));
      assert(await page.locator('header img').isVisible());
    });
    await run('home stays usable while real API statistics load', async () => {
      delay = 500; await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'Login' }).waitFor();
      assert(await page.getByRole('button', { name: 'My Workers' }).isDisabled()); delay = 0;
    });
    await run('hides the Stratum hint when no public URL is configured', async () => {
      delete process.env.STRATUM_PUBLIC_URL; await page.reload();
      await page.waitForTimeout(100); assert.equal(await page.getByTestId('stratum-connection').count(), 0);
    });
    await run('validates addresses for the server regtest network', async () => {
      await page.locator('#address').fill(mainnet); assert(await page.getByRole('button', { name: 'My Workers' }).isDisabled());
      await page.locator('#address').fill(address); assert(await page.getByRole('button', { name: 'My Workers' }).isEnabled());
    });
    await run('rejects malformed address input', async () => {
      await page.locator('#address').fill('invalid'); assert(await page.getByRole('button', { name: 'My Workers' }).isDisabled());
    });
    await run('accepts mainnet payout addresses when mainnet is configured', async () => {
      network = 'mainnet'; process.env.NETWORK = network; await page.reload();
      await page.locator('#address').fill(mainnet); assert(await page.getByRole('button', { name: 'My Workers' }).isEnabled());
      network = 'regtest'; process.env.NETWORK = network;
    });
    await run('displays only an explicitly configured public Stratum URL', async () => {
      publicUrl = 'stratum+tcp://mine.example.com:4333'; process.env.STRATUM_PUBLIC_URL = publicUrl;
      await page.reload(); await page.getByTestId('stratum-connection').waitFor();
      assert((await page.getByTestId('stratum-connection').innerText()).includes(publicUrl));
      publicUrl = null; delete process.env.STRATUM_PUBLIC_URL;
    });
    await run('paginates found blocks at ten rows', async () => {
      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Found Blocks', exact: true }) });
      assert.equal(await card.locator('tbody tr').count(), 10); assert((await card.innerText()).includes('1–10 of 21'));
    });
    await run('navigates block pages without losing historical rows', async () => {
      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Found Blocks', exact: true }) });
      await card.getByRole('button', { name: 'Next' }).click(); assert((await card.innerText()).includes('11–20 of 21'));
      await card.getByRole('button', { name: 'Next' }).click(); assert.equal(await card.locator('tbody tr').count(), 1);
    });
    await run('supports 25 and 50 row page sizes', async () => {
      await page.getByLabel('Rows per page').selectOption('25');
      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Found Blocks', exact: true }) });
      assert.equal(await card.locator('tbody tr').count(), 21); await page.getByLabel('Rows per page').selectOption('50');
      assert.equal(await card.locator('tbody tr').count(), 21);
    });
    await run('renders device statistics and high scores from controller routes', async () => {
      const body = await text(); assert(body.includes('ESP-Miner/1.0')); assert(body.includes('winner')); assert(body.includes('#1'));
    });
    await run('renders accessible time-series samples with block-time estimates', async () => {
      const chart = page.getByRole('img', { name: 'Hashrate over time' }); await chart.waitFor();
      assert((await chart.locator('path[data-series="ten-minute"]').getAttribute('d')).startsWith('M'));
      assert((await chart.locator('path[data-series="ten-minute"]').getAttribute('d')).includes(' C'), 'Ten minute trend should be smoothed');
      assert((await chart.locator('circle.chart-point title').first().textContent()).includes('~13.62k years/block'));
      assert((await chart.locator('desc').textContent()).includes('estimated block times'));
    });
    await run('uses path URLs for dashboard navigation', async () => {
      await page.locator('#address').fill(address); await page.getByRole('button', { name: 'My Workers' }).click();
      assert.equal(new URL(page.url()).pathname, `/app/${address}`); await page.getByRole('heading', { name: /Workers/ }).waitFor();
    });
    await run('restores the two-hour average line on address charts', async () => {
      const chart = page.getByRole('img', { name: 'Hashrate over time' });
      await chart.locator('path[data-series="two-hour-average"]').waitFor();
      assert((await chart.locator('path[data-series="two-hour-average"]').getAttribute('d')).startsWith('M'));
      assert.equal(await chart.locator('circle.chart-average-point').count(), 2);
      assert((await page.locator('.chart-legend').innerText()).includes('2 Hour'));
      const averageTitle = await chart.locator('circle.chart-average-point title').first().textContent();
      assert(averageTitle.includes('2 hour average') && averageTitle.includes('1.1 KH/s'));
    });
    await run('loads chart and worker data through the same Fastify API once per view', async () => {
      requests = []; await page.reload(); await page.getByRole('heading', { name: /Workers/ }).waitFor();
      assert.equal(requests.filter(url => url === `/api/client/${address}`).length, 1);
      assert.equal(requests.filter(url => url === `/api/client/${address}/chart`).length, 1);
    });
    await run('groups sessions and preserves per-session rounding', async () => {
      const row = page.locator('tr.group').filter({ hasText: 'rack' });
      assert((await row.innerText()).includes('2 Sessions')); assert((await row.innerText()).includes('3.0 H/s'));
    });
    await run('treats __proto__ as a plain worker name', async () => {
      assert(await page.getByRole('link', { name: '__proto__', exact: true }).isVisible());
    });
    await run('collapses and expands a worker group', async () => {
      const toggle = page.getByRole('button', { name: 'Toggle rack', exact: true }); await toggle.click();
      assert.equal(await page.getByRole('link', { name: 'session-one', exact: true }).count(), 0); await toggle.click();
      assert(await page.getByRole('link', { name: 'session-one', exact: true }).isVisible());
    });
    await run('renders the worker group route', async () => {
      await page.getByRole('link', { name: 'rack', exact: true }).click();
      await page.getByRole('heading', { name: 'rack', exact: true }).waitFor(); assert(new URL(page.url()).pathname.endsWith('/rack'));
    });
    await run('renders the worker session route with its real controller response', async () => {
      await page.goto(`${origin}/app/${address}/rack/session-one`);
      await page.getByText('Session: session-one', { exact: true }).waitFor(); await page.getByText(/Uptime:/).waitFor();
      assert((await text()).includes('Uptime:'));
    });
    await run('keeps arbitrary worker and session identifiers in single URL segments', async () => {
      const worker = 'rack /?x#z', session = 'session /?v#q'; requests = [];
      await page.goto(`${origin}/app/${address}/${encodeURIComponent(worker)}/${encodeURIComponent(session)}`);
      await page.getByRole('heading', { name: worker, exact: true }).waitFor();
      assert(requests.some(url => url.includes(encodeURIComponent(worker)) && url.includes(encodeURIComponent(session))));
    });
    await run('shows a missing session as an API 404 and retry recovers', async () => {
      missingSession = true; await page.goto(`${origin}/app/${address}/rack/missing`); await page.getByRole('alert').waitFor();
      assert((await page.getByRole('alert').innerText()).includes('not found')); missingSession = false;
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await page.getByRole('alert').waitFor({ state: 'detached' });
      await page.getByText('Session: missing', { exact: true }).waitFor(); assert.equal(await page.getByRole('alert').count(), 0);
    });
    await run('browser back/forward updates the current route', async () => {
      await page.goto(`${origin}/app/${address}`); await page.getByRole('heading', { name: /Workers/ }).waitFor();
      await page.getByRole('link', { name: 'rack', exact: true }).click(); await page.goBack();
      await page.getByRole('heading', { name: /Workers/ }).waitFor(); await page.goForward();
      await page.getByRole('heading', { name: 'rack', exact: true }).waitFor();
    });
    await run('switching routes discards stale asynchronous responses', async () => {
      delay = 300; await page.goto(`${origin}/app/${address}`);
      await page.locator('header').getByRole('link', { name: 'Pool', exact: true }).click(); delay = 0;
      await page.getByRole('heading', { name: 'Login' }).waitFor(); await page.waitForTimeout(450);
      assert.equal(await page.getByRole('heading', { name: /Workers/ }).count(), 0);
    });
    await run('mobile layout keeps login and navigation accessible', async () => {
      await page.setViewportSize({ width: 390, height: 844 }); assert(await page.locator('#address').isVisible());
      assert(await page.locator('header').getByRole('link', { name: 'Pool', exact: true }).isVisible());
      await page.setViewportSize({ width: 1280, height: 900 });
    });
    await run('invalid paths are not interpreted as worker identifiers', async () => {
      await page.goto(`${origin}/app/a/b/c/d`); await page.getByRole('heading', { name: 'Page not found' }).waitFor();
    });
    fs.mkdirSync(path.resolve(__dirname, '../artifacts/ui'), { recursive: true });
    await page.goto(origin); await page.getByRole('heading', { name: 'Login' }).waitFor();
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/ui/home-desktop.png'), fullPage: true });
    assert.deepEqual(report.browserErrors, [], 'Browser reported JavaScript exceptions'); report.status = 'passed';
  } finally {
    await context?.close(); await browser?.close(); await app.close();
    report.completedAt = new Date().toISOString();
    fs.mkdirSync(path.resolve(__dirname, '../artifacts'), { recursive: true });
    fs.writeFileSync(path.resolve(__dirname, '../artifacts/ui-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify({ status: report.status, tests: report.cases.length, browser: report.browser }));
}

main().catch(error => {
  report.status = 'failed'; report.error = error.message; report.completedAt = new Date().toISOString();
  fs.mkdirSync(path.resolve(__dirname, '../artifacts'), { recursive: true });
  fs.writeFileSync(path.resolve(__dirname, '../artifacts/ui-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.error(error); process.exitCode = 1;
});
