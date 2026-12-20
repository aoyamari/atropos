# bench/testnet

Output of `atropos bench testnet`. The harness code is in `packages/lab/src/bench/`: `cases.ts` holds the 20 configurations,
`baselines.ts` holds B0/B1, and `run.ts` is the runner and scoring.

- `results.md`: summary table, per-case verdicts, every truth attempt with its tx hash.
- `results.json`: the same data, machine-readable (plus the raw Horizon snapshot per case).
- `bundles/Cxx.json`: the Atropos evidence bundle taken at the snapshot; `npx atropos verify bench/testnet/bundles/C04.json` works offline.

Method: one Friendbot call funds a bank, which creates every account in batched `create_account` txs. Each case runs setup,
then B0, B1 and Atropos all evaluate the same state, then an attacker holding every key generated for that case tries
to mint on-chain. Truth = the holder's trustline balance went up. Re-running produces new accounts and hashes.
