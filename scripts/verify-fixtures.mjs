// Offline CLI smoke test: `atropos verify` every fixture bundle (no --online => no network).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const m0 = JSON.parse(readFileSync(new URL('../fixtures/manifest.json', import.meta.url))).fixtures;
const m = Object.fromEntries(Object.entries(m0).map(([k, v]) => [`fixtures/${k}`, v]));
const run = JSON.parse(readFileSync(new URL('../docs/golden-run/demo-run.json', import.meta.url)));
for (const n of ['A', 'B']) m[`docs/golden-run/demo-bundle-${n}.json`] = { expectStatus: run.screens.prediction[n].status };
const bench = JSON.parse(readFileSync(new URL('../bench/testnet/results.json', import.meta.url)));
for (const r of bench.results) m[`bench/testnet/${r.atropos.bundle}`] = { expectStatus: r.atropos.status };
for (const d of ['run-1', 'run-2']) {
  const cr = JSON.parse(readFileSync(new URL(`../docs/ceremony/${d}/ceremony-run.json`, import.meta.url)));
  for (const b of cr.bundles) m[`docs/ceremony/${d}/${b.file}`] = { expectStatus: 'CAPPED' };
}
for (const n of ['mainnet', 'testnet']) {
  const sr = JSON.parse(readFileSync(new URL(`../docs/${n}-scan.json`, import.meta.url)));
  for (const r of sr.rows) if (r.bundle) m[`docs/${r.bundle}`] = { expectStatus: r.status };
}
let fail = 0;
// Web verifier samples must be byte-identical copies of the recorded bundles they claim to be.
const samples = JSON.parse(readFileSync(new URL('../apps/web/public/samples/index.json', import.meta.url))).samples;
for (const smp of samples) smp.files.forEach((f, i) => {
  const same = readFileSync(new URL(`../apps/web/public/samples/${f}`, import.meta.url), 'utf8') === readFileSync(new URL(`../${smp.sources[i]}`, import.meta.url), 'utf8');
  if (!same) fail++;
  console.log(`${same ? 'PASS' : 'FAIL'} web sample ${f} == ${smp.sources[i]}`);
});
for (const name of Object.keys(m)) {
  try {
    const out = execFileSync(process.execPath, ['packages/cli/dist/index.js', 'verify', name, '--json'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const r = JSON.parse(out).offline;
    const ok = r.ok && r.recomputedStatus === m[name].expectStatus;
    if (!ok) fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name.padEnd(46)} ${r.recomputedStatus}`);
  } catch (e) { fail++; console.log(`FAIL ${name} ${e.message.split('\n')[0]}`); }
}
console.log(fail ? `${fail} failed` : `all ${Object.keys(m).length} bundles (fixtures + golden demo + ceremony + scans + bench) verify offline`);
process.exit(fail ? 1 : 0);
