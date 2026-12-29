# Changelog

All notable changes to this repository. Versions follow semver; 0.x means
the interface may still change.

## [Unreleased]

### Added
- `@kinbond/sep8` (`packages/sep8`), an npm workspace package holding the
  approval logic that isn't specific to the bond, for any regulated asset:
  envelope checks, the authorization sandwich, trustline and holding-limit
  checks, reservations for unsettled approvals, and the Horizon reads. The
  issuer's rules plug in as functions, and holding limits are per account.
  Tested on its own against a non-bond asset.
- `@kinbond/sep8-check` (`packages/sep8-check`), a command-line tool and
  library that probes a SEP-8 approval server on testnet for transactions
  it should never sign: 13 safety checks, most built from altered copies of the
  server's own revision, and 4 interoperability checks. No keys needed and
  nothing is submitted.

### Changed
- `src/sep8.ts` now holds only the bond's rules and calls the package. The
  server's answers are unchanged: every existing approval test passes as
  before.

## [0.2.0] - 2026-12-13

### Added
- SEP-10 web authentication (`GET`/`POST /auth`) with its own signing key,
  published in `stellar.toml`. Onboarding requires a token for the account
  being onboarded, so nobody can onboard an account they don't control.
  Existing accounts must meet their medium threshold. Challenges are held to
  their stated expiry, without the SDK's 5-minute grace.
- Postgres investor register (`DATABASE_URL`) with an append-only audit log
  of every change, enforced by a trigger. Onboarding inserts atomically and
  only when absent, and seeding never overrides an admin decision.
- Admin API (`KINBOND_ADMIN_TOKEN`): list, approve, freeze and read the
  audit log. Approve and freeze change the trustline on-chain first and
  leave the register untouched if that fails.
- The investor CLI drives a remote server's admin API
  (`KINBOND_ADMIN_URL`), and `investor events` prints the audit log.
- Render blueprint (`render.yaml`) and the demo bond's committed config:
  policy, seed register and published coupon snapshots.
- `KINBOND_REGISTRY_SEED`: start the register from a seed file when the
  live one doesn't exist yet.
- The server takes its public URL from `RENDER_EXTERNAL_URL` when hosted, and
  points the onboarding link at itself.
- `GET /coupons` and `GET /coupons/:period[?holder=]` serve published
  coupon snapshots, so a wallet can fetch a holder's claim and proof.
- `scripts/redemption-demo.ts`: redemption at maturity run end to end on
  testnet with a short-dated bond (a holder redeems, a straggler is clawed
  back into escrow and paid), recorded in `docs/redemption-run.json`.

### Fixed
- A Horizon outage made `/tx-approve` answer `500 internal error`. A
  network failure, timeout (now 10 s per attempt), 5xx or 429 while reading
  trustlines now answers SEP-8 `pending` with a 30-second retry, and is
  logged. Refusals the register decides are never turned into `pending`
  (#14).
- Two approvals to the same receiver a few seconds apart both saw the old
  balance, so together they could exceed `maxHolding`. Approved, unsettled
  transfers are now reserved against the receiver's cap and the sender's
  balance until their `maxTime`, or until the source account's sequence
  number shows they were used. In memory, for one server process (#13).

## [0.1.0] - 2026-11-29

### Added
- SEP-8 approval logic. It revises a plain bond payment into the
  issuer-signed authorization sandwich, or checks and signs a sandwich sent
  back without double-signing. It refuses issuer-sourced transactions and
  operations, DEX trades and path payments through the bond, frozen or
  unadmitted trustlines, and transfers outside the policy (residency,
  lockup, holding cap, closed register).
- HTTP server: `POST /tx-approve`, the onboarding action, and a
  `stellar.toml` declaring the asset regulated.
- Investor CLI to admit or freeze holders on-chain and in the register.
- Coupon snapshot: reads the closed register from Horizon and writes each
  holder's coupon and Merkle proof.
- Testnet end-to-end script and its recorded run.

### Fixed
- The onboarding action could overwrite an existing investor record,
  turning a frozen investor's `rejected` status back into `pending`. It now
  only creates records.
