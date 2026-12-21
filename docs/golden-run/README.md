# Golden run

One real `atropos demo --network testnet --keep --out-dir docs/golden-run` run, recorded 2026-12-21: run #1 of
3 consecutive passes (48.5 s, 48.7 s and 44.0 s; each printed `DEMO PASS — predictions matched the chain 2/2`).

The demo is **prediction-first**: `atropos check` runs and its bundles are written BEFORE any mint attempt, and then
the chain is asked.

1. Horizon: A and B are identical and LOCKED (master 0, thresholds 0, no signers).
2. `atropos check` (pin ledger 6358406): A = `MINTABLE (SAC_ADMIN_ACCOUNT, UNVERIFIABLE_SAC_ALLOWANCES)`, B = `CAPPED`
   (no SAC; never-deployed proven by a read-only deploy simulation). Both bundles verify offline.
3. A on-chain: dave mints 0.1 ATRA, tx `cb40cb329519509af9e403587b9a5279fa5bb43cfcd99b728dcee40cb2a40996`.
   Prediction MINTABLE matches MINT_OBSERVED.
4. B on-chain: dave deploys SAC_B (permissionless), tx `956dd7ea77678ca1d43d8c4a6527531da493a597f7bcb0497f042e6498d9cec7`.
   SAC_B.Admin = issuerB (locked). Two mints are rejected on-chain with `HostError: Error(Auth, InvalidAction)`: one
   signed by dave (tx `4a862a2a0ca55981fda07124bb469ead1af505b48cc7bd8103d9fb5d41d3c7b9`), one signed by issuerB's own key (tx `46c81592cb79d3cf1c5863af7261ccc424188593d7f798d13514d9d0ac4ff25f`). Prediction CAPPED
   matches NO_MINT_OBSERVED.

Why B has no SAC at check time: a live SAC whose issuer was locked minutes ago cannot be proven allowance-free
(P9, see `docs/threat-model.md`), so Atropos would honestly say `UNKNOWN`. With no SAC, no allowance can exist,
and any future SAC gets Admin = the locked issuer. Step 4 shows exactly that.

Files:

- `demo-transcript.txt`: the four screens as printed.
- `demo-run.json`: public keys, every tx hash + ledger, timings, predictions and on-chain results (no secrets: keys were ephemeral, in memory only).
- `demo-bundle-A.json`, `demo-bundle-B.json`: the prediction bundles (schema `atropos.bundle/v2`).

Verify 100% offline:

```sh
npx atropos verify docs/golden-run/demo-bundle-A.json
npx atropos verify docs/golden-run/demo-bundle-B.json
```
