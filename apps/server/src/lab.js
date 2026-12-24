// Vault Lab: real attacks on the live testnet vault, refused by the contract and recorded on chain.
//
// For each attack the lab builds two calls against the same vault, at the same moment:
//   1. the honest twin: the correct call (right key, right signature, right amount). It must pass a
//      simulation, or the lab proves nothing.
//   2. the attack: the same call with one thing changed (a missing or forged signature, a tampered
//      amount or recipient, a replayed nonce, a limit exceeded).
// The attack is first judged by Stellar RPC with signatures enforced, then submitted to the network
// with the honest twin's resources, so the contract refuses it inside a real ledger and the failed
// transaction can be opened on Stellar Expert.
//
// Testnet only. Post-quantum signatures here come from the vault's published testnet demo key
// (deployments/testnet.json), never a mainnet key. The mainnet copy does not mount the lab at all.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  BASE_FEE, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, authorizeEntry, nativeToScVal, rpc,
  scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { outflowMessage, pqKeypair, pqSign } from "cubby-sdk";

export const ATTACKS = [
  {
    id: "control",
    title: "Honest refund (control)",
    what: "A correctly signed refund above the approval limit. It must pass, or the lab proves nothing.",
    rule: "Shows the vault accepts the real thing",
    test: "pq_signature_approves_a_large_refund_without_the_classical_approver",
    control: true,
  },
  {
    id: "no-pq",
    title: "Large refund with no approval",
    what: "The admin key alone tries to refund more than the approval limit.",
    rule: "Above the limit, a post-quantum signature is required",
    test: "pq_mode_rejects_a_large_outflow_with_no_signature",
    expect: /Contract, #4/,
  },
  {
    id: "tamper-amount",
    title: "Change the amount after signing",
    what: "The approver signs a refund, then the amount is raised before it is sent.",
    rule: "The signature covers the exact amount",
    test: "pq_signature_for_a_different_amount_or_recipient_is_rejected",
    expect: /Crypto/,
  },
  {
    id: "tamper-to",
    title: "Redirect the money",
    what: "The approver signs a refund to one address, then the recipient is swapped for another.",
    rule: "The signature covers the exact recipient",
    test: "pq_signature_for_a_different_amount_or_recipient_is_rejected",
    expect: /Crypto/,
  },
  {
    id: "replay",
    title: "Reuse an old approval",
    what: "A signature made for an approval the vault has already used (the previous nonce) is sent again.",
    rule: "Each approval works once",
    test: "pq_signature_cannot_be_replayed",
    expect: /Crypto/,
  },
  {
    id: "wrong-key",
    title: "Sign with a different post-quantum key",
    what: "A brand-new ML-DSA-65 key, not the one registered in the vault, signs the refund.",
    rule: "Only the registered approver key counts",
    test: "pq_signature_from_another_key_is_rejected",
    expect: /Crypto/,
  },
  {
    id: "over-limit",
    title: "Go past the daily limit",
    what: "A properly approved refund that would take the day's outflows over the vault's daily cap.",
    rule: "Even approved outflows stop at the daily limit",
    test: "daily_limit_blocks_then_resets_next_day",
    expect: /Contract, #2/,
  },
  {
    id: "forged-admin",
    title: "Refund without the admin's key",
    what: "Someone without the admin key forges the admin's signature on a small refund.",
    rule: "Every outflow needs the admin's signature",
    test: "outflow_without_admin_signature_fails",
    expect: /Auth/,
  },
  {
    id: "negative",
    title: "Refund a negative amount",
    what: "A refund of minus one unit, the classic trick to pull money in instead of out.",
    rule: "Amounts must be positive",
    test: "rejects_zero_and_negative_amounts",
    expect: /Contract, #1/,
  },
];

const fmtUnits = (u) => (Number(BigInt(u)) / 1e7).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Plain-language reading of a Soroban host error. */
export function explain(raw) {
  const s = String(raw || "");
  if (/Contract, #1\b/.test(s)) return "InvalidAmount: amounts must be positive";
  if (/Contract, #2\b/.test(s)) return "OverDailyLimit: today's outflow cap is reached";
  if (/Contract, #4\b/.test(s)) return "PqSignatureRequired: this needs the post-quantum approver";
  if (/Crypto/.test(s)) return "ML-DSA-65 signature check failed";
  if (/Auth/.test(s)) return "Authorization failed: the admin did not sign";
  if (/Contract, #10\b/.test(s)) return "The token contract refused: the vault's balance is too low";
  if (/Contract, #13\b/.test(s)) return "The token contract refused: the recipient can't hold this token";
  const m = s.match(/Error\([^)]*\)/);
  return m ? m[0] : s.split("\n")[0].slice(0, 140);
}

/** True for auth that the transaction source gives by signing the transaction itself. */
function isSourceAuth(e) {
  const c = typeof e.credentials === "function" ? e.credentials() : e.credentials;
  const name = c?.type ?? (typeof c?.switch === "function" ? c.switch().name : undefined);
  return name === "sorobanCredentialsSourceAccount";
}

export function createLab({ server, passphrase, vault, tokens, admin, outsider, demoSeed, onChainKeyHex, dataDir, txUrl }) {
  const file = path.join(dataDir, "lab.json");
  let log = { runs: [] };
  try { log = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const persist = () => { try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(log)); } catch { /* ignore */ } };

  const demo = demoSeed ? pqKeypair(Buffer.from(demoSeed, "hex")) : null;
  const demoMatches = !!demo && !!onChainKeyHex && Buffer.from(demo.publicKey).toString("hex") === onChainKeyHex;
  const available = !!admin && !!tokens?.length && demoMatches;
  const unavailable = !admin ? "This copy has no admin key, so it can't send transactions."
    : !demoMatches ? "The vault's post-quantum key doesn't match the published testnet demo key."
    : !tokens?.length ? "No test token configured." : null;

  const read = async (method, args = [], contract = vault) => {
    const acct = await server.getAccount(admin.publicKey());
    const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract, function: method, args, auth: [] })).setTimeout(30).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    return scValToNative(sim.result.retval);
  };

  const sigVal = (bytes) => (bytes ? nativeToScVal(Buffer.from(bytes), { type: "bytes" }) : xdr.ScVal.scvVoid());
  let token = tokens?.[0];
  const refundArgs = ({ customerId, to, amount, sig }) => [
    nativeToScVal(token, { type: "address" }), nativeToScVal(BigInt(customerId), { type: "u64" }),
    nativeToScVal(to, { type: "address" }), nativeToScVal(amount, { type: "i128" }), sigVal(sig),
  ];
  const sign = (kp, p) => pqSign(outflowMessage({ vault, action: "refund", token, ...p }), kp.secretKey);

  async function build(source, args, auth) {
    const acct = await server.getAccount(source.publicKey());
    return new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: vault, function: "refund", args, auth }))
      .setTimeout(90).build();
  }

  /** The same auth entry, made for different call arguments (the admin honestly signs the attack call). */
  function withArgs(e, args) {
    const c = xdr.SorobanAuthorizationEntry.fromXDR(e.toXDR());
    if (c.rootInvocation?.function?.contractFn) c.rootInvocation.function.contractFn.args = args;
    return c;
  }

  /** Sign any address-credential auth entries: with `kp`, or with a stranger's key to forge it. */
  async function signAuth(entries, kp) {
    const until = (await server.getLatestLedger()).sequence + 100;
    return Promise.all(entries.map((e) => (isSourceAuth(e) ? e : authorizeEntry(e, kp, until, passphrase))));
  }

  /** Simulate a call in record mode to learn its auth entries and resources. */
  async function recordSim(source, args) {
    const sim = await server.simulateTransaction(await build(source, args, []));
    if (rpc.Api.isSimulationError(sim)) throw new Error(`The honest version didn't pass, so the lab can't run: ${explain(sim.error)}`);
    return sim;
  }

  async function prepare(id) {
    const smallOnly = id === "forged-admin" || id === "negative";
    let policy = null;
    let best = null;
    for (const t of tokens) {
      const p = await read("policy", [nativeToScVal(t, { type: "address" })]).catch(() => null);
      if (!p) continue;
      const bal = BigInt(await read("balance", [nativeToScVal(vault, { type: "address" })], t).catch(() => 0n));
      if (bal > (smallOnly ? 1n : BigInt(p.approval_threshold) + 1n)) { policy = p; token = t; break; }
      if (!best || bal > best.bal) best = { t, p, bal };
    }
    if (!policy) {
      const need = best ? BigInt(best.p.approval_threshold) + 2n - best.bal : 0n;
      throw new Error(best
        ? `The vault holds too little test money for this attack's honest twin (a refund just above the ${fmtUnits(best.p.approval_threshold)} approval limit). Pay about ${fmtUnits(need)} more test dollars into any cubby, then run it again.`
        : "No token on this vault has a payout policy.");
    }
    const nonce = BigInt(await read("pq_nonce"));
    const threshold = BigInt(policy.approval_threshold);
    const daily = BigInt(policy.daily_limit);
    const to = (outsider ?? admin).publicKey(); // an account that holds the token
    const customerId = 1n;
    const big = threshold + 1n;           // just above the approval limit
    const small = 1n; // well below it
    const honestBig = { customerId, to, amount: big, nonce, sig: null };
    honestBig.sig = sign(demo, honestBig);

    let source = admin, twin = honestBig, attack, signer = admin;
    switch (id) {
      case "control": attack = honestBig; break;
      case "no-pq": attack = { ...honestBig, sig: null }; break;
      case "tamper-amount": attack = { ...honestBig, amount: big * 10n }; break;
      case "tamper-to": attack = { ...honestBig, to: outsider ? admin.publicKey() : Keypair.random().publicKey() }; break;
      case "replay": {
        if (nonce === 0n) throw new Error("The vault hasn't used an approval yet, so there's nothing to replay.");
        const old = { ...honestBig, nonce: nonce - 1n };
        attack = { ...honestBig, sig: sign(demo, old) };
        break;
      }
      case "wrong-key": attack = { ...honestBig, sig: sign(pqKeypair(crypto.randomBytes(32)), honestBig) }; break;
      case "over-limit": {
        const amount = daily + 1n;
        const p = { customerId, to, amount, nonce };
        attack = { ...p, sig: sign(demo, p) };
        break;
      }
      case "forged-admin": {
        if (!outsider) throw new Error("This copy has no second funded account to attack from.");
        source = outsider;
        twin = { customerId, to, amount: small, nonce, sig: null };
        attack = twin;
        signer = Keypair.random(); // not the admin
        break;
      }
      case "negative": twin = { customerId, to, amount: small, nonce, sig: null }; attack = { ...twin, amount: -1n }; break;
      default: throw new Error("Unknown attack.");
    }
    return { source, twin, attack, signer, nonce };
  }

  let busy = false;
  let lastRunAt = 0;

  async function run(id) {
    const def = ATTACKS.find((a) => a.id === id);
    if (!def) throw Object.assign(new Error("Unknown attack."), { status: 404 });
    if (!available) throw Object.assign(new Error(unavailable), { status: 503 });
    if (busy || Date.now() - lastRunAt < 4000) throw Object.assign(new Error("The lab is running another attack. Try again in a few seconds."), { status: 429 });
    busy = true;
    try {
      const { source, twin, attack, signer } = await prepare(id);

      // 1. The honest twin must pass.
      const twinSim = await recordSim(source, refundArgs(twin));
      const twinAuth = await signAuth(twinSim.result?.auth ?? [], admin);
      const twinTx = await build(source, refundArgs(twin), twinAuth);
      const twinCheck = await server.simulateTransaction(twinTx, undefined, "enforce");
      if (rpc.Api.isSimulationError(twinCheck)) throw new Error(`The honest version didn't pass, so the lab can't run: ${explain(twinCheck.error)}`);

      if (def.control) {
        const entry = { id, at: new Date().toISOString(), verdict: "accepted", reason: "Honest call passes with signatures enforced (simulated, not sent).", hash: null, ledger: null };
        log.runs.unshift(entry); log.runs = log.runs.slice(0, 500); persist();
        return entry;
      }

      // 2. The attack, judged with signatures enforced against the live vault.
      const attackAuth = await signAuth((twinSim.result?.auth ?? []).map((e) => withArgs(e, refundArgs(attack))), signer);
      const attackTx0 = await build(source, refundArgs(attack), attackAuth);
      const verdictSim = await server.simulateTransaction(attackTx0, undefined, "enforce");
      const refusedInSim = rpc.Api.isSimulationError(verdictSim);
      const simReason = refusedInSim ? verdictSim.error : null;

      // 3. Send it anyway, with the honest twin's footprint and generous resources, so the
      //    contract refuses it inside a ledger.
      const td = twinCheck.transactionData.build();
      const res = td.resources;
      const data = new SorobanDataBuilder(td)
        .setResources(Math.min(Number(res.instructions) * 2 + 2_000_000, 100_000_000), Number(res.diskReadBytes), Number(res.writeBytes))
        .setResourceFee(BigInt(twinCheck.minResourceFee) * 3n + 1_000_000n)
        .build();
      const acct = await server.getAccount(source.publicKey());
      const tx = new TransactionBuilder(acct, { fee: (BigInt(BASE_FEE) + BigInt(data.resourceFee)).toString(), networkPassphrase: passphrase })
        .addOperation(Operation.invokeContractFunction({ contract: vault, function: "refund", args: refundArgs(attack), auth: attackAuth }))
        .setSorobanData(data).setTimeout(90).build();
      tx.sign(source);
      const sent = await server.sendTransaction(tx);
      let hash = sent.hash, ledger = null, onChain = "not sent";
      if (sent.status === "ERROR") {
        onChain = "rejected before inclusion";
      } else {
        const r = await server.pollTransaction(sent.hash, { attempts: 30 });
        ledger = r.ledger ?? null;
        onChain = r.status === "SUCCESS" ? "ACCEPTED" : r.status === "FAILED" ? "failed in ledger" : String(r.status);
      }
      const accepted = onChain === "ACCEPTED";
      const entry = {
        id, at: new Date().toISOString(),
        verdict: accepted ? "ACCEPTED" : "refused",
        reason: simReason ? explain(simReason) : "refused",
        expected: def.expect ? def.expect.test(String(simReason)) : true,
        hash: sent.status === "ERROR" ? null : hash, ledger, onChain,
        explorer: sent.status === "ERROR" ? null : txUrl(hash),
      };
      log.runs.unshift(entry); log.runs = log.runs.slice(0, 500); persist();
      return entry;
    } finally {
      busy = false;
      lastRunAt = Date.now();
    }
  }

  function view() {
    const last = new Map();
    const count = new Map();
    for (const r of log.runs) { if (!last.has(r.id)) last.set(r.id, r); count.set(r.id, (count.get(r.id) || 0) + 1); }
    const attacks = ATTACKS.map(({ expect, ...a }) => ({ ...a, last: last.get(a.id) || null, runs: count.get(a.id) || 0 }));
    const real = log.runs.filter((r) => r.id !== "control");
    return {
      available, unavailable, vault, token,
      totals: {
        refusedExpected: ATTACKS.filter((a) => !a.control && last.get(a.id)?.verdict === "refused" && last.get(a.id)?.expected).length,
        attacks: ATTACKS.filter((a) => !a.control).length,
        accepted: real.filter((r) => r.verdict === "ACCEPTED").length,
        onChain: real.filter((r) => r.ledger).length,
        runs: log.runs.length,
      },
      attacks,
    };
  }

  return { run, view, available };
}

