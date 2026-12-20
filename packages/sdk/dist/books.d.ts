import type { CubbyEvent } from "./events.js";
export type InvoiceStatus = "open" | "partial" | "paid" | "void";
export interface Customer {
    id: string;
    label: string;
    createdAt: string;
}
export interface Invoice {
    id: string;
    customerId: string;
    token: string;
    amount: bigint;
    paid: bigint;
    status: InvoiceStatus;
    memo?: string;
    createdAt: string;
    paidAt?: string;
}
export interface Position {
    /** Everything this customer has paid in. */
    received: bigint;
    /** Everything refunded or paid out to them. */
    sent: bigint;
    /** Received but not yet allocated to an invoice: credit the customer has with the business. */
    unapplied: bigint;
}
export interface StatementLine {
    eventId: string;
    at: string;
    txHash: string;
    kind: CubbyEvent["kind"];
    token: string;
    /** Positive for money in, negative for money out. */
    amount: bigint;
    counterparty: string;
}
/** Things that happened, in order. Feed them to webhooks or a UI. */
export type Effect = {
    type: "payment.received";
    customerId: string;
    token: string;
    amount: bigint;
    from: string;
    txHash: string;
    known: boolean;
} | {
    type: "invoice.partially_paid";
    invoiceId: string;
    customerId: string;
    paid: bigint;
    remaining: bigint;
} | {
    type: "invoice.paid";
    invoiceId: string;
    customerId: string;
    amount: bigint;
} | {
    type: "credit.added";
    customerId: string;
    token: string;
    amount: bigint;
} | {
    type: "deposit.unattributed";
    token: string;
    amount: bigint;
    from: string;
    txHash: string;
} | {
    type: "refund.sent" | "payout.sent";
    customerId: string;
    token: string;
    amount: bigint;
    to: string;
    txHash: string;
} | {
    type: "sweep.sent";
    token: string;
    amount: bigint;
    to: string;
    txHash: string;
}
/** A refund or payout was larger than the customer's unused credit; `unapplied` is minus the excess. */
 | {
    type: "balance.negative";
    customerId: string;
    token: string;
    unapplied: bigint;
};
/**
 * The reconciliation engine. Pure and deterministic: give it customers, invoices and chain
 * events, and it keeps every customer's books. Replaying an event it has already seen is a
 * no-op, so it is safe to re-run from any cursor.
 */
export declare class Books {
    readonly customers: Map<string, Customer>;
    readonly invoices: Map<string, Invoice>;
    private positions;
    private lines;
    private seen;
    private nextCustomer;
    private nextInvoice;
    /** Deposits to the plain vault address, with no customer id. */
    readonly unattributed: StatementLine[];
    /** Sweeps to treasury. */
    readonly sweeps: StatementLine[];
    /** Register a customer. Their id is what goes in the W-address. */
    addCustomer(label: string, id?: bigint | number | string): Customer;
    /** Bill a customer. Any credit they already hold is applied straight away. */
    addInvoice(input: {
        customerId: string | bigint;
        token: string;
        amount: bigint;
        memo?: string;
    }): {
        invoice: Invoice;
        effects: Effect[];
    };
    voidInvoice(invoiceId: string): void;
    /** Apply one chain event. Returns what changed. */
    apply(e: CubbyEvent): Effect[];
    /** Apply events in order and collect every effect. */
    applyAll(events: CubbyEvent[]): Effect[];
    /** A customer's position in one token. */
    balance(customerId: string | bigint, token: string): Position & {
        held: bigint;
    };
    /** Every line on a customer's statement, oldest first. */
    statementFor(customerId: string | bigint): StatementLine[];
    invoicesFor(customerId: string | bigint): Invoice[];
    /** Has this event already been applied? */
    hasSeen(eventId: string): boolean;
    /** Serialise everything, including bigints, for storage. */
    toJSON(): string;
    static fromJSON(json: string): Books;
    /**
     * Rebuild these books by replaying invoices and statement lines in time order with the current
     * rules. Used to repair books stored by an older version.
     */
    replay(): Books;
    private position;
    private statement;
    private openInvoices;
    /** Spend the customer's unapplied credit on their open invoices, oldest first. */
    private allocate;
}
