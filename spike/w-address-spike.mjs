// Cubby spike: does a payment to a muxed contract address (W..., CAP-84 / Protocol 30)
// land in the contract and carry the customer id in the transfer event?
//
// Run:  cd spike && npm install && npm run spike
// Needs only internet access to Stellar testnet (RPC + Friendbot). No keys required.

import {
  Keypair, Asset, Networks, TransactionBuilder, Operation, BASE_FEE,
  Contract, Address, StrKey, nativeToScVal, scValToNative, rpc,
} from "@stellar/stellar-sdk";

const RPC_URL = process.env.RPC_URL || "https://soroban-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const NETWORK = Networks.TESTNET;
const server = new rpc.Server(RPC_URL);
const explorer = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;

const ok = (m) => console.log(`  ✔ ${m}`);
const fail = (m) => { console.log(`  ✘ ${m}`); process.exitCode = 1; };

async function fund(kp) {
  const r = await fetch(`${FRIENDBOT}?addr=${kp.publicKey()}`);
  if (!r.ok && r.status !== 400) throw new Error(`Friendbot ${r.status}`);
}

async function submit(kp, op) {
  const account = await server.getAccount(kp.publicKey());
  let tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(op).setTimeout(60).build();
  tx = await server.prepareTransaction(tx);
  tx.sign(kp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (res.status !== "SUCCESS") throw new Error(`tx ${sent.hash} ended ${res.status}`);
  return { hash: sent.hash, ledger: res.ledger };
}

// W-address = contract id (32 bytes) + customer id (8 bytes, big-endian)
function wAddress(contractC, customerId) {
  const id = Buffer.alloc(8);
  id.writeBigUInt64BE(BigInt(customerId));
  return Address.muxedContract(Buffer.concat([StrKey.decodeContract(contractC), id])).toString();
}

async function main() {
  console.log(`Cubby W-address spike on ${RPC_URL}\n`);
  const net = await server.getNetwork();
  const latest = await server.getLatestLedger();
  console.log(`Network protocol ${latest.protocolVersion} (need >= 30), passphrase ok: ${net.passphrase === NETWORK}`);
  if (latest.protocolVersion < 30) fail("testnet is below Protocol 30");

  // 1. Two funded accounts: a payer, and an issuer whose asset contract stands in for the vault.
  const payer = Keypair.random();
  const issuer = Keypair.random();
  await Promise.all([fund(payer), fund(issuer)]);
  ok(`funded payer ${payer.publicKey()} and issuer ${issuer.publicKey()}`);

  // 2. Deploy a contract to act as the "vault" (a Stellar Asset Contract is the quickest real C-address).
  const asset = new Asset("CUBBY", issuer.publicKey());
  const vaultC = asset.contractId(NETWORK);
  const dep = await submit(issuer, Operation.createStellarAssetContract({ asset }));
  ok(`vault stand-in contract ${vaultC}\n    ${explorer(dep.hash)}`);

  // 3. Pay two different customers' W-addresses on the same contract, in XLM via the native SAC.
  const nativeSac = Asset.native().contractId(NETWORK);
  const xlm = new Contract(nativeSac);
  const payments = [{ id: 42, amount: 12_3456789n }, { id: 7, amount: 3_0000000n }];
  let firstLedger = Infinity;
  for (const p of payments) {
    const W = wAddress(vaultC, p.id);
    const r = await submit(payer, xlm.call("transfer",
      nativeToScVal(payer.publicKey(), { type: "address" }),
      nativeToScVal(W, { type: "address" }),
      nativeToScVal(p.amount, { type: "i128" })));
    firstLedger = Math.min(firstLedger, r.ledger);
    p.hash = r.hash; p.W = W;
    ok(`paid ${Number(p.amount) / 1e7} XLM to customer ${p.id}: ${W}\n    ${explorer(r.hash)}`);
  }

  // 4. Read the transfer events back and look for to_muxed_id.
  //    The native asset contract is busy on testnet, so page through until each payment's
  //    "transfer" event is found. Every tx also emits a "fee" event, which we skip.
  const ours = [];
  for (const p of payments) {
    let cursor, found;
    for (let page = 0; page < 20 && !found; page++) {
      const res = await server.getEvents(cursor
        ? { cursor, filters: [{ type: "contract", contractIds: [nativeSac] }], limit: 200 }
        : { startLedger: firstLedger, filters: [{ type: "contract", contractIds: [nativeSac] }], limit: 200 });
      found = res.events.find((e) => e.txHash === p.hash && scValToNative(e.topic[0]) === "transfer");
      if (!res.events.length) break;
      cursor = res.cursor;
    }
    if (found) ours.push(found);
    else fail(`transfer event for customer ${p.id} not found`);
  }
  for (const e of ours) {
    const topics = e.topic.map((t) => { try { return scValToNative(t); } catch { return "?"; } });
    const data = scValToNative(e.value);
    const p = payments.find((x) => x.hash === e.txHash);
    console.log(`\n  event for customer ${p.id}`);
    console.log(`    topics: ${JSON.stringify(topics, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    console.log(`    data:   ${JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    const muxed = data && typeof data === "object" ? data.to_muxed_id : undefined;
    if (muxed !== undefined && BigInt(muxed) === BigInt(p.id)) ok(`to_muxed_id = ${muxed} matches customer ${p.id}`);
    else fail(`to_muxed_id missing or wrong (expected ${p.id})`);
    if (topics[2] === vaultC) ok(`'to' topic is the plain vault address (balance lands in one contract)`);
    else console.log(`    note: 'to' topic is ${topics[2]}`);
  }

  // 5. Confirm both payments sit in the one contract's balance.
  const sim = await server.simulateTransaction(
    new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase: NETWORK })
      .addOperation(xlm.call("balance", nativeToScVal(vaultC, { type: "address" }))).setTimeout(30).build());
  const bal = scValToNative(sim.result.retval);
  const expected = payments.reduce((a, p) => a + p.amount, 0n);
  if (BigInt(bal) === expected) ok(`vault balance ${Number(bal) / 1e7} XLM = sum of both customers' payments`);
  else fail(`vault balance ${bal}, expected ${expected}`);

  console.log(process.exitCode ? "\nSPIKE FAILED - paste this output back." : "\nSPIKE PASSED - W-addresses work end to end on testnet.");
}

main().catch((e) => { console.error("\nSpike error:", e.message || e); process.exit(1); });
