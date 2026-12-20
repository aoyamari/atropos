// Offline CLI smoke test: `atropos verify` every fixture bundle (no --online => no network).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const m = JSON.parse(readFileSync(new URL('../fixtures/manifest.json', import.meta.url))).fixtures;
let fail = 0;
for (const name of Object.keys(m)) {
  try {
    const out = execFileSync(process.execPath, ['packages/cli/dist/index.js', 'verify', `fixtures/${name}`, '--json'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const r = JSON.parse(out).offline;
    const ok = r.ok && r.recomputedStatus === m[name].expectStatus;
    if (!ok) fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name.padEnd(42)} ${r.recomputedStatus}`);
  } catch (e) { fail++; console.log(`FAIL ${name} ${e.message.split('\n')[0]}`); }
}
console.log(fail ? `${fail} failed` : `all ${Object.keys(m).length} fixture bundles verify offline`);
process.exit(fail ? 1 : 0);
