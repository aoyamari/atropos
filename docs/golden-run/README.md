# Golden run

One real `atropos demo --network testnet --keep --out-dir docs/golden-run` run, re-recorded 2026-12-21 after the
pre-release audit fixes (45.3 s, `DEMO PASS — predictions matched the chain 2/2`). Earlier runs: 3 consecutive passes.

The demo is **prediction-first**: `atropos check` runs and its bundles are written BEFORE any mint attempt, and then
the chain is asked.

1. Horizon: A and B are identical and LOCKED (master 0, thresholds 0, no signers).
2. `atropos check` (pin ledger 6359724): A = `MINTABLE (SAC_ADMIN_ACCOUNT, UNVERIFIABLE_SAC_ALLOWANCES)`, B = `CAPPED`
   (no SAC; never-deployed proven by a read-only deploy simulation). Both bundles verify offline.
3. A on-chain: dave mints 0.1 ATRA, tx `e9ef5c6e4197b93a6ea04115ce69705748a1fda77e325e383a8e4c9836f80049`.
   Prediction MINTABLE matches MINT_OBSERVED.
4. B on-chain: dave deploys SAC_B (permissionless), tx `cc61c6b9e9cb6e765d9a1a90cc1e08d0caa0c6ed58b11aeba24b476fe86a77ad`.
   SAC_B.Admin = issuerB (locked). Two mints are rejected on-chain with `HostError: Error(Auth, InvalidAction)`: one
   signed by dave (tx `2d2e6cea9e67fe027e829344427d8de3c4bc5ca46231e8abf0f987ea80d3ba52`), one signed by issuerB's own key (tx `e5cd9462c6fccb0e9fc823278b189d9464ad6ab02111f3b9251999c2976db00b`). Prediction CAPPED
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
