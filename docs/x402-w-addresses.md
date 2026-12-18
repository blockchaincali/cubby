# x402 payments to W-addresses (muxed contract addresses)

Cubby bills API keys and AI agents with [x402](https://www.x402.org/): each key is a customer, so a
paid call's `payTo` is that key's own W-address. The payment lands in the vault already labelled
with the key, and Cubby's books credit it like any other payment.

`@x402/stellar` 2.34 doesn't accept a W-address as `payTo` yet. Cubby uses the official packages
(`@x402/core`, `@x402/express`, `@x402/stellar`, `@x402/fetch`) and extends two methods in
[`apps/server/src/x402.js`](../apps/server/src/x402.js). The same two changes, as an upstream patch:

## 1. Client: allow W in the destination check

`STELLAR_DESTINATION_ADDRESS_REGEX` allows G, C and M only. A W-address is a contract address plus
a 64-bit id, 69 characters like an M-address:

```diff
-var STELLAR_DESTINATION_ADDRESS_REGEX = /^(?:[GC][ABCD][A-Z2-7]{54}|M[ABCD][A-Z2-7]{67})$/;
+var STELLAR_DESTINATION_ADDRESS_REGEX = /^(?:[GC][ABCD][A-Z2-7]{54}|[MW][ABCD][A-Z2-7]{67})$/;
```

The payment itself already works: `nativeToScVal(payTo, { type: "address" })` encodes a W-address
(stellar-sdk 17.5), and `scValToNative` gives the same W-address back, so the facilitator's
recipient check on the invocation arguments passes unchanged.

## 2. Facilitator: read the muxed transfer event

Since CAP-67, a transfer to a muxed destination emits the base address as the `to` topic and moves
the id into the data, which becomes a map:

```
topics: ["transfer", from, to = C… (the vault), asset]
data:   { amount: i128, to_muxed_id: u64 }
```

`validateSimulationEvents` compares `to` with `payTo` and expects `data` to be a bare amount, so it
rejects every muxed payment. The fix compares the base address and the id separately:

```diff
-        const amount = scValToNative(body.data);
-        transferEvents.push({ from, to, amount });
+        const data = scValToNative(body.data);
+        const amount = typeof data === "bigint" ? data : data?.amount;
+        const muxedId = typeof data === "object" && data !== null ? data.to_muxed_id : undefined;
+        transferEvents.push({ from, to, amount, muxedId });
 ...
-    if (transferEvent.to !== toAddress) {
+    const dest = splitMuxed(toAddress); // { address: G… or C…, id: bigint | null }
+    if (transferEvent.to !== dest.address || (dest.id ?? null) !== (transferEvent.muxedId ?? null)) {
       return invalidVerifyResponse("invalid_exact_stellar_payload_event_wrong_to", fromAddress);
     }
```

This also fixes payments to M-addresses, which hit the same event shape.

## Tests

[`apps/server/test/x402.test.js`](../apps/server/test/x402.test.js) checks that the facilitator
accepts a transfer to the right customer's W-address and rejects the wrong customer id, amount,
asset, a plain (non-muxed) transfer, and two transfers in one transaction.

## Try it

- Dashboard → **API keys & AI agents** → *Run an AI agent that pays per call* (testnet copy).
- Or from a terminal: `npm run agent -- https://cubby-testnet.up.railway.app rk_myagent`. It makes a
  fresh testnet wallet, funds it, calls the paid endpoint, gets HTTP 402, pays and prints the data.
