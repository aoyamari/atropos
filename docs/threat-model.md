# Threat model and trust assumptions

Atropos answers one question: **at the pinned ledger, can any party create new supply of this asset?**
`CAPPED` means every mint path we know of is provably shut at that ledger. Anything that cannot be proven shut is
`UNKNOWN`, never `CAPPED`. The bundle is evidence you can re-derive, not a cryptographic proof: it shows what
the named RPCs and Horizon returned, and that the verdict follows from those bytes.

## What a bundle proves, and what it trusts

| item | source | how it is checked offline | trusted |
|---|---|---|---|
| issuer account, signers, thresholds, `numSubEntries`, `lastModifiedLedgerSeq` | `getLedgerEntries` (≥1 RPC; on mainnet two RPCs must agree byte-for-byte) | XDR is decoded and its ledger key recomputed; it must match the recorded key | that the RPCs returned real ledger state |
| SAC instance (Admin, AssetInfo), `liveUntilLedgerSeq` | `getLedgerEntries` | key = instance key of the SAC id derived from `CODE:ISSUER` + network passphrase; AssetInfo must hash back to the id | RPC TTL metadata |
| "SAC never deployed" | read-only `createStellarAssetContract` simulation succeeding | every recorded simulation must be `ok`, at a ledger between the absent observation and the pin | RPC simulation |
| issuer sell offers | Horizon `/accounts/{id}/offers` (no RPC method lists offers) | each listed offer is backed by its ledger entry; listing must be complete and Horizon fresh (below) | Horizon listing completeness |
| `maxEntryTTL` | `CONFIG_SETTING_STATE_ARCHIVAL` ledger entry | decoded from XDR, key checked | RPC |
| approve events | `getEvents` | every event must come from the SAC contract, with `from` = issuer | RPC event retention and completeness |
| issuer allowances | `getLedgerEntries` on `Allowance{from: issuer, spender}` (temporary) | key recomputed for each spender seen in events | RPC |

Network identity: the bundle's network name must match its passphrase (`mainnet`, `testnet`, `local`). A bundle that
claims `mainnet` with the testnet passphrase fails schema validation before anything else.

## Integrity rules (P0)

Any of these makes the verdict `UNKNOWN / EVIDENCE_INCOMPLETE` (path `P0`), whatever the mint paths say:

- an entry observed after the pin ledger, a deploy simulation after the pin, an event scan ending after the pin;
- an entry whose XDR does not match its ledger key, an undecodable entry, an unknown role;
- a duplicated ledger key, or a singleton role (issuer, SAC instance, network config, …) present more than once;
- an offer entry not in the Horizon listing; an approve event from another contract or another `from`;
- an allowance entry for a spender not seen in the events.

TTL is judged at the **pin**: an entry is live only if `liveUntilLedgerSeq ≥ pinLedger`. (An entry live at its own
observation but expired by the pin is archived at the pin.)

Schema (`atropos.bundle/v2`) is validated at runtime before any decoding: required fields and types,
`digest.over = "bundle-without-digest"`, 64-hex digest, JCS-canonicalizable (lone UTF-16 surrogates are refused).

## P6: offer listing freshness

An issuer's sell offer mints on fill even after the issuer is locked. Horizon is the only listing source, so:

1. If the issuer has no subentries besides its signers (`numSubEntries == signers.length`, from RPC), it has no
   offers. This needs no Horizon at all.
2. Otherwise the listing counts only if it is complete (HTTP 200 with `_embedded.records`, all pages; a 404 or a
   missing `records` is NOT an empty list), Horizon had ingested at least the RPC observation ledger, Horizon's
   `last_modified_ledger` and `subentry_count` for the issuer equal the RPC entry, and every listed offer has its
   ledger entry in the bundle.
3. Otherwise P6 is `unknown`.

## P9: SAC allowances granted by the issuer (new in v2)

**Measured on testnet** (`docs/p9-allowance-test.md`): an issuer approves a spender on its own SAC, then is fully
locked (master 0, thresholds 0, SAC Admin = issuer). The spender then calls `transfer_from(spender, issuer, holder)`
and **new supply appears** (tx `4a2e8c99ad7f13c4f1114b8a5d80c397a99ee98e98a6e4f6dcd4beaab9f00985`). The SAC
mints when the issuer is the sender. So a locked issuer with a live SAC is capped only if no allowance from the issuer is
still live.

Allowances live in temporary storage and cannot be enumerated. Atropos decides P9 like this:

| condition | P9 |
|---|---|
| issuer missing or still able to sign | n/a (P1–P3/P7 already open or unknown) |
| SAC never deployed (proven) | closed: no allowance can exist, and the locked issuer can never sign `approve` later |
| a live allowance found (`amount > 0`, `live_until ≥ pin`, entry TTL ≥ pin) | **open → MINTABLE `ISSUER_SAC_ALLOWANCES`** |
| a spender seen in events whose allowance entry was not read | unknown |
| `pin > issuer.lastModifiedLedgerSeq + maxEntryTTL − 1` | closed (time bound, below) |
| approve events scanned over `[pin − maxEntryTTL + 1, issuer.lastModified]` with nothing live | closed |
| otherwise | **unknown → `UNVERIFIABLE_SAC_ALLOWANCES`** |

Time bound: `approve(from = issuer)` needs the issuer's authorization. The issuer's signer set has not changed since
`lastModifiedLedgerSeq`, and it cannot authorize now, so every approve happened at or before that ledger. A temporary
entry lives at most `maxEntryTTL` ledgers, so all of them have expired by `lastModified + maxEntryTTL − 1`.

Assumptions behind P9 (stated, not proven by the bundle):

- **`maxEntryTTL` was never larger than the value recorded at the pin** over the window that matters (3,110,400
  ledgers ≈ 180 days on mainnet and testnet in Protocol 30). If the network ever raised and then lowered it, an older
  allowance could outlive the bound.
- `lastModifiedLedgerSeq` of the issuer entry, as attested by the RPC, is a true upper bound for the last change of
  its signers/thresholds. Any change to the account (even a balance change) bumps it, which only makes the bound later
  (safer).
- Public RPC event retention is about 7 days (120,960 ledgers), far shorter than `maxEntryTTL`. So for an issuer
  locked less than ~180 days before the pin, events can detect a live allowance but cannot prove absence. That case
  is `UNKNOWN`, by design. This is why freshly locked testnet assets with a live SAC show `UNKNOWN` and not `CAPPED`.

### Ceremony: lock before the SAC exists (`atropos ceremony`)

`atropos ceremony` closes P9 with positive evidence instead of an event window:

1. issue the supply, preflight on RPC (issuer flags 0, no subentries so no offers and no extra signers, SAC absent);
2. **lock the issuer** (master 0, thresholds 0/0/0, no signers) while the SAC does not exist;
3. `check` right away: SAC never deployed (proven) => P5 and P9 closed => `CAPPED`;
4. optional `--deploy-sac-after-lock`: a third party deploys the SAC (Admin = the locked issuer). The bundle records the
   lock tx and the deploy tx (`evidence.ceremonyTxs`, raw `getTransaction` XDR).

Offline rules for `evidence.ceremonyTxs` (any failure is a P0 integrity error, so `UNKNOWN`):

| check | why |
|---|---|
| hash = sha256(network id ‖ tagged tx) recomputed from the envelope and the bundle's passphrase | the tx is bound to this network and cannot be swapped |
| `TransactionResult` is `txSUCCESS` (or fee-bump inner success) | a failed tx changes nothing |
| tx ledger ≤ pin, at most one tx per role | same ordering rule as every other piece of evidence |
| `issuer_lock`: the last created/updated issuer-account entry in the meta has `lastModifiedLedgerSeq` = tx ledger, and in that post-state no signer weight reaches `max(MED,1)` or `max(HIGH,1)` | locked at ledger L |
| `sac_deploy`: the meta has a `created` (not `restored`) change for the SAC instance key of the target, a `stellar_asset` executable, with `lastModifiedLedgerSeq` = tx ledger | the instance first existed at ledger D |

If both pass and L < D, P9 is closed: a fully locked account can never change its signers or thresholds again (that
needs HIGH authority), so it is locked at every ledger ≥ L. Soroban checks a G account's `require_auth` against the
account's signers **at execution time** (a signature made before the lock carries weight 0 after it), so no
`approve(from = issuer)` was authorizable on a SAC that only exists from D > L. A live allowance found in the evidence
still wins (MINTABLE): the ceremony never overrides a positive finding.

Measured on testnet twice in a row (`docs/ceremony/run-1`, `run-2`): after the lock, a stranger deploys the SAC,
`SAC.mint` and `SAC.approve(from = issuer)` signed with the issuer's own key are both rejected on-chain
(`Error(Auth, InvalidAction)`), the treasury balance is unchanged, a plain `check` says `UNKNOWN
(UNVERIFIABLE_SAC_ALLOWANCES)` and `check --lock-tx … --deploy-tx …` says `CAPPED`.

Trust added by a ceremony bundle: that the RPC's `getTransaction` reported the real ledger of each tx (the ledger is
cross-checked against `lastModifiedLedgerSeq` inside the meta, which is part of the hashed result set, but the meta
itself is RPC-served). RPC transaction retention is about 7 days, so `--lock-tx/--deploy-tx` must be recorded soon
after the ceremony; the bundle keeps the raw XDR forever. A bundle made before the SAC deploy correctly changes to
`UNKNOWN` under `verify --online` once a SAC appears; re-check with both tx hashes.

## Out of scope

- Contract code: a SAC whose Admin is a contract is always `UNKNOWN / DELEGATED_CONTRACT` (BLND, USDT0); a non-SAC
  token contract is always `UNKNOWN`. We do not audit WASM.
- Clawback/freeze flags affect holders, not supply, and do not change the verdict.
- Future protocol changes that add new mint paths.
- A colluding set of RPCs and Horizon lying consistently. Mainnet requires two independent RPCs to agree, and
  `atropos verify --online` re-fetches the same keys later.
