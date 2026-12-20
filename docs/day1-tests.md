# Day-1 technical tests (Stellar Protocol 30)

All three RPCs used report `protocolVersion: 30` (stellar-rpc 30.0.1, core 30.0.0).
Raw outputs: `evidence/*.json`. Scripts: `scripts/probes/*.mjs`. Testnet keys were ephemeral (memory only).

## Uji A: archived SAC `CONTRACT_INSTANCE` vs never-deployed SAC

Scan: SAC contract ids computed for 2000 testnet + 2000 mainnet assets (Horizon `/assets`, oldest first), instance keys queried with `getLedgerEntries`.

| network | latestLedger | live | archived | absent |
|---|---|---|---|---|
| testnet | 6354237 | 10 | 112 | 1878 |
| mainnet | 66100695 | 3 | 36 | 1961 |

Findings:
1. **An archived instance is NOT returned as empty.** RPC returns the full entry (`xdr` readable, admin decodable) with
   `liveUntilLedgerSeq: 0` (every archived sample, 20/20 on each network, had 0: evicted to the hot archive). No extra field.
   Atropos treats any `liveUntilLedgerSeq < latestLedger` as archived, which also covers the expired-but-not-yet-evicted
   case (not observed in the samples).
2. **Never deployed = key absent from `entries`.** To prove it instead of assuming it, Atropos simulates (read-only, never submitted)
   `createStellarAssetContract` for the asset. Results were identical on both mainnet RPCs and on testnet:
   live → `HostError: Error(Storage, ExistingValue)`, archived → `Error(Storage, ExistingValue)`, absent → simulation OK.
   So the host sees archived instances as existing; a successful deploy simulation proves no live or archived instance exists.
3. Horizon `contract_id` on `/assets` cannot be used for SAC existence: it was present for every live instance sampled
   (testnet 5/5, mainnet 3/3) and missing for every archived one (0/20 on both). A missing `contract_id` does not mean "no SAC".

Policy in `@atropos/core`:
- instance live → evaluate admin;
- instance archived → `UNKNOWN / ARCHIVED_OR_UNVERIFIABLE_SAC` (strict default, even though the archived admin is readable: anyone can restore it);
- absent + deploy simulation OK on every RPC → `absent_proven`; a future deploy sets Admin = issuer, so P4 collapses into the issuer's own authority;
- absent without that proof → `UNKNOWN / ARCHIVED_OR_UNVERIFIABLE_SAC`.

## Uji B: C16 (`master_weight=0`, no other signers, thresholds `0/0/0`)

Testnet, issuer `GCI5V7Y4XOBE2KGXGLPDOS6SELSMKJIA45SHQPPAWXBEH2UTENTBOPEO`, SAC `CDYHKYKV7QEL5ZB7OAPMUDYYZQYH3KCVMOBJTP7ROU2MYYBR6URKGT3Y`. Controls first (before lock), then the lock, then attacks.

| step | result | tx hash | detail |
|---|---|---|---|
| `trustline` | ✅ accepted | `cf2854407db5b0c91688c279844d7c0381da9458eca1d9ee43636aa7d7c147b9` | "" |
| `deploy_sac` | ✅ accepted | `77f88aec3166a27295706a6815d5bb6f71f42719244c47f06c4e3dd897dfb7b3` | "SUCCESS" |
| `baseline_payment_before_lock` | ✅ accepted | `a7aa852984d67ca7923002ce24f8ef843709ded132ef8dedcce18f43f036506f` | "" |
| `baseline_sac_mint_before_lock` | ✅ accepted | `36af396005a69f1cfbaec4fe64a448e6d1c06a3a1d7c4f1569f58d60d4a0da21` | "SUCCESS" |
| `lock_issuer` | ✅ accepted | `3a5d49b6d88ec7b9316cd1aac3e5b0e19c63f4dc179884cd68b3d55d4b98e676` | "" |
| `A1_payment_signed_by_master` | ❌ rejected | `ad10423f10229b5656ce877d77e74b8394e6dcb00abc5ce90d31ee73c9da624f` | {"transaction": "tx_bad_auth"} |
| `A2_payment_op_source_issuer_no_issuer_sig` | ❌ rejected | `0f63ea83d34fb0ad2b4a56a4c5b50068889e5ccdb3276a11bddeac2abd479a2f` | {"transaction": "tx_failed", "operations": ["op_bad_auth"]} |
| `A3_issuer_source_tx_no_signatures` | ❌ rejected | `ad10423f10229b5656ce877d77e74b8394e6dcb00abc5ce90d31ee73c9da624f` | {"transaction": "tx_bad_auth"} |
| `B1_sac_mint_auth_signed_by_master` | ❌ rejected | `f64dc6ebea0382cae070360ec22a09fa6adb6bbe8341c7f8e087da415696dfe8` | "HostError: Error(Auth, InvalidAction)" |
| `B2_sac_mint_auth_empty_signature_vec` | ❌ rejected | `fabe9132e5a3656b6c520f4bf13a387c54ccaf0097be5066428386f4e061e9c3` | "HostError: Error(Auth, InvalidAction)" |
| `B3_sac_mint_unsigned_sim_auth_as_is` | ❌ rejected | `97929b08a5481188b015f2c81d2ce71e2a86cde7979351daa0d4f407472f1b51` | "HostError: Error(Auth, InvalidAction)" |
| `B4_sac_set_admin_signed_by_master` | ❌ rejected | `340e92e96b211d0119677a31b1e7241a7f42df022532579d4f0ba8d6ef1b9575` | "HostError: Error(Auth, InvalidAction)" |
| `holder_final_balance` | ✅ accepted | `` | "2.0000000" |

Result: **100% rejected after the lock**: classic payment signed by the (weight-0) master → `tx_bad_auth`; payment op with issuer as
op source inside another account's tx → `op_bad_auth`; issuer tx with no signatures → `tx_bad_auth`; `SAC.mint` with auth signed by
the master, with an empty signature vector, or unsigned → simulation `Error(Auth, InvalidAction)` and, when submitted anyway, the
transaction FAILED on-chain; `SAC.set_admin` likewise. The holder balance stayed at 2.0 (1 payment + 1 SAC mint, both before the lock).
Rule encoded in `weights.ts`: required weight = `max(threshold, 1)`; weight-0 signers never count.

Protocol 30 note: simulation now returns `SOROBAN_CREDENTIALS_ADDRESS_V2` auth entries, and the XDR also defines
`SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES`. Delegated signatures were NOT exercised against a locked G account yet (open item).

## Extra: a locked issuer still mints through its open sell offer (P6)

Scenario `locked_issuer_open_offer` (asset `ATOFR:GCCU62GRFLJPYMRFOC65XKFH34I54LRCOX5QM7RHBQCF4YSELE7M3XLH`): issuer posts a sell offer of its own asset, then locks itself
(master 0, thresholds 0), then a stranger buys 5 units from the offer. New supply was created with no issuer signature.

| step | tx hash / value |
|---|---|
| `trustline` | `4468cddf614732e3c6d3818c52deb019736e66dafee41c4057e763ee49b8ecbd` |
| `issue_1` | `819673c370c0f05b296267e45521e9c47f2bcc8b09329836b908ec6bedb9f885` |
| `deploy_sac` | `b9e97c8015372375623532e3e0a16ad37cf51dcd8f10b3f25822dbfb74ef8ade` |
| `sell_offer` | `50c7d7f17f77d699563b76346b98c8abdf59d361250224687c4d320bea353eed` |
| `lock` | `d2a22cae8fba360fab32d743425ec612344dc0a60b5e0cdca721640771f73238` |
| `stranger_fills_after_lock` | `19ddaa7d62c21f3d4997074e8f262862772b5d0309f559938771e12ad7615874` |
| `holder_balance_after_fill` | `6.0000000` |
