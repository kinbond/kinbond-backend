# Roadmap

What's next, roughly in order. Each item becomes issues when it's picked up.

## Next

- **Authenticate onboarding with SEP-10.** The SEP-8 action endpoint
  accepts submissions for any account (see SECURITY.md). It should require
  a SEP-10 token for that account.
- **Delivery versus payment.** Approve a secondary trade as one
  transaction: bond one way, USDC the other, so neither side can walk off
  with both.
- **Log every approval decision.** The register's audit log records who
  was approved or frozen. Also record each `/tx-approve` answer (the
  request, the verdict, the policy version) in the same append-only way.
- **KYC provider adapter.** A `Registry` backed by a real KYC provider,
  through SEP-12, instead of the operator CLI.

## Later

- Submit `open_period` straight from the snapshot tool, after a dry-run
  diff against the previous period.
- Rate limiting and request logging on `/tx-approve`.
- A deployment guide (container image, secrets handling for the issuer key).
- Run the end-to-end testnet script on a schedule in CI, so a protocol or
  SDK change that breaks the flow shows up within a day.
