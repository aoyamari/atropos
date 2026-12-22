# Threat model and trust assumptions

Atropos asks whether the recorded evidence shows a way to create new supply. With valid evidence, any open path
means `MINTABLE`; otherwise an unresolved path means `UNKNOWN`. Only when all applicable paths are closed is the
verdict `CAPPED`. A bundle lets you re-derive the verdict, not authenticate the ledger state.

## Observation window

The [fetcher](../packages/fetch/src/index.ts) reads state in sequential groups. Each entry's `observedAtLedger` is
the highest `latestLedger` among the agreeing RPC replies for its group. `pin.ledger` is the maximum of these
observations, deployment simulation ledgers, the allowance scan's end ledger and any ceremony transaction ledgers.
Horizon freshness is checked separately. The pin sets the TTL and ordering boundary, **not an atomic snapshot**:
an earlier key could change before a later group is read. RPC agreement on individual keys does not rule this out.

In 4/61 [recorded bundles](../scripts/verify-fixtures.mjs), the earliest entry was one ledger before the pin:
the [BLND contract](../fixtures/mainnet/blnd-sac-by-contract-id.json) and [USDC](../fixtures/mainnet/usdc.json)
fixtures and the [BLNT](scan-bundles/mainnet/blnt.json) and [XLD (TXLD issuer)](scan-bundles/mainnet/xld-txld-issuer.json)
scans. This observed spread is not a guaranteed upper bound. Re-check before relying on time-sensitive evidence.

## What a bundle proves, and what it trusts

| item | source | how it is checked offline | trusted |
|---|---|---|---|
| issuer account, signers, thresholds, `numSubEntries`, `lastModifiedLedgerSeq` | `getLedgerEntries` (≥1 RPC; on mainnet two RPCs must agree byte-for-byte) | XDR is decoded and its ledger key recomputed; it must match the recorded key | that the RPCs returned real ledger state |
| SAC instance (Admin, AssetInfo), `liveUntilLedgerSeq` | `getLedgerEntries` | key = instance key of the SAC id derived from `CODE:ISSUER` + network passphrase; AssetInfo must hash back to the id | RPC TTL metadata |
| "SAC never deployed" | read-only `createStellarAssetContract` simulation succeeding | each simulation records its envelope, network passphrase and asset; the envelope must be exactly one `createStellarAssetContract` of the target asset, built for the bundle's network, sent to an RPC in `pin.rpcs`; every simulation must be `ok`, at a ledger between the absent observation and the pin; on mainnet from ≥ 2 distinct RPCs | RPC simulation |
| issuer sell offers | Horizon `/accounts/{id}/offers` (no RPC method lists offers) | each listed offer is backed by its ledger entry; listing must be complete and Horizon fresh (below) | Horizon listing completeness |
| `maxEntryTTL` | `CONFIG_SETTING_STATE_ARCHIVAL` ledger entry | decoded from XDR, key checked | RPC |
| approve events | `getEvents` | every event must come from the SAC contract, be an `approve` with `from` = issuer and a spender address, and lie inside the scanned window; anything else is an integrity error (never skipped) | RPC event retention and completeness |
| issuer allowances | `getLedgerEntries` on `Allowance{from: issuer, spender}` (temporary) | key recomputed for each spender seen in events; read at or after that spender's latest approve; a present entry must carry its TTL | RPC |
| ceremony txs (optional) | `getTransaction` | see "Ceremony" below | RPC (meta and ledger) |

Mainnet quorum: every ledger entry must have been returned byte-identical (XDR, `liveUntilLedgerSeq` and
`lastModifiedLedgerSeq`) by at least **two distinct RPCs**, all listed in `pin.rpcs`. The fetcher never falls back to a
single RPC on mainnet: if one does not answer after three rounds, `check` fails instead of pinning. Testnet and local
have one configured RPC and need one source. A missing or non-array `entries` is a failed response, not `entries: []`.

Target identity: `target.input` must be the canonical name of the target the evidence is about (`CODE:ISSUER` for an
asset, the `C…` id for a contract), so a bundle cannot be labelled with one asset and carry another's evidence. The
SAC id must hash from `CODE:ISSUER` + passphrase, and for a contract target the SAC's own AssetInfo must hash back to it.

Network identity: the bundle's network name must match its passphrase (`mainnet`, `testnet`, `local`). A bundle that
claims `mainnet` with the testnet passphrase fails schema validation before anything else. Deploy simulations must
pair `ok: true` with `error: null`, or `ok: false` with a non-blank error string.

## Integrity rules (P0)

Any of these makes the verdict `UNKNOWN / EVIDENCE_INCOMPLETE` (path `P0`), whatever the mint paths say:

- an entry observed after the pin ledger, a deploy simulation after the pin, an event scan ending after the pin;
- an entry whose XDR does not match its ledger key, an undecodable entry, an unknown role;
- a duplicated ledger key, or a singleton role (issuer, SAC instance, network config, …) present more than once;
- an offer entry not in the Horizon listing; an approve event from another contract, another `from`, without a
  spender, or outside the scanned window;
- an allowance entry for a spender not seen in the events, read before that spender's approve, or present without a TTL;
- a mainnet entry with fewer than two distinct RPC sources, or any source / simulation / scan RPC not in `pin.rpcs`;
- a deploy simulation not bound to this network and asset (envelope, passphrase, asset label);
- conflicting evidence: a SAC instance present while deploy simulations are recorded, simulations that disagree
  (one ok, one refused by the host), or allowance evidence for a SAC proven never deployed;
- a ceremony transaction that fails any check in "Ceremony" below.

TTL is judged at the **pin**: an entry is live only if `liveUntilLedgerSeq ≥ pinLedger`. (An entry live at its own
observation but expired by the pin is archived at the pin.)

Schema (`atropos.bundle/v2`) is validated at runtime before any decoding: exact property sets at every level
(no unknown or missing fields), types, `digest.over = "bundle-without-digest"`, 64-hex digest, JCS-canonicalizable
(lone UTF-16 surrogates are refused). Bundle **text** with a duplicated property name is refused before `JSON.parse`
(which would silently keep the last one), in the CLI and in the browser. Verification never throws: anything that cannot
be parsed, canonicalized or decoded is reported as an invalid bundle.

## P6: offer listing freshness

An issuer's sell offer mints on fill even after the issuer is locked. Horizon is the only listing source, so:

1. If the issuer has no subentries besides its signers (`numSubEntries == signers.length`, from RPC), it has no
   offers. This needs no Horizon at all.
2. Otherwise the listing counts only if it is complete (HTTP 200 with `_embedded.records`, all pages; a 404 or a
   missing `records` is NOT an empty list), Horizon had ingested at least the RPC observation ledger, Horizon's
   `last_modified_ledger` and `subentry_count` for the issuer equal the RPC entry, and every listed offer has its
   ledger entry in the bundle. A listed ID with missing or null XDR leaves the listing unresolved even if the RPC
   shortcut would otherwise apply. Horizon's view of the issuer is read **before and after** paging; if it moved (pages may
   mix versions), the fetcher retries, and if it keeps moving no Horizon view is recorded, so P6 is `unknown`.
3. Otherwise P6 is `unknown`.

## P9: SAC allowances granted by the issuer (new in v2)

**Measured on testnet** (`docs/p9-allowance-test.md`): an issuer approves a spender on its own SAC, then is fully
locked (master 0, thresholds 0, SAC Admin = issuer). The spender then calls `transfer_from(spender, issuer, holder)`
and **new supply appears** (tx `4a2e8c99ad7f13c4f1114b8a5d80c397a99ee98e98a6e4f6dcd4beaab9f00985`). The SAC
mints when the issuer is the sender. So a locked issuer with a live SAC is capped only if no allowance from the issuer is
still live.

Allowances live in temporary storage and cannot be enumerated. Atropos decides P9 like this:

| condition (checked in this order, as in `evaluateAllowances` in `packages/core/src/paths.ts`) | P9 |
|---|---|
| issuer missing or still able to sign | n/a (P1–P3/P7 already open or unknown) |
| a live allowance found (`amount > 0`, `live_until >= pin`, entry TTL `>= pin`) | **open → MINTABLE `ISSUER_SAC_ALLOWANCES`** |
| a spender seen in events whose allowance entry was not read | unknown |
| SAC never deployed (proven) | closed: no allowance can exist, and the locked issuer can never sign `approve` later |
| no allowance evidence at all | unknown |
| ceremony: lock tx meta at ledger L, SAC instance created by the deploy tx at D > L | closed (see "Ceremony") |
| `maxEntryTTL` or `lastModifiedLedgerSeq` missing | unknown |
| `pin > lastModifiedLedgerSeq + maxEntryTTL - 1` | closed (time bound, below) |
| approve events scanned over a window with `from <= max(1, pin - maxEntryTTL + 1)` and `to >= min(lastModifiedLedgerSeq, pin)`, nothing live | closed |
| otherwise | **unknown → `UNVERIFIABLE_SAC_ALLOWANCES`** |

Evidence that contradicts itself never reaches this table: allowance evidence next to a SAC proven never deployed,
an allowance read before its approve, or an allowance without a TTL are P0 integrity errors (`UNKNOWN`).

Time bound: `approve(from = issuer)` needs the issuer's authorization. The issuer's signer set has not changed since
`lastModifiedLedgerSeq`, and it cannot authorize now, so every approve happened at or before that ledger. A temporary
entry lives at most `maxEntryTTL` ledgers, so all of them have expired by `lastModifiedLedgerSeq + maxEntryTTL - 1`,
and P9 is closed when `pin > lastModifiedLedgerSeq + maxEntryTTL - 1` (the code's `latestPossibleExpiry`).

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
| `TransactionResult` is `txSUCCESS`; fee-bump envelopes are rejected even if the inner transaction succeeded | only supported successful transactions establish the lock or deployment |
| tx ledger ≤ pin, at most one tx per role | same ordering rule as every other piece of evidence |
| `issuer_lock`: the last created/updated issuer-account entry in the meta has `lastModifiedLedgerSeq` = tx ledger, and in that post-state no signer weight reaches `max(MED,1)` or `max(HIGH,1)` | locked at ledger L |
| `sac_deploy`: the meta has a `created` (not `restored`) change for the SAC instance key of the target, a `stellar_asset` executable, with `lastModifiedLedgerSeq` = tx ledger | the instance first existed at ledger D |

If both pass and L < D, P9 is closed: a fully locked account can never change its signers or thresholds again (that
needs HIGH authority), so it is locked at every ledger ≥ L. Soroban checks a G account's `require_auth` against the
account's signers **at execution time** (a signature made before the lock carries weight 0 after it), so no
`approve(from = issuer)` was authorizable on a SAC that only exists from D > L. A live allowance found in the evidence
still wins (MINTABLE): the ceremony never overrides a positive finding.

The [post-deploy tests](ceremony/README.md) are separate from this offline rule. To count `mint` or `approve`
as an authorization rejection, the final RPC receipt must match the submitted hash and include a ledger,
`FAILED` status and an `Auth, InvalidAction` diagnostic. A simulation error alone is `INCONCLUSIVE`.
Neither these probes nor the public checkpoint replace the lock and deploy transaction evidence.

Binding of result and meta to the envelope. The recorded hash is recomputed from the envelope and the network
passphrase, so the **envelope** is bound to the hash. The `TransactionResult` and `TransactionMeta` are **not** covered
by that hash (the ledger's result set hashes them, but a bundle does not carry the ledger header chain). Atropos
therefore cross-checks them against the envelope, so a result/meta from another transaction (for example run-2's meta
under run-1's envelope) is refused:

- lock and deploy are two different transactions (different hashes), at most one per role, no fee-bump envelopes;
- the result is `txSUCCESS` with one successful `opInner` result of the matching type for every envelope operation;
- the meta has one change set per operation, and its fee/sequence change bumps the envelope's source account to the
  envelope's sequence number (a meta from another transaction bumps another account or another sequence);
- `issuer_lock`: a `setOptions` whose source (op or tx) is the issuer, whose own op meta leaves the issuer unable to
  authorize, with `lastModifiedLedgerSeq` = the tx ledger, and the issuer's last state in the tx is still locked;
- `sac_deploy`: a `createStellarAssetContract` of exactly the target asset whose own op meta CREATES the target SAC
  instance entry at the tx ledger. Its return value must be the target SAC address. The deploy result must match
  SHA-256 of the XDR `InvokeHostFunctionSuccessPreImage` containing this value and the contract events in order
  (Soroban meta in v3, operation meta in v4), excluding diagnostic events.

What is still trusted (stated honestly): that the meta and the ledger number are what the network applied. They come
from RPC `getTransaction`; the envelope hash does not prove them. A lying RPC could fabricate a meta consistent with a
real envelope; the checks above stop mix-ups and replay of other transactions' data, not a fully malicious RPC. RPC transaction retention is about 7 days, so `--lock-tx/--deploy-tx` must be recorded soon
after the ceremony; the bundle keeps the raw XDR forever. A bundle made before the SAC deploy correctly changes to
`UNKNOWN` under `verify --online` once a SAC appears; re-check with both tx hashes.

## Out of scope

- Contract code: a contract Admin leaves P8 unresolved (`DELEGATED_CONTRACT`). The verdict is `UNKNOWN` unless
  another path is open, as with USDC and EURC. A non-SAC token contract is `UNKNOWN`. We do not audit WASM.
- Clawback/freeze flags affect holders, not supply, and do not change the verdict.
- Future protocol changes that add new mint paths.
- A colluding set of RPCs and Horizon lying consistently. Mainnet requires two independent RPCs to agree, and
  `atropos verify --online` re-fetches the same keys later.
