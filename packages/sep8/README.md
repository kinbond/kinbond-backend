# @kinbond/sep8

[SEP-8](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0008.md)
approval logic for regulated assets on Stellar, with no HTTP framework and no
opinion about who may hold your asset. You supply the rules; the package
handles the transaction work every SEP-8 issuer has to get right:

- parsing what the wallet sent, and refusing what the issuer must never sign
  (fee bumps, issuer-sourced ops it didn't write, extra ops touching the
  asset, preconditions it can't reason about);
- wrapping a plain payment in the issuer-signed **authorization sandwich**,
  or checking a sandwich sent back is exactly the one it builds and signing
  it once (a second issuer signature fails as `txBAD_AUTH_EXTRA`);
- checking both trustlines on the ledger, refusing to sign for a frozen or
  never-admitted holder (the sandwich would quietly authorize it);
- **holding limits that count approvals not yet settled**, so two approvals
  seconds apart can't together push a receiver over its limit;
- answering `pending` instead of failing when Horizon is down or rate
  limiting.

It was extracted from [Kinbond](https://github.com/kinbond/kinbond-backend),
whose approval server runs on it, and is tested here against a different
asset (an allowlisted stablecoin) to keep it general.

> Version 0.x, not audited, not yet on npm. Use it from this repository for now.

## The asset it's for

A classic asset with `AUTH_REQUIRED | AUTH_REVOCABLE`, whose holders'
trustlines rest in `AUTHORIZED_TO_MAINTAIN_LIABILITIES`: they can hold it but
not move it. A transfer only works inside a transaction the issuer signs:

```
0  issuer  SetTrustLineFlags(sender,   +AUTHORIZED, -MAINTAIN)
1  issuer  SetTrustLineFlags(receiver, +AUTHORIZED, -MAINTAIN)
2  sender  Payment(receiver, asset, amount)
3  issuer  SetTrustLineFlags(receiver, +MAINTAIN, -AUTHORIZED)
4  issuer  SetTrustLineFlags(sender,   +MAINTAIN, -AUTHORIZED)
```

## Use

```ts
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { actionRequired, approve, horizonLedger, rejected, Reservations, type TransferRule } from "@kinbond/sep8";

const asset = { code: "RUSD", issuer: "G..." };
// `kyc` stands for your own records of who is verified.
const onAllowlist: TransferRule = async ({ from, to }) =>
  !(await kyc.isVerified(from))
    ? actionRequired("verify your identity first", `https://issuer.example/kyc?account=${from}`, ["email_address"])
    : !(await kyc.isVerified(to))
      ? rejected("receiver is not eligible")
      : null;

const config = {
  asset,
  signer: Keypair.fromSecret(process.env.ISSUER_SECRET!),
  networkPassphrase: Networks.TESTNET,
  ledger: horizonLedger("https://horizon-testnet.stellar.org", asset.code, asset.issuer),
  rules: [onAllowlist],
  holdingLimit: () => 10_000n * 10_000_000n, // stroops; return null for no limit
  reservations: new Reservations(), // one per process
  maxTxLifetimeSecs: 300,
  baseFee: 100,
};

// In your POST /tx-approve handler:
const response = await approve(body.tx, config);
reply(response.status === "rejected" ? 400 : 200, response);
```

A `TransferRule` gets `{ from, to, amount }` (G accounts, amount in stroops)
and returns a refusal (`rejected`, `pending`, `actionRequired`) or `null` to
let the next rule decide. Rules run in order, after the structural checks
and before any ledger read, so they should use only the issuer's own records.

## What it doesn't do

- **Serve HTTP.** `approve` takes the transaction XDR and returns the SEP-8
  response; status codes and body parsing are yours.
- **KYC.** Rules ask your records; the package keeps none.
- **Share reservations across processes.** `Reservations` is in memory.
  Behind a load balancer each instance sees only its own approvals.

## Test

```bash
npm test -w @kinbond/sep8
```

## License

Apache-2.0
