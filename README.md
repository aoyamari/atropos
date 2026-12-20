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

## Layout

- `packages/core`: pure, no network. `weights.ts`, `paths.ts`, `classify.ts`, `evidence.ts` (XDR → facts), `bundle.ts` (`atropos.bundle/v1`, JCS, SHA-256).
- `packages/fetch`: Horizon + multi-RPC adapter with retry and ledger pinning.
- `packages/cli`: the `atropos` command.
- `fixtures/`: real read-only snapshots (mainnet + testnet scenarios); `fixtures/manifest.json` holds expected verdicts.
- `docs/day1-tests.md`: Protocol 30 tests (archived SAC behaviour, C16 lock) with tx hashes. Raw data in `evidence/`.

## Tests

`npm run ci` = build, lint, typecheck, unit + property tests (100% offline, `fetch` is blocked), and offline `verify` of every fixture.
The property test checks `CAPPED ⇔ every mint path provably shut` against an independent oracle.

License: MIT
