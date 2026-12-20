# Golden run

One real `atropos demo --network testnet --keep --out-dir docs/golden-run` run, recorded 2026-12-20 (run #1 of 3 consecutive passes).

- `demo-transcript.txt`: the four screens as printed.
- `demo-run.json`: public keys, every tx hash + ledger, timings, screen data (no secrets: keys were ephemeral, in memory only).
- `demo-bundle-A.json` (MINTABLE, SAC_ADMIN_ACCOUNT) and `demo-bundle-B.json` (CAPPED).

Verify 100% offline:

```sh
npx atropos verify docs/golden-run/demo-bundle-A.json
npx atropos verify docs/golden-run/demo-bundle-B.json
```
