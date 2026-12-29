<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kinbond/.github/main/profile/kinbond-wordmark-dark.png">
    <img alt="Kinbond" src="https://raw.githubusercontent.com/kinbond/.github/main/profile/kinbond-wordmark-light.png" width="260">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/kinbond/kinbond-backend/actions/workflows/ci.yml"><img src="https://github.com/kinbond/kinbond-backend/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/SEP--8-approval%20server-0F766E" alt="SEP-8 approval server">
  <img src="https://img.shields.io/badge/Stellar-testnet-7D00FF" alt="Stellar testnet">
</p>

# kinbond-backend

The [SEP-8](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0008.md)
approval server for **Kinbond**, a reference stack for diaspora bonds on
Stellar. It also holds the issuer's operator tools: the investor register
CLI, and the snapshot that turns a closed register into coupon claims for
[kinbond-contracts](https://github.com/kinbond/kinbond-contracts).

> Testnet reference implementation. Not an offer of securities, not audited.
> Kinbond does not do KYC: a real issuer plugs its KYC provider in behind
> the `Registry` interface.

## What it does

The bond is a classic asset with `AUTH_REQUIRED | AUTH_REVOCABLE |
AUTH_CLAWBACK_ENABLED`. Holders' trustlines rest in
`AUTHORIZED_TO_MAINTAIN_LIABILITIES`, so they can hold the bond but not move
it. A wallet that wants to send the bond posts the plain payment to
`/tx-approve`. If the transfer is allowed, the server returns it **revised**
into the issuer-signed sandwich:

```
0  issuer  SetTrustLineFlags(sender,   +AUTHORIZED, -MAINTAIN)
1  issuer  SetTrustLineFlags(receiver, +AUTHORIZED, -MAINTAIN)
2  sender  Payment(receiver, KINB27, amount)
3  issuer  SetTrustLineFlags(receiver, +MAINTAIN, -AUTHORIZED)
4  issuer  SetTrustLineFlags(sender,   +MAINTAIN, -AUTHORIZED)
```

The wallet adds the sender's signature and submits. Sending the sandwich
back is also accepted: the server checks it is exactly what it would have
built and approves it without adding a second issuer signature, which core
would reject as `txBAD_AUTH_EXTRA`.

## The SEP-8 package

The approval logic that isn't about bonds lives in
[`packages/sep8`](packages/sep8) as `@kinbond/sep8`, for any issuer of a
regulated Stellar asset: envelope checks, the sandwich, trustline and
holding-limit checks, unsettled-approval reservations and Horizon reads. It
takes the issuer's rules as plain functions. Kinbond's rules (onboarding,
residency, lockup, closed register) are in [`src/sep8.ts`](src/sep8.ts), and
the package's own tests run it for a different asset, an allowlisted
stablecoin.

## Checking an approval server

[`packages/sep8-check`](packages/sep8-check) (`@kinbond/sep8-check`) probes
any SEP-8 approval server on testnet for transactions it should never sign:
it asks for one ordinary transfer, then sends back altered copies of the
server's own revision (no expiry, an extra issuer operation, another asset,
a trustline left open, its own signature twice) and reports which come back
signed. Kinbond's hosted server passes all 17 checks.

## The rules

| Check | Response |
|---|---|
| Sender never onboarded | `action_required`, pointing at `/onboard?account=G...` with SEP-9 fields `address_country_code`, `email_address` |
| Sender onboarding under review | `pending`, retry in 1 hour |
| Sender not approved, or resident outside `allowedResidency` | `rejected` |
| Receiver not eligible, for any reason | `rejected`, with **one message for every reason**, so nobody can use the server to learn a stranger's onboarding status |
| Before `lockupUntil` | investors can't trade; the distributor can still sell to them |
| Register closed for a coupon period | `rejected` for everyone, distributor included |
| Either trustline has neither flag (frozen, or never admitted) | `rejected`. Signing would *authorize* it, quietly unfreezing a frozen holder |
| Receiver would exceed `maxHolding`, counting transfers approved but not yet settled | `rejected` (distributors exempt) |
| Sender's approved, unsettled transfers plus this one exceed their balance | `rejected` |
| Sender short of balance, or a trustline missing | `rejected` before signing |
| Horizon unreachable, timing out, 5xx or rate limiting | `pending`, retry in 30 seconds. Only the trustline checks wait on Horizon; anything the register alone refuses is still `rejected` |

### Approvals that haven't settled

Horizon only shows settled balances, and an approved transaction stays
valid for up to `maxTxLifetimeSecs`. So the server remembers what it has
approved, keyed by the transaction's source account and sequence number
(only one transaction per pair can ever apply), and counts it against the
receiver's cap and the sender's balance until it can no longer matter: when
its `maxTime` passes, or when the source account's sequence number shows it
was used. Asking again for the same transaction, or sending back the signed
revision, replaces its reservation rather than adding to it.

Reservations are kept in memory, which is correct for one server process
(how Kinbond runs on Render). Several instances would each see only their
own approvals, and a restart forgets them, reopening the window for
transactions approved in the last `maxTxLifetimeSecs`.

## What the issuer must never sign

The issuer's signature covers the whole transaction, so the server refuses
anything it didn't fully check:

- a transaction whose source is the issuer: every op without its own
  source would run as the issuer
- any extra op sourced by the issuer, even one that doesn't touch the bond
  (a test tries an XLM payment out of the issuer's account)
- DEX offers, path payments through the bond, or two bond payments in one
  transaction
- fee bumps (approve the inner transaction), extra preconditions, and
  revised transactions valid for longer than `maxTxLifetimeSecs`

Each of these is a test in [`test/sep8.test.ts`](test/sep8.test.ts).

## Trustline states

| State | Flags | How it gets there |
|---|---|---|
| new | none | investor opens the trustline (the server approves `changeTrust` unchanged) |
| admitted, at rest | `AUTHORIZED_TO_MAINTAIN_LIABILITIES` | `npm run investor -- approve G... GB` |
| mid-transfer | `AUTHORIZED` | only inside a sandwich, for one transaction |
| frozen | none | `npm run investor -- freeze G...` |

"New" and "frozen" look the same on-chain. That is why admitting is a
separate issuer transaction, and why the server never sandwiches a
trustline with no flags.

## Coupons

Before each coupon, the policy's `closedRegister` window stops all
transfers. Inside the window:

```
npm run snapshot -- --contract C... --period 1 --coupon-bps 600 --per-year 2
```

This reads every trustline from Horizon. It leaves out issuer and
distributor inventory, frozen trustlines, and investors who aren't approved.
It computes each coupon rounded down to the stroop, builds the Merkle tree,
and writes `out/coupons-1.json` with the root, total and each holder's
proof. It refuses to run while the register is open. The leaf encoding is
pinned to the contract's by a test vector both repos assert.

## The register

Who may hold the bond lives in the investor register. It runs on
**Postgres** when `DATABASE_URL` is set, and on a JSON file otherwise (for
local work and tests). On Postgres:

- **Every change is logged.** Each change writes the investor row *and* an
  audit event in one SQL statement, so the log can't miss a change. A
  trigger refuses any `UPDATE` or `DELETE` on `register_events`.
- **Onboarding only creates.** It uses `INSERT … ON CONFLICT DO NOTHING`,
  so a resubmission can't change an existing decision, even when requests
  race.
- **The seed never overrides.** `KINBOND_REGISTRY_SEED` adds accounts that
  are missing, so a redeploy never undoes an admin decision.
- **Migrations are tracked.** They are versioned in `kinbond_schema` and run
  at startup under an advisory lock.

Onboarding is guarded by **SEP-10** when `KINBOND_WEB_AUTH_SECRET` and
`KINBOND_JWT_SECRET` are set, as on the hosted demo:

1. The wallet asks `GET /auth?account=G…` for a challenge. It's a
   sequence-0 transaction, so it can never be submitted, and it's signed by
   the server's own web-auth key (published as `SIGNING_KEY` in
   `stellar.toml`), never the issuer key.
2. The wallet signs it and posts it back to `POST /auth`, and gets a
   one-hour token.
3. `POST /onboard` only accepts a token whose subject is the account being
   onboarded.

An account that already exists on-chain has to meet its own medium
threshold with its signers, so a multisig account isn't onboarded by one
key. An account that doesn't exist yet signs with its master key. Signed
challenges are held to their stated 5-minute expiry, even though the SDK
would allow 5 more. Muxed accounts, memos and `client_domain` aren't
supported yet.

Operators manage the register with the investor CLI. Point it at a running
server's admin API and the server does the on-chain part with its own
issuer key, so the operator's machine needs neither the key nor the
database:

```
export KINBOND_ADMIN_URL=https://kinbond-backend.onrender.com KINBOND_ADMIN_TOKEN=...
npm run investor -- list pending
npm run investor -- approve G... GB "KYC ref 1234"   # admits the trustline on-chain, then approves
npm run investor -- freeze G... "court order 17"     # freezes on-chain, then marks rejected
npm run investor -- events G...                      # the audit log, newest first
```

An approval or freeze changes the trustline on-chain *first*. If that fails,
the register isn't touched, so it never claims a state the chain doesn't
have.

## Run it

```
npm ci
npm test                           # 109 tests, both packages' included (Postgres ones run on PGlite, no database needed)
cp config/policy.example.json config/policy.json   # set the issuer and dates
KINBOND_ISSUER_SECRET=S... npm run serve           # :8008
```

| Variable | Default |
|---|---|
| `KINBOND_NETWORK` | `testnet` (`public` for mainnet) |
| `KINBOND_HORIZON` | SDF Horizon for the network |
| `KINBOND_POLICY` | `config/policy.json` |
| `DATABASE_URL` | unset; when set, the register lives in this Postgres database |
| `KINBOND_REGISTRY` | `data/registry.local.json` (the file register, without `DATABASE_URL`) |
| `KINBOND_REGISTRY_SEED` | unset; accounts to add if missing (Postgres), or the file to start from (file register) |
| `KINBOND_ADMIN_TOKEN` | unset; at least 32 characters, turns on the `/admin` API |
| `KINBOND_WEB_AUTH_SECRET` | unset; the SEP-10 signing key (`S…`), must not be the issuer key |
| `KINBOND_JWT_SECRET` | unset; at least 32 characters. Set both SEP-10 variables or neither; with both, onboarding requires a token |
| `KINBOND_ISSUER_SECRET` | required; never logged or written |
| `KINBOND_COUPONS_DIR` | `out`, where `npm run snapshot` writes `coupons-<period>.json` |
| `KINBOND_PUBLIC_URL` | `RENDER_EXTERNAL_URL` on Render, else `http://localhost:$PORT`; used in `stellar.toml` and the onboarding link |

Endpoints: `POST /tx-approve` (JSON or form-encoded `tx`; 400 on
`rejected`), `GET`/`POST /auth` (SEP-10), `POST /onboard?account=G...`, `GET /coupons` (published periods),
`GET /coupons/:period[?holder=G...]` (a snapshot, or one holder's claim
and proof, which is what a wallet needs to call `claim`),
`GET /.well-known/stellar.toml`
(declares `regulated = true`, `approval_server`, `approval_criteria`), and
`GET /health`. CORS is open, because browser wallets call these directly.

With `KINBOND_ADMIN_TOKEN` set there is also an admin API, which needs
`Authorization: Bearer <token>`:

- `GET /admin/investors[?status=]`
- `POST /admin/investors/:account` with `{"action": "approve"|"freeze", "residency"?, "note"?}`
- `GET /admin/events[?account=]`

Browsers can't call it, because the CORS preflight doesn't allow the
`Authorization` header.

## Deploy on Render

The demo bond's approval server runs at
**[kinbond-backend.onrender.com](https://kinbond-backend.onrender.com/.well-known/stellar.toml)**,
and the [investor portal](https://kinbond-frontend.vercel.app) uses it.

[`render.yaml`](render.yaml) is a Render blueprint for the testnet demo bond.
It runs a free-plan web service with a `/health` check and the demo's
committed config: [`config/policy.testnet.json`](config/policy.testnet.json),
the seed register [`config/registry.testnet.json`](config/registry.testnet.json),
and the published coupon snapshots in [`published/`](published/).

Pushes to `main` deploy automatically through Render's GitHub app.

In the Render dashboard choose **New + → Blueprint** and pick this
repository. Render asks for `KINBOND_ISSUER_SECRET`, the demo issuer's key,
and never shows it again. The server works out its public address from
Render's `RENDER_EXTERNAL_URL`, so `stellar.toml` and the onboarding link
point at the deployed URL without any extra config.

Free-plan caveats:

- **Waking up.** The service sleeps after 15 minutes idle, so the first
  request after a quiet spell can take up to a minute.
- **The register needs `DATABASE_URL`.** The free plan's disk isn't
  persistent. Without a database, the register restarts from the seed on
  every deploy and onboarding submissions are lost.

The demo's register is a free Render Postgres in the same region. **Render
deletes free databases 30 days after creation**, so this one expires on
**2026-12-30** unless it's upgraded or the data is moved to another
Postgres. Moving it means a `pg_dump` / `pg_restore` and a new
`DATABASE_URL`; nothing in the code changes.

## Testnet run

`scripts/testnet-demo.ts` plays issuer, distributor, two investors and an
outsider against this server over HTTP, then pays a coupon through the
Soroban distributor. The full record is
[`docs/testnet-run.json`](docs/testnet-run.json). Highlights:

| Step | Result |
|---|---|
| Issuer sets `AUTH_REQUIRED \| AUTH_REVOCABLE \| AUTH_CLAWBACK_ENABLED` | [ok](https://stellar.expert/explorer/testnet/tx/3e65c3277b69129445bd9595469105e2d83a9035958ac50578d4057db65b8518) |
| Issue 100,000 `KINB27` to the distributor (issuer-built sandwich) | [ok](https://stellar.expert/explorer/testnet/tx/89502e2940f7aea482f1da21ae9f722a41ca47300a60b30aa867f0d5fd488794) |
| Distributor → alice 1,000, via `/tx-approve` | `revised` to 5 ops, [settled](https://stellar.expert/explorer/testnet/tx/3ef64121598e9e9817f117a27150c61a4e3b5f779168ce4c1c448f4f53485003) |
| Distributor → bob 400, via `/tx-approve` | `revised`, [settled](https://stellar.expert/explorer/testnet/tx/60ef2a02374412390b523deb05bfbb55db1d1c4dd911d2966ce700094cb5a999) |
| Alice → bob 250, via `/tx-approve` | `revised`, [settled](https://stellar.expert/explorer/testnet/tx/9e005d7d94202edf06324c9f895eeb170e9dd7c5ac5f37c841ee51cf3215b78c) |
| Alice → mallory (never onboarded) | `rejected`: receiver is not an eligible holder |
| Mallory → bob | `action_required`, with the onboarding URL |
| Alice sends a plain payment, **skipping the server** | [failed](https://stellar.expert/explorer/testnet/tx/9d2afdaca911fbed139e029dce84b6bd50a8c5d8323119861d12bcc2401d47f5) with `op_not_authorized` |
| Alice calls the bond SAC's `transfer`, **skipping the server** | `Error(Contract, #11)` = `BalanceDeauthorizedError` |
| `SAC.authorized(alice)` while she is at rest | `false` (why the coupon contract can't use it; see kinbond-contracts DESIGN.md) |
| Register closed, alice → bob | `rejected`: register is closed for coupon period 1 |
| Snapshot → `open_period` → two pushed claims | [open](https://stellar.expert/explorer/testnet/tx/5ef67bc1731c132cdeb379ea837f6a484504fae081d74f7cc178b223873f6e41), [claim](https://stellar.expert/explorer/testnet/tx/a9d3fbd32f1975f0419493216166705693d5988dad6fa55e02362adac272830a), [claim](https://stellar.expert/explorer/testnet/tx/b36218816aabf428655387b3f39769cb3624ee4356ac96a0628cf990b1e21cb7): 22.50 and 19.50 KUSD |
| Same claim again | `Error(Contract, #9)` = `AlreadyClaimed` |

Bond issuer `GDYLLWVWRK4RHKQ7JRNVGXLPZK4OCZIGKDYAELW5WSIQP4GVCLD7OGNT`;
coupon distributor [`CDK4U3FY5HYTQIPHIA3NOR6UWLJDZALIQMM4MJJ7NOU2FCMQNCWBYO7H`](https://stellar.expert/explorer/testnet/contract/CDK4U3FY5HYTQIPHIA3NOR6UWLJDZALIQMM4MJJ7NOU2FCMQNCWBYO7H).
To run it yourself: `npx tsx scripts/testnet-demo.ts <path to the built wasm>`
(needs `stellar` CLI 28). Throwaway keys go to the gitignored `out/`.

## License

Apache-2.0
