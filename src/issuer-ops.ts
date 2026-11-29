// Issuer-side trustline actions that are not transfers: admitting a holder
// into the resting state, and freezing one.
import { Asset, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

export type TrustlineAction = "admit" | "freeze";

export async function setHolderState(args: {
  horizonUrl: string;
  networkPassphrase: string;
  issuer: Keypair;
  asset: Asset;
  holder: string;
  action: TrustlineAction;
}): Promise<string> {
  const server = new Horizon.Server(args.horizonUrl);
  const acct = await server.loadAccount(args.issuer.publicKey());
  const flags =
    args.action === "admit"
      ? // resting state: can hold and reduce liabilities, cannot send or receive
        { authorized: false, authorizedToMaintainLiabilities: true }
      : // frozen: nothing, and the approval server will refuse to sandwich it
        { authorized: false, authorizedToMaintainLiabilities: false };
  const tx = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: args.networkPassphrase })
    .addOperation(Operation.setTrustLineFlags({ trustor: args.holder, asset: args.asset, flags }))
    .setTimeout(120)
    .build();
  tx.sign(args.issuer);
  const res = await server.submitTransaction(tx);
  return res.hash;
}
