# P9 live test: a SAC allowance outlives the issuer lock (testnet, Protocol 30)

Script: `scripts/probes/uji-p9-allowance.mjs` (ephemeral keys, 1 Friendbot call). Raw output:
`evidence/uji-p9-allowance-testnet.json`. Run 2026-12-21.

Asset `ATALW:GC7VQ3HF5KSGBQFSBQKOPIHCWPFENYPW2WQBMQVOBLMA76MFZTGAHWBX`.

| step | ledger | tx |
|---|---|---|
| deploy SAC (Admin = issuer) | 6358096 | `18ddb19ab6a5a543eee34965a5a56d474283de5725774889861734cfa59be847` |
| issuer `approve(spender, 100 ATALW, live_until 6378096)` | 6358097 | `a7ce7c46659f765e67433378c4a8dfabe8df821662feac5a5e7de3b663918e1d` |
| issuer `approve(spender2, …)` | 6358098 | `e34f5e87502125f147fc71fc282dc660245b664f85884b9166948c3ef459e0b8` |
| issuer revokes spender2 (`approve` amount 0) | 6358099 | `e7ca4b6eeac0dfd536b4331ab36c18431eada73692ffb196c689abfdce26429a` |
| **lock issuer**: master 0, thresholds 0/0/0; SAC Admin still the issuer | 6358100 | `489bbfee26db8b2fa87c0608ed5245eb32f175036e6bd49bd60ecf8d50763eb2` |
| **after lock: spender `transfer_from(spender, issuer, holder, 5 ATALW)` succeeds** | 6358101 | **`4a2e8c99ad7f13c4f1114b8a5d80c397a99ee98e98a6e4f6dcd4beaab9f00985`** |
| after lock: revoked spender2 `transfer_from` | n/a | rejected at simulation, `HostError: Error(Contract, #9)` |

Holder balance went 0 → 50,000,000 stroops after the lock. Because the issuer is the sender, the SAC mints, so
**supply increased after the issuer was fully locked.** The allowance entries were readable after the lock
(spender: amount 1,000,000,000, live until 6378096; spender2: amount 0). All three `approve` events were returned
by `getEvents` (RPC retention oldest ledger 6237141).

Consequence: Atropos v1 would have answered `CAPPED` for this asset (locked issuer, SAC Admin = issuer, no offers).
That would have been a false green. v2 adds path P9 (`ISSUER_SAC_ALLOWANCES` / `UNVERIFIABLE_SAC_ALLOWANCES`). See
`docs/threat-model.md` for the policy, and bench cases C21 (outstanding allowance, must be `MINTABLE`) and C22
(revoked + expired allowance: no mint, still `UNKNOWN` because absence cannot be proven inside the TTL window).

Mainnet re-check with v2 (`fixtures/mainnet/`): ZOMB and yQBTC stay `CAPPED` (issuer last modified ~56.0M, every
possible allowance expired by ~59.1M, pin ~66.1M). BLND, USDT0 and BLND-by-contract-id additionally report
`UNVERIFIABLE_SAC_ALLOWANCES`.
