# `atropos ceremony`: testnet runs

A fixed-supply asset that is `CAPPED` the moment it is locked. The order is what matters: **lock the issuer before any
SAC exists**. See `docs/threat-model.md`, section "Ceremony", for the offline rules and what stays trusted.

```sh
npm run atropos -- ceremony --network testnet --deploy-sac-after-lock --out-dir docs/ceremony/run-N   # sends testnet txs
npm run atropos -- verify docs/ceremony/run-N/ceremony-bundle-after-deploy.json                       # offline
```

Each run: 1 Friendbot call, ephemeral in-memory keys, nothing secret on disk. Output per run:
`ceremony-bundle.json` (right after the lock, SAC absent), `ceremony-bundle-after-deploy.json` (SAC deployed by a
stranger after the lock, lock + deploy tx recorded), `ceremony-run.json` (public keys, tx hashes, results),
`ceremony-transcript.txt`.

Recorded 2026-12-21 after the pre-release audit fixes (bound simulations, tx meta bound to its envelope), two
consecutive passes:

| run | asset | lock tx (ledger) | SAC deploy (ledger) | mint / approve by issuer key | plain check after deploy | ceremony bundle | after-deploy bundle | time |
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
