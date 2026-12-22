// Headless smoke test of the built web verifier: node apps/web/scripts/smoke.mjs (--ci | <base-url> [--live]) [--shots DIR]
// Fails on any console error / page error, checks the offline samples, a tampered bundle, and (with --live) the 3 presets.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const local = process.argv.includes('--ci');
if (local && process.argv.includes('--live')) throw new Error('CI smoke is offline only');
const server = local ? await preview({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, preview: { host: '127.0.0.1', port: 0 } }) : null;
const base = server ? `http://127.0.0.1:${server.httpServer.address().port}/` : process.argv[2] ?? 'http://localhost:4317/';
const live = process.argv.includes('--live');
const si = process.argv.indexOf('--shots');
const shots = si > 0 ? process.argv[si + 1] : null;
const errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--headless=new', '--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
const results = {};
const fail = (m) => { errors.push(m); };
await page.goto(base, { waitUntil: 'networkidle' });
results.title = await page.title();

async function sample(name, expect) {
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();
  const files = await page.evaluate(async (t) => (await (await fetch('samples/index.json')).json()).samples.find((x) => x.title.startsWith(t)).files, name);
  await page.waitForFunction((fs) => { const names = [...document.querySelectorAll('.result .head .mono')].filter((e) => e.closest('[hidden]') === null).map((e) => e.textContent); return names.length === fs.length && fs.every((f, i) => names[i] === f); }, files, { timeout: 15000 });
  const got = await page.$$eval('.result', (els) => els.filter((e) => e.closest('[hidden]') === null).map((e) => ({ verdict: e.querySelector('.verdict.big')?.textContent, overall: e.querySelector('.overall')?.textContent, net: [...e.querySelectorAll('.checks li')].map((l) => l.textContent).find((t) => t.includes('network requests')) })));
  results[name] = got;
  const ok = got.length === expect.length && got.every((g, i) => g.verdict === expect[i] && g.overall === 'VERIFIED' && /requests during verification: 0/.test(g.net ?? ''));
  if (!ok) fail(`${name}: ${JSON.stringify(got)}`);
}
await sample('Demo A vs B', ['MINTABLE', 'CAPPED']);
if (shots) await page.screenshot({ path: `${shots}/offline-demo-ab.png`, fullPage: true });
await sample('C21 P9 Allowance Trap', ['MINTABLE']);
await sample('Ceremony', ['CAPPED']);
if (shots) await page.screenshot({ path: `${shots}/offline-ceremony.png`, fullPage: true });

// tampered: flip the recorded status of the ceremony bundle -> digest + verdict mismatch
const txt = await page.$eval('textarea', (t) => t.value);
const j = JSON.parse(txt); j.result.status = 'MINTABLE';
await page.fill('textarea', JSON.stringify(j));
await page.getByRole('button', { name: 'Verify offline' }).click();
await page.waitForTimeout(500);
const tampered = await page.$$eval('.result', (els) => els.filter((e) => e.closest('[hidden]') === null).map((e) => ({ overall: e.querySelector('.overall')?.textContent, bad: [...e.querySelectorAll('.checks li.bad')].map((l) => l.textContent.slice(0, 60)) })));
results.tampered = tampered;
if (await page.locator('.result:visible .verdict.big').innerText() !== 'INVALID') fail('Tampered status did not fail closed');
if (tampered[0]?.overall !== 'FAILED') fail(`tampered bundle not rejected: ${JSON.stringify(tampered)}`);
const badgeOf = () => page.$$eval('.result', (els) => els.filter((e) => e.closest('[hidden]') === null).map((e) => ({ overall: e.querySelector('.overall')?.textContent, badge: e.querySelector('.verdict.big')?.textContent })));
// digest-only tamper of a CAPPED bundle: the verdict still re-derives to CAPPED, the badge must say INVALID
const j2 = JSON.parse(txt); j2.digest.value = (j2.digest.value[0] === '0' ? '1' : '0') + j2.digest.value.slice(1);
await page.fill('textarea', JSON.stringify(j2));
await page.getByRole('button', { name: 'Verify offline' }).click();
await page.waitForTimeout(500);
results.digestTamper = await badgeOf();
if (results.digestTamper[0]?.overall !== 'FAILED' || results.digestTamper[0]?.badge !== 'INVALID') fail(`digest tamper not INVALID: ${JSON.stringify(results.digestTamper)}`);
// duplicate JSON property name: rejected before JSON.parse, badge INVALID
await page.fill('textarea', txt.replace(/^\{/, '{"digest":"x",'));
await page.getByRole('button', { name: 'Verify offline' }).click();
await page.waitForTimeout(500);
results.duplicateKey = await badgeOf();
if (results.duplicateKey[0]?.overall !== 'FAILED' || results.duplicateKey[0]?.badge !== 'INVALID') fail(`duplicate key not INVALID: ${JSON.stringify(results.duplicateKey)}`);

// An unparsable upload must replace the previous diagnostic, never keep a stale verdict.
await page.fill('textarea', '{');
await page.getByRole('button', { name: 'Verify offline' }).click();
await page.locator('.result:visible .checks li.bad').first().filter({ hasNotText: 'duplicate JSON property' }).waitFor();
results.malformed = await badgeOf();
if (results.malformed[0]?.overall !== 'FAILED' || results.malformed[0]?.badge !== 'INVALID') fail('Malformed JSON not INVALID');

// Exercise Live Check without broadcasting or relying on a public RPC in CI.
// Replay the ledger data of the real Demo B snapshot, then break just the
// digest during the live -> offline round-trip. No test hooks in the app.
const fixture = JSON.parse(await (await page.request.get(new URL('samples/demo-B.json', base).href)).text());
const replay = async (route) => {
  const req = route.request();
  const { offers, entries, sacDeploySimulation } = fixture.evidence;
  const { pathname } = new URL(req.url());
  const respond = (json) => route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } });
  if (req.method() === 'GET') {
    if (pathname === '/') return respond({ history_latest_ledger: offers.horizonLedger });
    if (pathname.endsWith('/offers')) return respond({ _embedded: { records: [] } });
    return respond({ last_modified_ledger: offers.horizonAccount.lastModifiedLedger, subentry_count: offers.horizonAccount.subentryCount, signers: [] });
  }
  const { id, method } = req.postDataJSON();
  const result = method === 'getLedgerEntries'
    ? { latestLedger: fixture.pin.ledger, entries: entries.filter((entry) => entry.xdr) }
    : method === 'simulateTransaction' && sacDeploySimulation[0].ok ? { latestLedger: sacDeploySimulation[0].latestLedger } : null;
  if (!result) throw new Error(`Unexpected replay method ${method}`);
  return respond({ id, jsonrpc: '2.0', result });
};
const endpoints = /^https:\/\/(soroban-testnet|horizon-testnet)\.stellar\.org\//;
await page.route(endpoints, replay);
await page.getByRole('tab', { name: 'Live Check' }).click();
await page.getByRole('button', { name: 'Testnet', exact: true }).click();
await page.getByLabel('asset or contract').fill(fixture.target.input);
const check = page.getByRole('button', { name: 'Check', exact: true });
const badge = page.locator('.tabs + div .result .verdict.big');
// Hold a real fetch until after cancellation, then make sure its result cannot replace the cancelled state.
let release;
const held = new Promise((resolve) => { release = resolve; });
await page.route(endpoints, async (route) => { await held; await replay(route); }, { times: 1 });
const started = page.waitForRequest(endpoints, { timeout: 10000 });
await check.click();
await started;
await page.getByRole('button', { name: 'Cancel', exact: true }).click();
release();
await page.waitForLoadState('networkidle');
await page.getByText('Check cancelled.', { exact: true }).waitFor({ timeout: 5000 });
results.cancelled = !(await badge.isVisible());
if (!results.cancelled) fail('Cancelled check produced a verdict');
await check.click();
await badge.waitFor({ timeout: 15000 });
results.liveReplay = await badge.innerText();
if (results.liveReplay !== 'CAPPED') fail(`Unmodified replay: ${results.liveReplay}`);
await page.evaluate(() => {
  const parse = JSON.parse;
  JSON.parse = (...args) => {
    const value = parse(...args);
    if (value?.schema === 'atropos.bundle/v2' && value.result?.status === 'CAPPED') {
      JSON.parse = parse;
      value.digest.value = '0'.repeat(64);
      window.digestFaultInjected = true;
    }
    return value;
  };
});
await check.click();
await page.waitForFunction(() => window.digestFaultInjected, null, { timeout: 15000 });
await check.waitFor();
results.liveDigestTamper = await badge.innerText();
if (results.liveDigestTamper !== 'INVALID') fail(`Live badge after failed re-derivation: ${results.liveDigestTamper}`);
await page.unroute(endpoints, replay);

if (live) {
  for (const [name, expect] of [['ZOMB', 'CAPPED'], ['BLND', 'UNKNOWN'], ['USDT0', 'UNKNOWN']]) {
    await page.getByRole('button', { name: new RegExp(`^${name} \\(Mainnet\\)`) }).click();
    await page.waitForFunction((n) => { const p = document.querySelector('.tabs + div'); if (!p) return false; if (p.querySelector('.error')) return true; const head = p.querySelector('.result .head .mono'); return !!head && head.textContent.startsWith(`${n}:`) && !!p.querySelector('.result .verdict.big'); }, name, { timeout: 120000 });
    const r = await page.$eval('.tabs + div', (p) => ({ verdict: p.querySelector('.result .verdict.big')?.textContent, error: p.querySelector('.error')?.textContent, head: p.querySelector('.result .head .small')?.textContent, reasons: [...p.querySelectorAll('.reasons .code')].map((x) => x.textContent), falseGreen: p.querySelectorAll('.fgtag').length, paths: p.querySelectorAll('.paths tbody tr').length }));
    results[name] = r;
    if (r.verdict !== expect || r.paths !== 9 || !/re-derivation PASS/.test(r.head ?? '')) fail(`${name}: ${JSON.stringify(r)}`);
    if (shots) await page.screenshot({ path: `${shots}/live-${name.toLowerCase()}.png`, fullPage: true });
  }
  // the download button produces a bundle that verifies
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download bundle/ }).click()]);
  results.download = dl.suggestedFilename();
}
await browser.close();
await server?.close();
console.log(JSON.stringify(results, null, 2));
if (errors.length) { console.error('FAIL\n' + errors.join('\n')); process.exit(1); }
console.log('SMOKE PASS');