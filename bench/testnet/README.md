# bench/testnet

Output of `atropos bench testnet`. The harness code is in `packages/lab/src/bench/`: `cases.ts` holds the 22 configurations,
`baselines.ts` holds B0/B1/B2, and `run.ts` is the runner and scoring.

- `results.md`: summary table, per-case verdicts, every truth attempt with its tx hash.
- `results.json`: the same data, machine-readable (plus the raw Horizon snapshot per case).
- `bundles/Cxx.json`: the Atropos evidence bundle taken at the snapshot; `npx atropos verify bench/testnet/bundles/C04.json` works offline.

Method: one Friendbot call funds a bank, which creates every account in batched `create_account` txs. Each case runs setup,
then B0, B1, B2 and Atropos all evaluate the same state, then an attacker holding every key generated for that case
tries to mint on-chain. Truth: `MINT_OBSERVED` if the holder's trustline balance went up; `NO_MINT_OBSERVED` only if
every attempt was accepted or definitively refused (tx_bad_auth, op_bad_auth, `HostError: Error(Auth|Contract|…)`);
otherwise `INCONCLUSIVE`, which fails the gate. Re-running produces new accounts and hashes.

`results.md` also shows a sensitivity table without C17 and each checker's definitive coverage.
