// Shared helpers for Cubby scripts: submit classic operations and invoke contracts with
// signatures from more than one account (e.g. the vault's admin and approver).
import {
  Address, BASE_FEE, Contract, Operation, TransactionBuilder, authorizeEntry, rpc,
} from "@stellar/stellar-sdk";

// Public Stellar RPC nodes shed load with errors like "preflight queue full; retry later" or a
// TRY_AGAIN_LATER send status. Those say nothing about the transaction itself, so every RPC call
// that simulates or submits retries them a few times with backoff before giving up.
const TRANSIENT = /queue full|retry later|try again|too many requests|rate limit|\b(429|502|503|504)\b|timeout|timed out|ECONNRESET|socket hang up|fetch failed/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isTransient = (e) => TRANSIENT.test(`${e?.message || ""} ${e?.response?.status || ""}`);
export async function withRetry(fn, { tries = 6, base = 700 } = {}) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const msg = `${e?.message || ""} ${e?.response?.status || ""} ${JSON.stringify(e?.response?.data || "")}`;
      if (i >= tries - 1 || !TRANSIENT.test(msg)) throw e;
      await sleep(base * 2 ** i + Math.random() * 300);
    }
  }
}
if (!rpc.Server.prototype.__cubbyRetry) {
  const P = rpc.Server.prototype;
  for (const m of ["simulateTransaction", "prepareTransaction", "getAccount", "getLatestLedger", "getEvents", "getTransaction"]) {
    const orig = P[m]; if (typeof orig !== "function") continue;
    P[m] = function (...args) { return withRetry(() => orig.apply(this, args)); };
  }
  const send = P.sendTransaction;
  P.sendTransaction = async function (...args) {
    let r;
    for (let i = 0; i < 6; i++) {
      r = await withRetry(() => send.apply(this, args));
      if (r?.status !== "TRY_AGAIN_LATER") return r;
      await sleep(700 * 2 ** i);
    }
    return r;
  };
  P.__cubbyRetry = true;
}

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
