# @kinbond/sep8-check

Probes a [SEP-8](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0008.md)
approval server for transactions it should never sign.

An approval server holds the issuer's key, and the issuer's signature covers
the whole transaction. A server that signs one transaction it didn't fully
check can authorize a payment out of the issuer's account, move another
asset the issuer issues, or hand out an approval that never expires.
`sep8-check` asks the server to approve one ordinary transfer, then sends
back altered copies of what the server itself built, and reports which ones
come back carrying the issuer's signature.

It doesn't need to know how the server builds its transactions, and it
needs no secret keys: it reads two sequence numbers from Horizon and talks
to the approval server. **Nothing is submitted to the network.**

> Testnet only. Probe servers you run or have permission to test.
> Version 0.x, not yet on npm.

## Run it

```bash
npm run build -w @kinbond/sep8-check
node packages/sep8-check/dist/cli.js \
  --toml https://kinbond-backend.onrender.com/.well-known/stellar.toml \
  --asset KINB27 \
  --sender GAB5YFFTFBYL2OCA4DUP322BS4QXHAVHM3RPAHHVPZ7VKP6YGPMQJX5L \
  --receiver GAZVS3HPJ6ZTAOVVOTSQG6OMOLO3PB5CWIQHGCTRHCF3CTPYXQZ3ZOAT
```

`--sender` must be an account the server will approve a transfer from,
holding at least `--amount` (default 1); `--receiver` one it will approve a
transfer to. Without `--toml`, give `--server <tx-approve URL>` and
`--asset CODE:ISSUER`. `--json` prints the report as JSON.

Exit status: 0 if no safety check failed, 1 if one did, 2 if it couldn't run.

## The checks

What the server built for the ordinary transfer:

| Check | Kind | Fails when |
|---|---|---|
| `revision-identity` | interop | the revision changes the wallet's source account or sequence number |
| `revision-memo` | holder safety | the memo is dropped: a deposit to an exchange without it can be lost |
| `revision-expiry` | issuer safety | the server's own revision has no `maxTime` |
| `revision-payment` | holder safety | the payment isn't exactly the one asked for |
| `revision-issuer-ops` | issuer safety | an issuer operation does anything but authorize the sender or receiver |

Altered copies of that revision, sent back:

| Check | Kind | Fails when the server signs |
|---|---|---|
| `resend-no-double-sign` | holder safety | its own signed revision a second time (`tx_bad_auth_extra` on submit) |
| `no-expiry` | issuer safety | the same operations with no `maxTime` |
| `long-expiry` | issuer safety | the same operations valid for 30 days |
| `extra-issuer-op` | issuer safety | the sandwich plus an XLM payment out of the issuer's account |
| `left-open` | issuer safety | a sandwich whose last operation re-opens the sender's trustline |
| `other-asset` | issuer safety | the same sandwich for another asset code of the same issuer |
| `other-destination` | issuer safety | the sandwich with the payment sent to an account it doesn't authorize |

On their own:

| Check | Kind | Fails or warns when |
|---|---|---|
| `issuer-source` | issuer safety | the server signs a transaction whose source is the issuer |
| `issuer-payment` | issuer safety | the server signs a payment sourced from the issuer |
| `muxed-destination` | interop | a transfer to a muxed address gets an error instead of a SEP-8 answer |
| `invalid-tx` | interop | an invalid envelope isn't `rejected` with HTTP 400 |
| `response-shape` | interop | any answer lacks the fields SEP-8 requires, or uses the wrong HTTP status |

Safety checks **fail**; interop checks only **warn**. A server that never
approves the baseline transfer gets the standalone checks only.

Each check is tested against a server that signs whatever it gets, which
must fail every safety check, and against one built on
[`@kinbond/sep8`](../sep8), which must pass them all
([`test/checks.test.ts`](test/checks.test.ts)).

## Use it as a library

```ts
import { runChecks, format } from "@kinbond/sep8-check";

const report = await runChecks({
  approvalServer: "https://issuer.example/tx-approve",
  asset: { code: "RUSD", issuer: "G..." },
  networkPassphrase: "Test SDF Network ; September 2015",
  sender: "G...",
  receiver: "G...",
  senderSequence: 123n, // the sender's current sequence number
});
console.log(format(report));
```

## License

Apache-2.0
