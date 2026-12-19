// Cross-chain deposits: the hook data Cubby puts in a CCTP burn must follow Circle's
// CctpForwarder layout and carry the customer id back out of the minted message.
import test from "node:test";
import assert from "node:assert/strict";
import { StrKey } from "@stellar/stellar-sdk";
import { buildHookData, parseHookData, parseMessage, contractToBytes32, CCTP } from "../src/cctp.js";

const vault = "CCC3FQ4SIMUAABML4NGKJ6DUSE27K7KNYF5LHVQS26BIN6WF2S7L3N6A";

test("hook data follows the CctpForwarder layout", () => {
  const h = Buffer.from(buildHookData(vault, 42n).slice(2), "hex");
  assert.ok(h.subarray(0, 24).every((b) => b === 0), "24 reserved zero bytes");
  assert.equal(h.readUInt32BE(24), 0, "version 0");
  assert.equal(h.readUInt32BE(28), 56, "strkey length");
  assert.equal(h.subarray(32, 88).toString("utf8"), vault);
  assert.equal(h.subarray(88).toString("utf8"), "cubby:v1:42");
  assert.deepEqual(parseHookData(`0x${h.toString("hex")}`), { recipient: vault, customerId: 42n });
  assert.equal(parseHookData(buildHookData(vault)).customerId, null);
  assert.throws(() => buildHookData("WNOTVALID"));
});

test("the forwarder's C-address becomes a bytes32", () => {
  const b = contractToBytes32(CCTP.testnet.forwarder);
  assert.match(b, /^0x[0-9a-f]{64}$/);
  assert.equal(StrKey.encodeContract(Buffer.from(b.slice(2), "hex")), CCTP.testnet.forwarder);
});

test("a CCTP V2 message gives back the amount, fee and customer", () => {
  const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, "0"), "hex");
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const fwd = Buffer.from(contractToBytes32(CCTP.testnet.forwarder).slice(2), "hex");
  const header = Buffer.concat([u32(1), u32(6), u32(27), Buffer.alloc(32, 7), Buffer.alloc(32), fwd, fwd, u32(1000), u32(1000)]);
  assert.equal(header.length, 148);
  const hook = Buffer.from(buildHookData(vault, 9n).slice(2), "hex");
  const body = Buffer.concat([u32(1), Buffer.alloc(32), fwd, word(5_010_000), Buffer.alloc(32), word(1_000), word(500), Buffer.alloc(32), hook]);
  const m = parseMessage(Buffer.concat([header, body]).toString("hex"));
  assert.equal(m.sourceDomain, 6);
  assert.equal(m.destinationDomain, 27);
  assert.equal(m.amount, 5_010_000n);
  assert.equal(m.maxFee, 1_000n);
  assert.equal(m.feeExecuted, 500n);
  assert.equal(m.mintRecipient, contractToBytes32(CCTP.testnet.forwarder));
  assert.deepEqual(m.hook, { recipient: vault, customerId: 9n });
});
