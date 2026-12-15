import { scValToNative, type xdr } from "@stellar/stellar-sdk";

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

const asBigInt = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(v as number | string));
const optBigInt = (v: unknown): bigint | null => (v === undefined || v === null ? null : asBigInt(v));

/**
 * Turn a raw event into a Cubby event, or null if it isn't about this vault.
 *
 * Deposits come from token contracts: `transfer(from, to, [asset])` with data either a plain
 * amount or a map `{ amount, to_muxed_id }` (CAP-67 / CAP-84). Outflows come from the vault
 * itself: `refund(customer_id, token)`, `payout(customer_id, token)` and `sweep(token)`.
 */
export function decodeEvent(raw: RawEvent, vault: string): CubbyEvent | null {
  let topics: unknown[];
  try {
    topics = raw.topic.map((t) => scValToNative(t));
  } catch {
    return null;
  }
  const name = topics[0];
  const base = { eventId: raw.id, ledger: raw.ledger, at: raw.ledgerClosedAt, txHash: raw.txHash };

  if (name === "transfer" && raw.contractId !== vault) {
    if (topics[2] !== vault) return null; // not paid to this vault
    const data = scValToNative(raw.value) as unknown;
    let amount: bigint;
    let muxed: bigint | null = null;
    if (data !== null && typeof data === "object" && !Array.isArray(data) && "amount" in (data as object)) {
      const m = data as { amount: unknown; to_muxed_id?: unknown };
      amount = asBigInt(m.amount);
      muxed = optBigInt(m.to_muxed_id);
    } else {
      amount = asBigInt(data);
    }
    return { kind: "deposit", ...base, token: raw.contractId, amount, customerId: muxed, from: String(topics[1]) };
  }

  if (raw.contractId === vault && (name === "refund" || name === "payout" || name === "sweep")) {
    const data = scValToNative(raw.value) as { to: string; to_muxed_id?: unknown; amount: unknown };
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
