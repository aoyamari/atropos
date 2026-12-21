# Atropos

**Don't trust a locked issuer. Verify every mint path is cut.**

Atropos is a verifiable supply-cap verifier for Stellar assets in the Soroban SAC era. "The issuer is locked" is not enough:
a Stellar Asset Contract (SAC) has its own Admin, an issuer can leave sell offers that mint on fill, a merged issuer can be
re-created, pre-auth / hash(x) signers authorize things you cannot see, and an allowance the issuer granted on its SAC
keeps minting after the lock (measured on testnet: `docs/p9-allowance-test.md`). Atropos checks every mint path (P1–P9) and
returns one of three verdicts, with an **evidence bundle** anyone can re-check.

**Web verifier (static, no backend): https://atropos-verifier.netlify.app**: live check from public RPCs, or drop a
bundle to re-derive its verdict offline in the browser.

It is not a generic risk scanner and it does not audit contract code. An evidence bundle is raw ledger XDR pinned to a
ledger, canonicalized with RFC 8785 (JCS) and hashed with SHA-256. It is evidence you can re-derive, not a cryptographic proof.

## Verdicts

| status | exit | meaning |
|---|---|---|
| `CAPPED` | 0 | every mint path is provably closed at the pinned ledger |
| `MINTABLE` | 10 | at least one mint path is open |
| `UNKNOWN` | 20 | nothing provably open, but something cannot be proven closed (e.g. contract admin, SAC allowances), or the evidence fails an integrity check |

Reasons: `ACTIVE_SIGNERS`, `PREAUTH_OR_HASHX_SIGNER`, `SAC_ADMIN_ACCOUNT`, `DELEGATED_CONTRACT`, `NONEXISTENT_ADMIN_CONTRACT`,
`NONEXISTENT_ADMIN_ACCOUNT`, `OPEN_ISSUER_OFFERS`, `MERGED_ISSUER`, `ARCHIVED_OR_UNVERIFIABLE_SAC`, `ISSUER_SAC_ALLOWANCES`,
`UNVERIFIABLE_SAC_ALLOWANCES`, `EVIDENCE_INCOMPLETE`.

A SAC whose Admin is a contract is always `UNKNOWN / DELEGATED_CONTRACT`: that is delegated issuance by design
(BLND, USDT0), not a finding. There is no path from "contract admin" to `CAPPED`.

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
| P9 | SAC allowances granted by the issuer: `transfer_from(spender, issuer, to)` mints. Temporary storage, not enumerable: closed only if the SAC was never deployed, every possible allowance has expired (`pin > lastModifiedLedgerSeq + maxEntryTTL - 1`, issuer `lastModifiedLedgerSeq`), or approve events cover the whole window; otherwise `UNKNOWN` |
| P0 | not a mint path: evidence integrity (observation/simulation after the pin, duplicate keys or roles, XDR ≠ key, …) → `UNKNOWN / EVIDENCE_INCOMPLETE` |

Trust assumptions and the exact P6/P9 rules are in `docs/threat-model.md`.

## Reviewer quick start (Node >= 22)

```sh
git clone <repo-url> atropos
cd atropos
npm ci && npm run build
npm run atropos -- verify docs/golden-run/demo-bundle-B.json    # offline, no network: CAPPED, digest OK
npm run atropos -- demo --network testnet                       # ~45 s live demo (sends testnet transactions)
```

`verify`, `check` and `scan` are read-only. **`demo`, `ceremony` and `bench` send real testnet transactions** with
ephemeral in-memory keys funded by one Friendbot call per run; they never touch mainnet.

## Usage

```sh
npm run atropos -- check BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY --out blnd.json
npm run atropos -- check <C...> --network testnet --json
npm run atropos -- verify blnd.json            # offline: re-derive verdict + digest from the XDR in the bundle
npm run atropos -- verify blnd.json --online   # re-fetch the same keys now and show what changed
```

All network calls are read-only: `getLedgerEntries` and `simulateTransaction` on Soroban RPC (mainnet:
`mainnet.sorobanrpc.com` + `rpc.lightsail.network`: every entry needs both sources, byte-identical including `lastModifiedLedgerSeq`, no silent fallback to one RPC), `getEvents` for approve events, Horizon `GET` for the
offer list (counted only if complete, as fresh as the RPC snapshot, and the issuer view is unchanged before and after paging).

## Ceremony: a fixed supply that is CAPPED at once

```sh
npm run atropos -- ceremony --network testnet [--code ATRC] [--supply 1000000] [--deploy-sac-after-lock] [--out-dir DIR]
npm run atropos -- check CODE:ISSUER --network testnet --lock-tx <hash> --deploy-tx <hash>
```

Issue the supply, preflight on RPC (issuer flags clear, no subentries so no offers or extra signers, no SAC), then **lock the
issuer before any SAC exists**. `check` right after is `CAPPED`: no SAC means no allowance (P9) and the deploy simulation
proves "never deployed" (P5). With `--deploy-sac-after-lock`, a stranger deploys the SAC; its Admin is the locked issuer,
`SAC.mint` and `SAC.approve(from = issuer)` signed with the issuer's own key are rejected on-chain, a plain `check` says
`UNKNOWN (UNVERIFIABLE_SAC_ALLOWANCES)`, and a `check` that records the lock tx and the deploy tx (`evidence.ceremonyTxs`)
says `CAPPED`: the tx meta shows the issuer locked at ledger L and the SAC instance created at D > L, re-checked offline
(hash, success, ledger-entry changes). Two consecutive testnet passes: `docs/ceremony/` (~40 s each, 1 Friendbot call).

## Scan: reproducible mainnet / testnet report

```sh
npm run atropos -- scan --network mainnet     # list: scan/mainnet.json -> docs/mainnet-scan.{md,json} + docs/scan-bundles/mainnet/
npm run atropos -- scan --network testnet     # golden demo + ceremony assets, plain and with lock/deploy tx
```

Mainnet entries need both RPCs as sources and must be byte-identical on both (including `lastModifiedLedgerSeq`). Last run (`docs/mainnet-scan.md`), 11 assets: `CAPPED` ZOMB, yQBTC;
`MINTABLE` XLD (largest issuer is merged: re-creatable, not burned), USDC, EURC; `UNKNOWN` BLND, USDT0, BLNT, XLD (TXLD
issuer) (contract admin: programmable issuance by design, not a bug), AQUA (P9), ZYW (archived SAC). Atropos
**differs from Horizon-only** on 9 of the 11 (a Horizon-only checker says "looks capped", Atropos does not say `CAPPED`).
This is a difference, not a measured false green: no mint is attempted on mainnet, so there is no mint ground truth there.
"False green" is only used for the testnet benchmark below, where the truth comes from real mint attempts.

## Web verifier

`apps/web` (Vite + React + TypeScript) imports `@atropos/core` and `@atropos/fetch` directly: the browser calls
`mainnet.sorobanrpc.com`, `rpc.lightsail.network`, `soroban-testnet.stellar.org` and Horizon (all CORS-open). Two modes:
**Live Check** (`CODE:ISSUER` or `C…`, mainnet/testnet: verdict, P1–P9, Horizon-only B0/B1/B2 vs Atropos, bundle download)
and **Offline Bundle Verifier** (drop/paste a bundle: schema, JCS SHA-256 digest, verdict re-derived with zero network
requests). 1-click presets: BLND, USDT0, ZOMB, and the samples Demo A vs B, C21 P9 allowance trap, ceremony
(`apps/web/public/samples/`, byte-identical to the recorded bundles). Strict CSP in `apps/web/public/_headers`.

```sh
npm run build                                       # also builds apps/web/dist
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

`npm run atropos -- bench testnet` builds 22 real issuer configurations on testnet, runs four checkers on the same state,
then decides the truth with real on-chain mint attempts by an attacker holding every key of the case. Truth is
`MINT_OBSERVED`, `NO_MINT_OBSERVED` (every attempt definitively refused by the network/host) or `INCONCLUSIVE` (any
other failure; never counted as "no mint"). Last recorded run (`bench/testnet/results.md`), gate PASS:

| checker | correct | **false green** | false red | yellow, minted (caught) | yellow, not minted (conservative) | inconclusive | definitive coverage |
|---|---|---|---|---|---|---|---|
| B0 Naive Horizon | 11 | **10** | 1 | 0 | 0 | 0 | 100% |
| B1 Strict Horizon | 16 | **6** | 0 | 0 | 0 | 0 | 100% |
| B2 Horizon+ (B1 + sell offers, missing issuer ≠ burned) | 18 | **4** | 0 | 0 | 0 | 0 | 100% |
| Atropos | 10 | **0** | 0 | 4 | 8 | 0 | 45.5% |

**0 false green across 22 adversarial configs.** That is not 100% accuracy: Atropos gives a definitive answer on
45.5% of them and says `UNKNOWN` on the rest (4 of those did mint, 8 did not). B2's remaining false greens are SAC
paths Horizon cannot see: a G or contract admin, an admin address with no account, an outstanding allowance (C21).
Without C17 (merged issuer, where B0/B1 call a missing account burned): B0 9, B1 5, B2 4, Atropos 0 false greens.
The configurations are built to probe each path; they measure path coverage, not accuracy on real-world assets.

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
