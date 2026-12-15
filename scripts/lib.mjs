// Shared helpers for Cubby scripts: submit classic operations and invoke contracts with
// signatures from more than one account (e.g. the vault's admin and approver).
import {
  Address, BASE_FEE, Contract, Operation, TransactionBuilder, authorizeEntry, rpc,
} from "@stellar/stellar-sdk";

export function chain({ rpcUrl, passphrase }) {
  const server = new rpc.Server(rpcUrl);

  async function send(tx) {
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
    const res = await server.pollTransaction(sent.hash, { attempts: 40 });
    if (res.status !== "SUCCESS") throw new Error(`tx ${sent.hash} ended ${res.status}`);
    return { hash: sent.hash, result: res };
  }

  /** Submit classic operations signed by `source` plus any extra signers. */
  async function classic(source, ops, extraSigners = []) {
    const acct = await server.getAccount(source.publicKey());
    const b = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: passphrase }).setTimeout(120);
    for (const op of ops) b.addOperation(op);
    const tx = b.build();
    tx.sign(source, ...extraSigners);
    return send(tx);
  }

  /**
   * Invoke a contract. `source` pays and authorises as the transaction source; any other
   * address the contract calls require_auth() on must be in `signers`.
   */
  async function invoke({ source, contractId, method, args = [], signers = [] }) {
    const build = (op) =>
      server.getAccount(source.publicKey()).then((acct) =>
        new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: passphrase }).addOperation(op).setTimeout(120).build());

    const plain = await build(new Contract(contractId).call(method, ...args));
    const sim = await server.simulateTransaction(plain);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);

    const entries = sim.result?.auth ?? [];
    // stellar-sdk 17 exposes XDR fields as properties (entry.credentials.type), not methods.
    const isAddressAuth = (e) => e.credentials.type !== "sorobanCredentialsSourceAccount";
    const signerOf = (e) => {
      const c = e.credentials;
      const a = c.address ?? c.addressV2 ?? c.addressWithDelegates?.addressCredentials;
      return Address.fromScAddress(a.address).toString();
    };
    const needsSigning = entries.some(isAddressAuth);
    let tx;
    if (!needsSigning) {
      tx = rpc.assembleTransaction(plain, sim).build();
    } else {
      const until = (await server.getLatestLedger()).sequence + 120;
      const signed = await Promise.all(entries.map((entry) => {
        if (!isAddressAuth(entry)) return entry;
        const who = signerOf(entry);
        const kp = signers.find((k) => k.publicKey() === who);
        if (!kp) throw new Error(`${method} needs a signature from ${who}`);
        return authorizeEntry(entry, kp, until, passphrase);
      }));
      const op = Operation.invokeContractFunction({ contract: contractId, function: method, args, auth: signed });
      const withAuth = await build(op);
      const sim2 = await server.simulateTransaction(withAuth);
      if (rpc.Api.isSimulationError(sim2)) throw new Error(`simulation failed: ${sim2.error}`);
      tx = rpc.assembleTransaction(withAuth, sim2).build();
    }
    tx.sign(source);
    const out = await send(tx);
    return { ...out, returnValue: out.result.returnValue };
  }

  /** Read-only contract call. */
  async function read({ source, contractId, method, args = [] }) {
    const acct = await server.getAccount(source);
    const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(new Contract(contractId).call(method, ...args)).setTimeout(30).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);
    return sim.result.retval;
  }

  return { server, send, classic, invoke, read };
}
