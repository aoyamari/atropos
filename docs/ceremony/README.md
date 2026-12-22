# `atropos ceremony`: testnet runs

A fixed-supply asset that is `CAPPED` the moment it is locked. The order is what matters: **lock the issuer before any
SAC exists**. See the [threat model](../threat-model.md) for the offline rules. Lock and deployment evidence
must use successful, non-fee-bump transactions.

```sh
npm run atropos -- ceremony --network testnet --deploy-sac-after-lock --out-dir docs/ceremony/run-N   # sends testnet txs
npm run atropos -- verify docs/ceremony/run-N/ceremony-bundle-after-deploy.json                       # offline
```

Use a fresh output directory. Each run uses one Friendbot funding (HTTP retries possible) and ephemeral in-memory keys. `ceremony-checkpoint.json` is reserved before funding and updated before and after lock. The treasury must match the requested supply before and after locking, even without optional deployment. Output for the command above:
`ceremony-bundle.json` (right after the lock, SAC absent), `ceremony-bundle-after-deploy.json` (SAC deployed by a
stranger after the lock, lock + deploy tx recorded), `ceremony-run.json` (public keys, tx hashes, results),
`ceremony-transcript.txt`.

## Post-deploy checks

Keep the public checkpoint if a run stops early. It records progress, not a successful ceremony, and contains no
signing keys. Each probe requires a single issuer authorization for the exact SAC invocation. The SDK verifies the local signature, and the assembled transaction must retain that signed entry. Missing or mismatched authorization stops the probe before submission. For both issuer-signed `SAC.mint` and `SAC.approve(from = issuer)`, an authorization rejection
requires a matching transaction hash, a ledger number, final RPC status `FAILED` and an `Auth, InvalidAction`
diagnostic from that receipt. A simulation error, submission rejection or incomplete receipt is `INCONCLUSIVE`,
not a pass. A successful mint or approval fails the test.

## Historical runs (2026-12-21 UTC)

[Run 1](run-1/ceremony-run.json) and [run 2](run-2/ceremony-run.json) recorded hashes, ledgers and error text,
but not explicit final RPC statuses and typed receipt diagnostics. The table preserves the original labels;
those records alone are `INCONCLUSIVE` under the stricter post-deploy rule. Bundle verification is independent.

| run | asset | lock tx (ledger) | SAC deploy (ledger) | mint / approve (original labels) | plain check after deploy | ceremony bundle | after-deploy bundle | time |
|---|---|---|---|---|---|---|---|---|
| run-1 | `ATRC:GDR3D6II…ZFMV` | `fddd9db6…d4fc` (6359753) | `e370eee1…d9f3` (6359755) | rejected / rejected | UNKNOWN (UNVERIFIABLE_SAC_ALLOWANCES) | CAPPED, verify PASS | CAPPED, verify PASS | 43.5 s |
| run-2 | `ATRC:GBIHFCYY…I63X` | `4f118e44…7833` (6359762) | `39876dda…3b38` (6359764) | rejected / rejected | UNKNOWN (UNVERIFIABLE_SAC_ALLOWANCES) | CAPPED, verify PASS | CAPPED, verify PASS | 42.9 s |

## Offline vs online verification, and RPC retention

- `atropos verify <bundle>` (offline) needs nothing but the bundle: it re-checks the schema, the JCS SHA-256 digest,
  every ledger entry, the ceremony tx hashes (envelope + network passphrase) and the cross-checks of result and meta
  against their envelope, then re-derives the verdict. **It keeps working forever**, including after the RPC has
  dropped the transactions.
- `atropos verify <bundle> --online` re-fetches the same ledger keys **and the same ceremony transactions by hash**.
  Public RPCs keep transactions for about 7 days (~120,960 ledgers). After that window `--online` fails with
  "not available as SUCCESS on any RPC": that is a retention limit of the RPC, not a problem with the bundle, and the
  offline verdict is unaffected. Use a full-history RPC or Horizon (`/transactions/<hash>`) to re-check the tx later.
- A bundle made right after the lock (`ceremony-bundle.json`) changes to `UNKNOWN` under `--online` once someone
  deploys the SAC: correct, since that bundle only holds the lock tx. `check --lock-tx … --deploy-tx …` gives CAPPED again.
