// Cross-chain USDC deposits into a customer's cubby, with Circle CCTP V2.
//
// A payer on another chain (Base Sepolia on testnet) burns USDC with depositForBurnWithHook.
// Circle requires inbound Stellar transfers to mint to the CctpForwarder contract, which then
// forwards the USDC to the `forwardRecipient` strkey in the hook data. Cubby sets that recipient to
// the vault (a C-address, which the forwarder accepts) and appends an integrator payload,
// "cubby:v1:<customerId>", after the strkey. The forwarder ignores the payload; Cubby reads it back
// from the CCTP message to credit the right customer, exactly as a W-address would.
//
// After Circle attests the burn, anyone may call mint_and_forward(message, attestation) on Stellar.
// This server does it when it holds a fee-paying key (the testnet copy), so the payer never needs a
// Stellar wallet.
import { StrKey, scValToNative, xdr, rpc } from "@stellar/stellar-sdk";

export const CCTP = {
  testnet: {
    stellarDomain: 27,
    forwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
    usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    iris: "https://iris-api-sandbox.circle.com",
    sources: [{
      key: "base-sepolia", name: "Base Sepolia", domain: 6, chainId: 84532,
      tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
      usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      rpcUrl: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org",
      faucet: "https://faucet.circle.com",
    }],
  },
  mainnet: {
    stellarDomain: 27,
    forwarder: "CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T",
    usdc: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
    iris: "https://iris-api.circle.com",
    sources: [{
      key: "base", name: "Base", domain: 6, chainId: 8453,
      tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
      usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      rpcUrl: "https://mainnet.base.org", explorer: "https://basescan.org",
    }],
  },
};

const PAYLOAD_PREFIX = "cubby:v1:";
const hex = (b) => Buffer.from(b).toString("hex");

/** A C-address as the 0x-prefixed bytes32 CCTP uses for mintRecipient and destinationCaller. */
export const contractToBytes32 = (c) => `0x${hex(StrKey.decodeContract(c))}`;

/** Hook data for Circle's CctpForwarder: 24 zero bytes, uint32 version 0, uint32 strkey length,
 *  the recipient strkey (UTF-8), then Cubby's payload naming the customer. */
export function buildHookData(recipient, customerId) {
  if (!StrKey.isValidContract(recipient) && !StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidMed25519PublicKey(recipient)) {
    throw new Error("forwardRecipient must be a G, C or M address");
  }
  const key = Buffer.from(recipient, "utf8");
  const head = Buffer.alloc(32);
  head.writeUInt32BE(0, 24);
  head.writeUInt32BE(key.length, 28);
  const payload = customerId === undefined || customerId === null ? Buffer.alloc(0) : Buffer.from(`${PAYLOAD_PREFIX}${BigInt(customerId)}`, "utf8");
  return `0x${hex(Buffer.concat([head, key, payload]))}`;
}

/** Read the hook data back: { recipient, customerId }. */
export function parseHookData(hookHex) {
  const b = Buffer.from(String(hookHex).replace(/^0x/, ""), "hex");
  if (b.length < 32) return null;
  const len = b.readUInt32BE(28);
  if (b.length < 32 + len) return null;
  const recipient = b.subarray(32, 32 + len).toString("utf8");
  const rest = b.subarray(32 + len).toString("utf8");
  const m = rest.match(/^cubby:v1:(\d{1,20})$/);
  return { recipient, customerId: m ? BigInt(m[1]) : null };
}

/** Parse a CCTP V2 message (header 148 bytes + BurnMessageV2 228 bytes + hook data). */
export function parseMessage(msgHex) {
  const b = Buffer.from(String(msgHex).replace(/^0x/, ""), "hex");
  if (b.length < 376) throw new Error("Not a CCTP V2 burn message");
  const u32 = (o) => b.readUInt32BE(o);
  const u256 = (o) => BigInt(`0x${b.subarray(o, o + 32).toString("hex")}`);
  const body = 148;
  return {
    sourceDomain: u32(4),
    destinationDomain: u32(8),
    nonce: `0x${b.subarray(12, 44).toString("hex")}`,
    recipient: `0x${b.subarray(76, 108).toString("hex")}`,
    destinationCaller: `0x${b.subarray(108, 140).toString("hex")}`,
    mintRecipient: `0x${b.subarray(body + 36, body + 68).toString("hex")}`,
    amount: u256(body + 68),
    maxFee: u256(body + 132),
    feeExecuted: u256(body + 164),
    hook: parseHookData(`0x${b.subarray(body + 228).toString("hex")}`),
  };
}

/**
 * Cross-chain deposits: quotes for the pay page, tracking burns, relaying mints, and attributing
 * the forwarder's transfer into the vault to the right customer.
 */
export function createCctp({ network, vault, rpcUrl, books, store, invoke, admin, txUrl, onUpdate }) {
  const cfg = CCTP[network === "mainnet" ? "mainnet" : "testnet"];
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  store.cctp = store.cctp || {};
  const jobs = store.cctp; // burnTxHash → job
  const byStellarTx = new Map(Object.values(jobs).filter((j) => j.stellarTx).map((j) => [j.stellarTx, j]));
  const source = (key) => cfg.sources.find((s) => s.key === key) || cfg.sources[0];

  async function fees(src) {
    const r = await fetch(`${cfg.iris}/v2/burn/USDC/fees/${src.domain}/${cfg.stellarDomain}`);
    if (!r.ok) throw new Error(`Circle fee API answered ${r.status}`);
    return r.json(); // [{ finalityThreshold, minimumFee (bps) }]
  }

  /** Everything the pay page needs to burn on the source chain for this invoice. */
  async function quote(invoice, sourceKey) {
    const src = source(sourceKey);
    const due7 = BigInt(invoice.amount) - BigInt(invoice.paid);
    if (due7 <= 0n) throw Object.assign(new Error("This invoice is already paid."), { status: 409 });
    const due6 = (due7 + 9n) / 10n; // Stellar USDC has 7 decimals, CCTP uses 6
    let bps = 0;
    try {
      const f = await fees(src);
      bps = Number((Array.isArray(f) ? f : f.data || []).find((x) => Number(x.finalityThreshold) === 1000)?.minimumFee ?? 0);
    } catch { /* fall back to the standard (no-fee) transfer below */ }
    const fast = bps > 0;
    // Burn the amount due plus the fast-transfer fee, so what mints covers the invoice.
    // bps of the burn, rounded up, plus one unit of slack.
    const maxFee = fast ? (due6 * BigInt(Math.ceil(bps * 100)) + 999_999n) / 1_000_000n + 1n : 0n;
    const amount = due6 + maxFee;
    return {
      source: src, stellarDomain: cfg.stellarDomain,
      amount: amount.toString(), maxFee: maxFee.toString(), minFinalityThreshold: fast ? 1000 : 2000,
      mintRecipient: contractToBytes32(cfg.forwarder), destinationCaller: contractToBytes32(cfg.forwarder),
      hookData: buildHookData(vault, invoice.customerId), forwarder: cfg.forwarder, vault, customerId: String(invoice.customerId),
    };
  }

  function view(j) {
    const src = source(j.source);
    return { ...j, burnExplorer: `${src.explorer}/tx/${j.burnTx}`, stellarExplorer: j.stellarTx ? txUrl(j.stellarTx) : null };
  }
  const update = (j, patch) => { Object.assign(j, patch, { updatedAt: new Date().toISOString() }); store.save(); onUpdate?.(view(j)); };

  /** Start following a burn: poll Circle for the attestation, then mint and forward on Stellar. */
  function track({ burnTx, sourceKey, invoiceId, customerId }) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(burnTx))) throw Object.assign(new Error("That isn't a transaction hash."), { status: 400 });
    const key = burnTx.toLowerCase();
    if (!jobs[key]) {
      jobs[key] = { burnTx: key, source: source(sourceKey).key, invoiceId: invoiceId || null, customerId: customerId ? String(customerId) : null, status: "burned", createdAt: new Date().toISOString() };
      store.save();
    }
    run(jobs[key]);
    return view(jobs[key]);
  }

  const running = new Set();
  async function run(j) {
    if (running.has(j.burnTx) || ["minted", "failed"].includes(j.status)) return;
    running.add(j.burnTx);
    try {
      const src = source(j.source);
      let msg;
      for (let i = 0; i < 240 && !msg; i++) { // up to ~20 minutes (standard transfers take longer)
        try {
          const r = await fetch(`${cfg.iris}/v2/messages/${src.domain}?transactionHash=${j.burnTx}`);
          if (r.ok) {
            const m = (await r.json()).messages?.[0];
            if (m?.status === "complete" && m.attestation && m.message && m.attestation !== "PENDING") msg = m;
            else if (j.status !== "attesting") update(j, { status: "attesting" });
          }
        } catch { /* try again */ }
        if (!msg) await new Promise((r) => setTimeout(r, 5000));
      }
      if (!msg) return update(j, { status: "failed", error: "Circle hasn't attested this burn yet. It will retry when the server restarts." });
      const parsed = parseMessage(msg.message);
      if (parsed.destinationDomain !== cfg.stellarDomain) return update(j, { status: "failed", error: "That burn isn't headed to Stellar." });
      if (parsed.hook?.recipient !== vault) return update(j, { status: "failed", error: "That burn forwards to a different Stellar address, not this vault." });
      update(j, { status: "attested", amount6: parsed.amount.toString(), fee6: parsed.feeExecuted.toString(), customerId: parsed.hook.customerId?.toString() ?? j.customerId });
      if (!admin) return update(j, { status: "attested", note: "Attested. This copy has no fee key to call mint_and_forward; anyone can relay it." });
      try {
        const r = await invoke({
          source: admin, contractId: cfg.forwarder, method: "mint_and_forward",
          args: [xdr.ScVal.scvBytes(Buffer.from(msg.message.replace(/^0x/, ""), "hex")), xdr.ScVal.scvBytes(Buffer.from(msg.attestation.replace(/^0x/, ""), "hex"))],
        });
        byStellarTx.set(r.hash, j);
        update(j, { status: "minted", stellarTx: r.hash });
      } catch (e) {
        const m = String(e.message);
        if (/already|nonce.*used|#\d+\)/i.test(m) && /used|already/i.test(m)) update(j, { status: "minted", note: "Someone else relayed the mint first." });
        else update(j, { status: "failed", error: `mint_and_forward failed: ${m.slice(0, 300)}` });
      }
    } finally { running.delete(j.burnTx); }
  }
  // Resume anything that was in flight when the server stopped.
  for (const j of Object.values(jobs)) if (!["minted", "failed"].includes(j.status)) setTimeout(() => run(j), 3000);

  /** Watcher hook: credit the forwarder's transfer into the vault to the customer in the hook data. */
  async function attribute(e) {
    if (e.from !== cfg.forwarder) return null;
    const known = byStellarTx.get(e.txHash);
    if (known?.customerId) return BigInt(known.customerId);
    // Relayed by someone else: read the CCTP message from the transaction itself.
    const tx = await server.getTransaction(e.txHash);
    let env = tx.envelopeXdr;
    if (typeof env === "string") env = xdr.TransactionEnvelope.fromXDR(env, "base64");
    // stellar-sdk 17 exposes XDR fields as properties.
    const inner = env.feeBump ? env.feeBump.tx.innerTx.v1 : env.v1 || env.v0;
    for (const op of inner?.tx?.operations || []) {
      if (op.body?.type !== "invokeHostFunction") continue;
      const fn = op.body.invokeHostFunctionOp.hostFunction;
      if (fn.type !== "hostFunctionTypeInvokeContract") continue;
      if (String(fn.invokeContract.functionName) !== "mint_and_forward") continue;
      const message = scValToNative(fn.invokeContract.args[0]);
      const parsed = parseMessage(Buffer.from(message).toString("hex"));
      if (parsed.hook?.recipient === vault && parsed.hook.customerId !== null) {
        const src = cfg.sources.find((x) => x.domain === parsed.sourceDomain);
        byStellarTx.set(e.txHash, { source: src?.key, customerId: String(parsed.hook.customerId) });
        return parsed.hook.customerId;
      }
    }
    return null;
  }

  /** "Base Sepolia" when this Stellar transaction was a cross-chain mint into the vault. */
  const viaFor = (stellarTx) => {
    const j = byStellarTx.get(stellarTx);
    return j ? `${source(j.source).name} via CCTP` : null;
  };

  return { config: cfg, quote, track, viaFor, view: (h) => (jobs[String(h).toLowerCase()] ? view(jobs[String(h).toLowerCase()]) : null), attribute, sources: cfg.sources };
}
