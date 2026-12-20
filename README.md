# Atropos

**Don't trust a locked issuer. Verify every mint path is cut.**

Atropos is a verifiable supply-cap verifier for Stellar assets in the Soroban SAC era. "The issuer is locked" is not enough:
a Stellar Asset Contract (SAC) has its own Admin, an issuer can leave sell offers that mint on fill, a merged issuer can be
re-created, and pre-auth / hash(x) signers authorize things you cannot see. Atropos checks every mint path (P1–P8) and
returns one of three verdicts, with an **evidence bundle** anyone can re-check.

It is not a generic risk scanner and it does not audit contract code. An evidence bundle is raw ledger XDR pinned to a
ledger, canonicalized with RFC 8785 (JCS) and hashed with SHA-256. It is evidence you can re-derive, not a cryptographic proof.

## Verdicts

| status | exit | meaning |
|---|---|---|
| `CAPPED` | 0 | every mint path is provably closed at the pinned ledger |
| `MINTABLE` | 10 | at least one mint path is open |
| `UNKNOWN` | 20 | nothing provably open, but something cannot be proven closed (e.g. contract admin) |

Reasons: `ACTIVE_SIGNERS`, `PREAUTH_OR_HASHX_SIGNER`, `SAC_ADMIN_ACCOUNT`, `DELEGATED_CONTRACT`, `NONEXISTENT_ADMIN_CONTRACT`,
`NONEXISTENT_ADMIN_ACCOUNT`, `OPEN_ISSUER_OFFERS`, `MERGED_ISSUER`, `ARCHIVED_OR_UNVERIFIABLE_SAC`, `EVIDENCE_INCOMPLETE`.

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

## Usage

```sh
npm ci && npm run build
npx atropos check BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY --out blnd.json
npx atropos check <C...> --network testnet --json
npx atropos verify blnd.json            # offline: re-derive verdict + digest from the XDR in the bundle
npx atropos verify blnd.json --online   # re-fetch the same keys now and show what changed
```

All network calls are read-only: `getLedgerEntries` and `simulateTransaction` on Soroban RPC (mainnet:
`mainnet.sorobanrpc.com` + `rpc.lightsail.network`, results must be byte-identical), Horizon `GET` for the offer list.

## Demo: two locked issuers, only one is capped

```sh
npx atropos demo --network testnet          # ~40 s, ephemeral keys, 1 Friendbot call
npx atropos demo --network local            # stellar/quickstart on localhost:8000 (ATROPOS_LOCAL_URL to override)
```

Four screens: (1) Horizon shows Asset A and Asset B identical and LOCKED; (2) dave mints A on-chain because
`SAC_A.Admin = dave`; (3) the same call on B is rejected on-chain, even when signed with issuerB's own key;
(4) `atropos check` says A = `MINTABLE (SAC_ADMIN_ACCOUNT)`, B = `CAPPED`, and both bundles re-verify offline.
A recorded run lives in `docs/golden-run/` (mint on A: tx `59fd50693c3334a61c7a8b048aaee9f8f10316b3120da5c1885c455862389aff`).
`--network local` is implemented but has not been exercised yet against a running quickstart.

## Benchmark: B0 naive vs B1 strict Horizon vs Atropos

`npx atropos bench testnet` builds 20 real issuer configurations on testnet, runs the three checkers on the same
state, then decides the truth with real on-chain mint attempts. Last recorded run (`bench/testnet/results.md`):

| checker | correct | **false green** | false red | yellow, minted (caught) | yellow, not minted (conservative) |
|---|---|---|---|---|---|
| B0 Naive Horizon | 10 | **9** | 1 | 0 | 0 |
| B1 Strict Horizon | 15 | **5** | 0 | 0 | 0 |
| Atropos | 13 | **0** | 0 | 4 | 3 |

False green = said capped, but a real mint succeeded. Atropos never answered green on a mintable asset; its price is
3 conservative UNKNOWNs (contract admins that happen not to authorize).
B0/B1 treat a missing issuer account as burned; without that heuristic each loses one false green (C17).

## Layout

- `packages/core`: pure, no network. `weights.ts`, `paths.ts`, `classify.ts`, `evidence.ts` (XDR → facts), `bundle.ts` (`atropos.bundle/v1`, JCS, SHA-256).
- `packages/fetch`: Horizon + multi-RPC adapter with retry and ledger pinning.
- `packages/lab`: testnet/local transaction helpers, `demo`, and the benchmark harness (`src/bench/`). Writes only with ephemeral in-memory keys.
- `packages/cli`: the `atropos` command.
- `bench/testnet/`: benchmark results (`results.md`, `results.json`, one evidence bundle per case).
- `docs/golden-run/`: one recorded `atropos demo` run (tx hashes + bundles), verifiable offline.
- `fixtures/`: real read-only snapshots (mainnet + testnet scenarios); `fixtures/manifest.json` holds expected verdicts.
- `docs/day1-tests.md`: Protocol 30 tests (archived SAC behaviour, C16 lock) with tx hashes. Raw data in `evidence/`.

## Tests

`npm run ci` = build, lint, typecheck, unit + property tests (100% offline, `fetch` is blocked), and offline `verify` of every fixture, golden-run and benchmark bundle.
The property test checks `CAPPED ⇔ every mint path provably shut` against an independent oracle.

License: MIT
