// x402 extension for W-addresses: the facilitator must accept a transfer event to a W-address
// (to = vault C-address, data = {amount, to_muxed_id}) and reject anything else.
import test from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { cubbyAddress } from "cubby-sdk";
import { CubbyFacilitatorScheme, CubbyClientScheme } from "../src/x402.js";

const vault = "CCXHRFGIATT7EQJQL6OYUBFDVYI3Q2UK6TC7HVL4GUR5K75Q3VVVSDI3";
const token = "CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK";
const from = Keypair.random().publicKey();
const w = cubbyAddress(vault, 7);

function event({ to = vault, amount = 100n, muxed = 7n, asset = token }) {
  const data = muxed === null ? nativeToScVal(amount, { type: "i128" }) : xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(amount, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("to_muxed_id"), val: nativeToScVal(muxed, { type: "u64" }) }),
  ]);
  const ev = new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: StrKey.decodeContract(asset),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
      topics: [xdr.ScVal.scvSymbol("transfer"), new Address(from).toScVal(), new Address(to).toScVal(), xdr.ScVal.scvString("TUSD")],
      data,
    })),
  });
  return { inSuccessfulContractCall: true, event: ev };
}
const fac = Object.create(CubbyFacilitatorScheme.prototype);

test("accepts a transfer to the right customer's W-address", () => {
  assert.equal(fac.validateSimulationEvents([event({})], from, w, 100n, token), undefined);
});
test("rejects the wrong customer, amount, asset or recipient", () => {
  assert.equal(fac.validateSimulationEvents([event({ muxed: 8n })], from, w, 100n, token).invalidReason, "invalid_exact_stellar_payload_event_wrong_to");
  assert.equal(fac.validateSimulationEvents([event({ amount: 99n })], from, w, 100n, token).invalidReason, "invalid_exact_stellar_payload_event_wrong_amount");
  assert.equal(fac.validateSimulationEvents([event({ asset: vault })], from, w, 100n, token).invalidReason, "invalid_exact_stellar_payload_event_wrong_asset");
  assert.equal(fac.validateSimulationEvents([event({ muxed: null })], from, w, 100n, token).invalidReason, "invalid_exact_stellar_payload_event_wrong_to");
  assert.equal(fac.validateSimulationEvents([event({}), event({})], from, w, 100n, token).invalidReason, "invalid_exact_stellar_payload_multiple_transfers");
});
test("the client accepts a W-address as payTo", () => {
  const c = Object.create(CubbyClientScheme.prototype);
  assert.doesNotThrow(() => c.validateCreateAndSignPaymentInput({ scheme: "exact", network: "stellar:testnet", payTo: w, asset: token, amount: "100" }));
  assert.throws(() => c.validateCreateAndSignPaymentInput({ scheme: "exact", network: "stellar:testnet", payTo: "WNOTANADDRESS", asset: token, amount: "100" }));
});
