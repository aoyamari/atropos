# `atropos ceremony`: testnet runs

A fixed-supply asset that is `CAPPED` the moment it is locked. The order is what matters: **lock the issuer before any
SAC exists**. See `docs/threat-model.md`, section "Ceremony", for the offline rules.

```sh
node packages/cli/dist/index.js ceremony --network testnet --deploy-sac-after-lock --out-dir docs/ceremony/run-N
node packages/cli/dist/index.js verify docs/ceremony/run-N/ceremony-bundle-after-deploy.json [--online]
```

Each run: 1 Friendbot call, ephemeral in-memory keys, nothing secret on disk. Output per run:
`ceremony-bundle.json` (right after the lock, SAC absent), `ceremony-bundle-after-deploy.json` (SAC deployed by a
stranger after the lock, lock + deploy tx recorded), `ceremony-run.json` (public keys, tx hashes, results),
`ceremony-transcript.txt`.

| run | asset | lock tx (ledger) | SAC deploy (ledger) | mint / approve by issuer key | plain check after deploy | ceremony bundle | after-deploy bundle | time |
|---|---|---|---|---|---|---|---|---|
| run-1 | `ATRC:GD7HT45D…WASZ` | `c84af3b1…ec90` (6358874) | `198db7d0…3796` (6358876) | rejected / rejected | UNKNOWN (UNVERIFIABLE_SAC_ALLOWANCES) | CAPPED, verify PASS | CAPPED, verify PASS | 39.5 s |
| run-2 | `ATRC:GDS43OIE…JNFR` | `d59a5432…b102` (6358883) | `c1a30eb5…6888` (6358885) | rejected / rejected | UNKNOWN (UNVERIFIABLE_SAC_ALLOWANCES) | CAPPED, verify PASS | CAPPED, verify PASS | 41.0 s |

`verify --online` on run-2's after-deploy bundle: SAME VERDICT (CAPPED -> CAPPED), no ledger entry changed.
`verify --online` on run-1's pre-deploy bundle: VERDICT CHANGED to UNKNOWN, `sac_instance: created`. That is correct:
that bundle only holds the lock tx, and a SAC appeared after it. Re-checking with `--lock-tx` and `--deploy-tx` gives
CAPPED again.
