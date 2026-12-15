import { type xdr } from "@stellar/stellar-sdk";
/** The minimum we need from an RPC event (rpc.Api.EventResponse fits this shape). */
export interface RawEvent {
    id: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    /** Contract that emitted the event, as a C... string. */
    contractId: string;
    topic: xdr.ScVal[];
    value: xdr.ScVal;
}
interface Base {
    /** RPC event id: unique and ordered, used for idempotency. */
    eventId: string;
    ledger: number;
    at: string;
    txHash: string;
    /** Token contract (C...) the money moved in. */
    token: string;
    amount: bigint;
}
/** Money arrived in the vault. `customerId` is null when the payer used the plain vault address. */
export interface DepositEvent extends Base {
    kind: "deposit";
    customerId: bigint | null;
    from: string;
}
/** Money left the vault through the vault contract (refund, payout or sweep). */
export interface OutflowEvent extends Base {
    kind: "refund" | "payout" | "sweep";
    customerId: bigint | null;
    to: string;
    toMuxedId: bigint | null;
}
export type CubbyEvent = DepositEvent | OutflowEvent;
/**
 * Turn a raw event into a Cubby event, or null if it isn't about this vault.
 *
 * Deposits come from token contracts: `transfer(from, to, [asset])` with data either a plain
 * amount or a map `{ amount, to_muxed_id }` (CAP-67 / CAP-84). Outflows come from the vault
 * itself: `refund(customer_id, token)`, `payout(customer_id, token)` and `sweep(token)`.
 */
export declare function decodeEvent(raw: RawEvent, vault: string): CubbyEvent | null;
export {};
