// x402 pay-per-call billing where every API key pays into its own cubby (W-address).
//
// Uses the official x402 packages (@x402/core, @x402/express, @x402/stellar, @x402/fetch) with a
// small extension for W-addresses, which @x402/stellar 2.34 doesn't accept yet:
//  - the client's input check only allows G, C and M as payTo, so we validate the vault's C-address
//    part of a W-address instead (the payment itself is built for the full W-address);
//  - the facilitator's simulation check expects the transfer event's data to be a bare amount, but a
//    transfer to a W-address emits `to` = the vault's C-address with data {amount, to_muxed_id}
//    (CAP-67), so we check those fields instead.
// Both changes are written up as an upstream patch in docs/x402-w-addresses.md.
import { x402ResourceServer, paymentMiddleware } from "@x402/express";
import { x402Facilitator } from "@x402/core/facilitator";
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactStellarScheme as ServerScheme } from "@x402/stellar/exact/server";
import { ExactStellarScheme as FacilitatorScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ClientScheme } from "@x402/stellar/exact/client";
import { createEd25519Signer } from "@x402/stellar";
import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";

/** A contract event's contractId as a C-address (an xdr ContractId from RPC, or raw bytes). */
function contractAddress(id) {
  if (id instanceof Uint8Array) return StrKey.encodeContract(Buffer.from(id));
  return Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(id)).toString();
}
import { cubbyAddress, splitMuxed } from "cubby-sdk";

const bad = (reason, payer) => ({ isValid: false, invalidReason: reason, payer });

/** Facilitator that also understands transfers to W-addresses. */
export class CubbyFacilitatorScheme extends FacilitatorScheme {
  validateSimulationEvents(events, fromAddress, toAddress, expectedAmount, expectedAsset) {
    if (!String(toAddress).startsWith("W")) return super.validateSimulationEvents(events, fromAddress, toAddress, expectedAmount, expectedAsset);
    const dest = splitMuxed(toAddress);
    const transfers = [];
    for (const d of events) {
      const ev = d.event;
      // stellar-sdk 17 exposes XDR fields as properties, as @x402/stellar itself reads them.
      if (ev.type.name !== "contract") continue;
      const body = ev.body.v0;
      const topics = body.topics;
      if (topics.length < 3 || topics[0].type !== "scvSymbol" || topics[0].sym.toString() !== "transfer") return bad("invalid_exact_stellar_payload_event_not_transfer", fromAddress);
      if (!ev.contractId) return bad("invalid_exact_stellar_payload_event_missing_contract_id", fromAddress);
      const contract = contractAddress(ev.contractId);
      if (contract !== expectedAsset) return bad("invalid_exact_stellar_payload_event_wrong_asset", fromAddress);
      const data = scValToNative(body.data);
      transfers.push({ from: scValToNative(topics[1]), to: scValToNative(topics[2]), amount: typeof data === "bigint" ? data : data?.amount, muxedId: typeof data === "object" ? data?.to_muxed_id : undefined });
    }
    if (transfers.length !== 1) return bad(transfers.length ? "invalid_exact_stellar_payload_multiple_transfers" : "invalid_exact_stellar_payload_no_transfer_events", fromAddress);
    const t = transfers[0];
    if (t.from !== fromAddress) return bad("invalid_exact_stellar_payload_event_wrong_from", fromAddress);
    if (t.to !== dest.address || BigInt(t.muxedId ?? -1) !== dest.id) return bad("invalid_exact_stellar_payload_event_wrong_to", fromAddress);
    if (t.amount !== expectedAmount) return bad("invalid_exact_stellar_payload_event_wrong_amount", fromAddress);
    return undefined;
  }
}

/** Client that can pay a W-address. */
export class CubbyClientScheme extends ClientScheme {
  validateCreateAndSignPaymentInput(req) {
    return super.validateCreateAndSignPaymentInput(String(req.payTo).startsWith("W") ? { ...req, payTo: splitMuxed(req.payTo).address } : req);
  }
}

const KEY = /^rk_[A-Za-z0-9]{3,32}$/;
export const lastError = { value: null };

/**
 * Mounts GET /api/agent/quote behind x402. Each API key (x-api-key header or ?key=) is a Cubby
 * customer, created the first time it's seen, and pays into its own W-address.
 */
export function mountX402(app, { network, rpcUrl, vault, token, price, priceFor = () => price, facilitatorSecret, books, store, onPaid, resource }) {
  const caip = network === "mainnet" ? "stellar:pubnet" : "stellar:testnet";
  const facilitator = new x402Facilitator().register(caip, new CubbyFacilitatorScheme([createEd25519Signer(facilitatorSecret, caip)], { rpcConfig: { url: rpcUrl } }));
  // The facilitator logs the cause of a rejection with console.error; keep the latest so the
  // dashboard can show why a payment was refused.
  const capture = async (fn) => {
    const orig = console.error, seen = [];
    console.error = (...a) => { seen.push(a.map((x) => (x instanceof Error ? x.stack || x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ")); orig(...a); };
    try {
      const r = await fn();
      if (r && (r.isValid === false || r.success === false)) lastError.value = [r.invalidReason || r.errorReason, ...seen].filter(Boolean).join(" · ").slice(0, 1500);
      return r;
    } finally { console.error = orig; }
  };
  const local = {
    verify: (p, r) => capture(() => facilitator.verify(p, r)),
    settle: (p, r) => capture(() => facilitator.settle(p, r)),
    getSupported: async () => facilitator.getSupported(),
  };
  const server = new x402ResourceServer(local).register(caip, new ServerScheme());

  const customerFor = (apiKey) => {
    let id = store.apiKeys[apiKey];
    if (!id || !books.customers.has(id)) {
      id = books.addCustomer(`API key ${apiKey}`).id;
      store.apiKeys[apiKey] = id;
      store.save();
    }
    return id;
  };
  const keyOf = (ctx) => {
    const fromHeader = ctx.adapter.getHeader("x-api-key");
    const fromQuery = new URL(ctx.adapter.getUrl(), "http://x").searchParams.get("key");
    const k = String(fromHeader || fromQuery || "rk_public");
    return KEY.test(k) ? k : "rk_public";
  };

  server.onAfterSettle?.(async (ctx) => {
    try {
      const tx = ctx?.result?.transaction;
      const req = ctx?.requirements;
      if (tx && req) {
        const { id } = splitMuxed(req.payTo);
        const apiKey = Object.keys(store.apiKeys).find((k) => store.apiKeys[k] === String(id)) || "unknown";
        store.recordX402(tx, apiKey, req.amount, ctx.result.payer);
        onPaid?.({ txHash: tx, apiKey, customerId: String(id), amount: BigInt(req.amount), payer: ctx.result.payer });
      }
    } catch (e) { console.error("[x402] after-settle:", e.message); }
  });

  app.use(paymentMiddleware({
    "GET /api/agent/quote": {
      accepts: [{
        scheme: "exact",
        network: caip,
        // Each API key can have its own rate; the 402 quotes the caller's price.
        price: (ctx) => ({ asset: token.contract, amount: String(priceFor(keyOf(ctx))) }),
        payTo: (ctx) => cubbyAddress(vault, customerFor(keyOf(ctx))),
        maxTimeoutSeconds: 120,
      }],
      description: "A paid API call, billed into the caller's own Cubby W-address",
      mimeType: "application/json",
    },
  }, server));

  app.get("/api/agent/quote", async (req, res) => {
    const apiKey = KEY.test(String(req.get("x-api-key") || req.query.key || "")) ? String(req.get("x-api-key") || req.query.key) : "rk_public";
    res.json({ ok: true, apiKey, cubby: cubbyAddress(vault, customerFor(apiKey)), data: await resource() });
  });

  return { caip };
}

/** An "AI agent": calls the paid endpoint with a Stellar key and pays whatever the 402 asks. */
export async function runAgent({ url, apiKey, agentSecret, network, rpcUrl, budget = 10_000_000n }) {
  const caip = network === "mainnet" ? "stellar:pubnet" : "stellar:testnet";
  const steps = [];
  const first = await fetch(url, { headers: { "x-api-key": apiKey } });
  if (first.status !== 402) throw new Error(`Expected HTTP 402, got ${first.status}`);
  const required = JSON.parse(Buffer.from(first.headers.get("payment-required") || "", "base64").toString() || "{}");
  steps.push({ step: "402", accepts: required.accepts });
  // Spend controls: the agent only pays the asset the 402 named, and never more than its budget per call.
  const asset = required.accepts?.[0]?.asset;
  const client = x402Client.fromConfig({
    schemes: [{ network: caip, client: new CubbyClientScheme(createEd25519Signer(agentSecret, caip), { url: rpcUrl }) }],
    spendControls: { allowedAssets: asset ? [{ network: caip, asset, maxAmountPerPayment: String(budget) }] : [] },
  });
  const paid = await wrapFetchWithPayment(fetch, client)(url, { headers: { "x-api-key": apiKey } });
  const body = await paid.json().catch(() => ({}));
  const header = paid.headers.get("payment-response");
  const settlement = header ? decodePaymentResponseHeader(header) : null;
  steps.push({ step: "paid", status: paid.status, settlement });
  if (!paid.ok) throw Object.assign(new Error(body.error || `Paid request failed with ${paid.status}`), { steps });
  return { steps, body, settlement };
}
