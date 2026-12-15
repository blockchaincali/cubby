import { scValToNative } from "@stellar/stellar-sdk";
const asBigInt = (v) => (typeof v === "bigint" ? v : BigInt(v));
const optBigInt = (v) => (v === undefined || v === null ? null : asBigInt(v));
/**
 * Turn a raw event into a Cubby event, or null if it isn't about this vault.
 *
 * Deposits come from token contracts: `transfer(from, to, [asset])` with data either a plain
 * amount or a map `{ amount, to_muxed_id }` (CAP-67 / CAP-84). Outflows come from the vault
 * itself: `refund(customer_id, token)`, `payout(customer_id, token)` and `sweep(token)`.
 */
export function decodeEvent(raw, vault) {
    let topics;
    try {
        topics = raw.topic.map((t) => scValToNative(t));
    }
    catch {
        return null;
    }
    const name = topics[0];
    const base = { eventId: raw.id, ledger: raw.ledger, at: raw.ledgerClosedAt, txHash: raw.txHash };
    if (name === "transfer" && raw.contractId !== vault) {
        if (topics[2] !== vault)
            return null; // not paid to this vault
        const data = scValToNative(raw.value);
        let amount;
        let muxed = null;
        if (data !== null && typeof data === "object" && !Array.isArray(data) && "amount" in data) {
            const m = data;
            amount = asBigInt(m.amount);
            muxed = optBigInt(m.to_muxed_id);
        }
        else {
            amount = asBigInt(data);
        }
        return { kind: "deposit", ...base, token: raw.contractId, amount, customerId: muxed, from: String(topics[1]) };
    }
    if (raw.contractId === vault && (name === "refund" || name === "payout" || name === "sweep")) {
        const data = scValToNative(raw.value);
        const customerId = name === "sweep" ? null : asBigInt(topics[1]);
        const token = String(name === "sweep" ? topics[1] : topics[2]);
        return {
            kind: name,
            ...base,
            token,
            amount: asBigInt(data.amount),
            customerId,
            to: String(data.to),
            toMuxedId: optBigInt(data.to_muxed_id),
        };
    }
    return null;
}
