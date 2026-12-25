# Atropos

**Don't trust a locked issuer. Verify every mint path is cut.**

Across [22 testnet scenarios](#benchmark-b0-vs-b1-vs-b2-vs-atropos), Atropos had **0 false greens**: it never called an asset
capped when a mint was then observed. The Horizon baselines had 10 (B0), 6 (B1) and 4 (B2).

Atropos is for people who need to be sure a Stellar asset's supply really cannot be increased, including wallets, DEXs
and listing platforms.

[Watch the demo](https://youtu.be/SOm4WzPMAsc) · [Live verifier](https://atropos-verifier.netlify.app) · [Verify a bundle offline](#reviewer-quick-start)

Atropos checks nine mint paths for Stellar assets and returns a verdict with evidence anyone can re-check.
Locking the issuer alone does not close outstanding sell offers, delegated administration or allowances on a Stellar Asset Contract (SAC).

## For judges

No setup needed. Each of these opens in a browser:

- **[Start here: C21 — verified offline, expect MINTABLE on P9](https://atropos-verifier.netlify.app/#sample=c21).** Scroll to the verified result and inspect P9.
  All three Horizon baselines said “looks capped”. Atropos says `MINTABLE`.
- **Live verifier:** https://atropos-verifier.netlify.app
- **Demo video:** https://youtu.be/SOm4WzPMAsc

**What happened in [C21](bench/testnet/bundles/C21.json).** The issuer approved a spender, then locked.
Atropos reported `MINTABLE` on P9 before the spender used
`transfer_from` to mint without another issuer signature. The [recorded attempts](bench/testnet/results.json) show
the holder balance rising from 0 to 1,000,000 stroops at [ledger 6359799](https://horizon-testnet.stellar.org/transactions/7d24aee859d80be96bff4c22d7a2f46aa274f9eb65c04dc48debe767745be17f).

### Evidence for each criterion

| criterion | weight | where to look |
|---|---|---|
| Working product | 30 | [Live verifier](https://atropos-verifier.netlify.app) · [offline verification commands](#reviewer-quick-start) · [benchmark run with 54 recorded attempts](bench/testnet/results.md) · [two recorded ceremony runs](docs/ceremony/README.md) |
| Innovation | 25 | [Testnet test: an allowance still mints after the issuer is locked](docs/p9-allowance-test.md) · [the nine mint paths](#mint-paths) · [C21 in the verifier](https://atropos-verifier.netlify.app/#sample=c21) |
| Market fit | 25 | [Integration guide for wallets, DEXs and listing platforms](#wallet--dex--listing-platform-integration) · [11-asset mainnet scan](docs/mainnet-scan.md), where at least one Horizon baseline said “looks capped” on 9 assets Atropos did not call `CAPPED` |
| Code quality | 20 | [CI runs](https://github.com/aoyamari/atropos/actions/workflows/ci.yml) · [unit, property and offline bundle tests](#tests) · [threat model](docs/threat-model.md) · [package layout](#layout) |

## Wallet / DEX / Listing Platform Integration

`node packages/cli/dist/index.js check CODE:ISSUER --network mainnet --json` writes a bundle to stdout.
Match `network.name` and `target.input` to the requested asset. Read `result.status` and `result.reasons`,
not just the process exit. This is an excerpt from the [C21 testnet bundle](bench/testnet/bundles/C21.json):

```json
{
  "result": {
    "status": "MINTABLE",
    "integrity": { "ok": true, "errors": [] },
    "exitCode": 10,
    "reasons": [{
      "code": "ISSUER_SAC_ALLOWANCES",
      "path": "P9",
      "detail": "1 live allowance(s) from the issuer, e.g. spender GCUJ…L3EC amount 1000000000 until ledger 6409795: transfer_from(spender, issuer, to) mints new supply"
    }]
  }
}
```

| status | CLI exit | handling |
|---|---|---|
| `CAPPED` | `check` 0 | All modeled paths are closed under the trust assumptions. Show a cap badge only for fresh, validated evidence. |
| `MINTABLE` | `check` 10 | At least one path is open. Show the reason and withhold the badge. |
| `UNKNOWN` | `check` 20 | Unresolved path or incomplete evidence. Withhold the badge and request review or a fresh check. |
| `INVALID` | `verify` 2 (mismatch) | Reject the evidence. This is an integration state, not a fourth supply verdict. |

**Verified, but not proven capped.** In [C03](bench/testnet/bundles/C03.json), the bundle verifies and the supply verdict is `UNKNOWN`. P1–P7 are closed, P8 is not applicable, and P9 is unresolved. The available event history cannot rule out an allowance granted before the issuer locked. See `result.reasons` (`UNVERIFIABLE_SAC_ALLOWANCES`) and `result.paths`. A wallet should withhold the fixed-supply badge.

**Same P1–P8, different P9.** These three bundles are for different testnet assets. In each one, P1–P7 are closed and
P8 is not applicable. Only the P9 state differs, and it decides the verdict:

| bundle | P9 | verdict | open it |
|---|---|---|---|
| C21 | open | `MINTABLE` | [C21 preset](https://atropos-verifier.netlify.app/#sample=c21) |
| C03 | unknown | `UNKNOWN` | [C03 bundle](bench/testnet/bundles/C03.json) |
| Ceremony | closed | `CAPPED` | [Ceremony preset](https://atropos-verifier.netlify.app/#sample=ceremony) |

C03 has no preset. Open its JSON, copy it into the Offline Bundle Verifier, then choose **Verify offline**.

For a supplied bundle, run `verify <file> --json`. Exit 0 means the bundle verifies, **not** that it is capped;
use `offline.recomputedStatus`. With `--online`, exit 2 can also mean the live verdict changed. Exit 1 from either
command means an error: do not display a cap claim. A valid digest does not establish freshness or RPC authenticity.

Contract administration keeps P8 unresolved. The overall verdict is UNKNOWN unless another mint path is demonstrably open.
For example, BLND is `UNKNOWN`, while USDC has active signers and is `MINTABLE`. Atropos does not audit WASM.

## Mint paths

| id | path |
|---|---|
| P1 | classic issuer signing: master + ed25519 + signed-payload signers vs MED/HIGH (required weight = max(threshold, 1)) |
| P2 | pre-auth-tx signers (issuer or G admin) |
| P3 | hash(x) signers (issuer or G admin) |
| P4 | SAC Admin account, read from instance storage `Vec[Symbol("Admin")]` |
| P5 | SAC instance state: live / archived / never-deployed (proven by a read-only deploy simulation) |
| P6 | open classic sell offers of the asset by its issuer (they mint on fill, even after the issuer is locked) |
| P7 | merged / non-existent issuer (re-creatable by its key holder) |
| P8 | contract admin, or a non-SAC token contract |
| P9 | SAC allowances granted by the issuer: `transfer_from(spender, issuer, to)` mints. To rule them out, prove no deployment, lock before deployment, expiry of all possible allowances, or complete event coverage with no live allowances. |
| P0 | not a mint path: evidence integrity (observation/simulation after the pin, duplicate keys or roles, XDR ≠ key, …) → `UNKNOWN / EVIDENCE_INCOMPLETE` |

`pin.ledger` is the maximum ledger across sequential evidence groups, not an atomic snapshot. In 4 of 61 recorded
bundles some entries were observed one ledger earlier. See the [trust assumptions and P6/P9 rules](docs/threat-model.md).

## Reviewer quick start

Requires Node.js 22 or later.

```sh
git clone https://github.com/aoyamari/atropos.git
cd atropos
npm ci && npm run build
npm run atropos -- verify bench/testnet/bundles/C21.json --json # offline: MINTABLE, verify exit 0
npm run atropos -- verify docs/golden-run/demo-bundle-B.json    # offline, no network: CAPPED, digest OK
npm run atropos -- demo --network testnet                       # ~45 s live demo (sends testnet transactions)
```

`verify`, `check` and `scan` are read-only. **`demo`, `ceremony` and `bench` send real testnet transactions** with
ephemeral in-memory keys and one Friendbot funding per run (HTTP retries possible); they never touch mainnet.

## Usage

```sh
npm run atropos -- check BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY --out blnd.json
npm run atropos -- check <C...> --network testnet --json
npm run atropos -- verify blnd.json            # offline: re-derive verdict + digest from the XDR in the bundle
npm run atropos -- verify blnd.json --online   # re-fetch the same keys now and show what changed
```

These checks are read-only: `getLedgerEntries` and `simulateTransaction` on Soroban RPC (mainnet:
`mainnet.sorobanrpc.com` + `rpc.lightsail.network`: every entry needs both sources, byte-identical including `lastModifiedLedgerSeq`, no silent fallback to one RPC), `getEvents` for approve events, Horizon `GET` for the
offer list (counted only if complete, at least as fresh as the RPC issuer observation, and the issuer view is unchanged before and after paging).

## Ceremony: a fixed supply that is CAPPED at once

```sh
npm run atropos -- ceremony --network testnet [--code ATRC] [--supply 1000000] [--deploy-sac-after-lock] [--out-dir DIR]
npm run atropos -- check CODE:ISSUER --network testnet --lock-tx <hash> --deploy-tx <hash>
```

Issue the supply, check for clear flags and no subentries, then **lock the issuer before any SAC exists**.
The first check returns `CAPPED`. After a third party deploys the SAC, a plain check returns `UNKNOWN` on P9.
Recording both transactions establishes that the lock preceded deployment and restores `CAPPED` in this example.
Fee-bump envelopes are rejected. The [ceremony](docs/ceremony/README.md) saves a public checkpoint and, with `--deploy-sac-after-lock`, separately
tests issuer-signed `mint` and `approve`. Each rejection needs a matching hash, ledger, `FAILED` status and
authorization diagnostic. Missing evidence is `INCONCLUSIVE`, not a pass.

## Scan: reproducible mainnet / testnet report

```sh
npm run atropos -- scan --network mainnet     # list: scan/mainnet.json -> docs/mainnet-scan.{md,json} + docs/scan-bundles/mainnet/
npm run atropos -- scan --network testnet     # golden demo + ceremony assets, plain and with lock/deploy tx
```

- **2026-12-21 UTC · [11-asset mainnet scan](docs/mainnet-scan.md).** The fixed [input list](scan/mainnet.json)
  includes two XLD issuers. The [report](docs/mainnet-scan.json) records 2 `CAPPED`, 3 `MINTABLE`, 6 `UNKNOWN`.
  At least one Horizon baseline said “looks capped” on 9 assets Atropos did not call `CAPPED`. No mainnet mint was attempted.
- **2026-12-20 UTC · [Day-1 SAC probe](docs/day1-tests.md)** (recorded in commit `38f7e25`). The first 2,000
  Horizon `/assets` records in ascending order **per network** yielded [mainnet](evidence/uji-a-mainnet.json):
  3 live, 36 archived, 1,961 absent; [testnet](evidence/uji-a-testnet.json): 10 live, 112 archived, 1,878 absent.
  These are SAC instance lookups, not issuer-lock counts or cap verdicts. Neither sample estimates network prevalence.

## Web verifier

`apps/web` (Vite + React + TypeScript) imports `@atropos/core` and `@atropos/fetch` directly: the browser calls
`mainnet.sorobanrpc.com`, `rpc.lightsail.network`, `soroban-testnet.stellar.org` and Horizon (all CORS-open). Two modes:
**Live Check** (`CODE:ISSUER` or `C…`, mainnet/testnet: verdict, P1–P9, Horizon-only B0/B1/B2 vs Atropos, bundle download)
and **Offline Bundle Verifier** (drop/paste a bundle: schema, JCS SHA-256 digest, verdict re-derived with zero network
requests). 1-click presets: BLND, USDT0, ZOMB, and the samples Demo A vs B, C21 P9 allowance trap, ceremony
(`apps/web/public/samples/`, byte-identical to the recorded bundles). Strict CSP in `apps/web/public/_headers`.

```sh
npm run build                                       # also builds apps/web/dist
node apps/web/scripts/smoke.mjs --ci                # built site, local replay, no public RPC required; Chrome or CHROME_PATH
npm run preview -w @atropos/web                     # http://localhost:4317
node apps/web/scripts/smoke.mjs http://localhost:4317/ --live   # headless check (needs Chrome; CHROME_PATH)
```

## Demo: two locked issuers, only one is capped (prediction first)

```sh
npm run atropos -- demo --network testnet          # ~45 s, ephemeral keys, 1 Friendbot call
npm run atropos -- demo --network local            # stellar/quickstart on localhost:8000 (ATROPOS_LOCAL_URL to override)
```

Four screens: (1) Horizon shows Asset A and Asset B identical and LOCKED; (2) `atropos check` runs **first** and predicts
A = `MINTABLE (SAC_ADMIN_ACCOUNT)`, B = `CAPPED`, writing both bundles (they re-verify offline); (3) on-chain, dave mints A
because `SAC_A.Admin = dave`; (4) dave deploys SAC_B (anyone can), its Admin is the locked issuerB, and two mints are
rejected on-chain, one signed by issuerB's own key. The demo passes only if both predictions match the chain.
B has no SAC at check time on purpose: a live SAC whose issuer was locked minutes ago cannot be proven allowance-free (P9).
A recorded run lives in `docs/golden-run/` (re-recorded after the audit; mint on A: tx `e9ef5c6e4197b93a6ea04115ce69705748a1fda77e325e383a8e4c9836f80049`).
`--network local` is implemented but has not been exercised yet against a running quickstart.

## Benchmark: B0 vs B1 vs B2 vs Atropos

`npm run atropos -- bench testnet` compares four checkers across **22 test scenarios**. C03 and C16 share the same
base configuration but exercise different attempts. The [recorded run](bench/testnet/results.md) includes **54 attempts**:
31 on-ledger, 21 rejected at submission, 2 simulation only (C22, revoked and expired allowances).
`NO_MINT_OBSERVED` describes the tested attempts, not proof that no mint is possible. `INCONCLUSIVE` is not a rejection.

The `correct` count is lower because Atropos returned `UNKNOWN` in 12 scenarios where no mint path was proven open and at least one remained unresolved. A higher `correct` count does not mean the baselines were safer. In this suite, a false green means a checker called an asset capped and a mint was then observed. Atropos had none.

| checker | correct | **false green** | false red | abstained — mint observed | abstained — no mint observed | inconclusive | definitive coverage |
|---|---|---|---|---|---|---|---|
| B0 Naive Horizon | 11 | **10** | 1 | 0 | 0 | 0 | 100% |
| B1 Strict Horizon | 16 | **6** | 0 | 0 | 0 | 0 | 100% |
| B2 Horizon+ (B1 + sell offers, missing issuer ≠ burned) | 18 | **4** | 0 | 0 | 0 | 0 | 100% |
| Atropos | 10 | **0** | 0 | 4 | 8 | 0 | 45.45% |

**0 false CAPPED; definitive coverage 45.45% (10/22)**: 2 `CAPPED`, 8 `MINTABLE`. The other 12 were `UNKNOWN`,
including four where a mint was observed. These are abstentions, not detections. The suite tests specific paths,
not accuracy on real-world assets. B2 missed three SAC admin cases and the C21 allowance.

The bench gate (exit 0) requires: no errors, no inconclusive truth, every bundle verifying offline, truth and Atropos
verdict equal to each case's expectation, and 0 Atropos false greens.

## Layout

- `packages/core`: pure, no network. `weights.ts`, `paths.ts`, `classify.ts`, `evidence.ts` (XDR → facts), `bundle.ts` (`atropos.bundle/v2`: runtime schema validation, JCS, SHA-256).
- `packages/fetch`: Horizon + multi-RPC adapter with retry and ledger pinning.
- `packages/lab`: testnet/local transaction helpers, `demo`, `ceremony`, `scan`, and the benchmark harness (`src/bench/`). Writes only with ephemeral in-memory keys.
- `packages/cli`: the `atropos` command (`check`, `verify`, `ceremony`, `scan`, `demo`, `bench`).
- `apps/web`: the static web verifier.
- `scan/`: asset lists for `atropos scan`; reports in `docs/{mainnet,testnet}-scan.{md,json}`, bundles in `docs/scan-bundles/`.
- `docs/ceremony/`: two recorded `atropos ceremony` runs.
- `bench/testnet/`: benchmark results (`results.md`, `results.json`, one evidence bundle per case).
- `docs/golden-run/`: one recorded `atropos demo` run (tx hashes + bundles), verifiable offline.
- `fixtures/`: real read-only snapshots (mainnet + testnet scenarios); `fixtures/manifest.json` holds expected verdicts.
- `docs/day1-tests.md`: Protocol 30 tests (archived SAC behaviour, C16 lock) with tx hashes. Raw data in `evidence/`.
- `docs/p9-allowance-test.md`: the live allowance-after-lock test. `docs/threat-model.md`: trust assumptions, P6/P9 rules, integrity rules.

## Tests

`npm run ci` = build, lint, typecheck, unit + property tests (100% offline, `fetch` is blocked), and offline `verify` of every fixture, golden-run, ceremony, scan and benchmark bundle; `build` includes the web app.
The property test checks `CAPPED ⇔ every mint path provably shut` (P1–P9, integrity) against an independent oracle.
Regression tests cover the pin-ledger TTL boundary (C03), the deploy-simulation window (C18), Horizon offer freshness,
schema tampering, and the event-scan cursor.

License: MIT
