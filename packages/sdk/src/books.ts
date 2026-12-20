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
export type Effect =
  | { type: "payment.received"; customerId: string; token: string; amount: bigint; from: string; txHash: string; known: boolean }
  | { type: "invoice.partially_paid"; invoiceId: string; customerId: string; paid: bigint; remaining: bigint }
  | { type: "invoice.paid"; invoiceId: string; customerId: string; amount: bigint }
  | { type: "credit.added"; customerId: string; token: string; amount: bigint }
  | { type: "deposit.unattributed"; token: string; amount: bigint; from: string; txHash: string }
  | { type: "refund.sent" | "payout.sent"; customerId: string; token: string; amount: bigint; to: string; txHash: string }
  | { type: "sweep.sent"; token: string; amount: bigint; to: string; txHash: string }
  /** A refund or payout was larger than the customer's unused credit; `unapplied` is minus the excess. */
  | { type: "balance.negative"; customerId: string; token: string; unapplied: bigint };

const key = (customerId: string, token: string) => `${customerId}|${token}`;
const now = () => new Date().toISOString();

/**
 * The reconciliation engine. Pure and deterministic: give it customers, invoices and chain
 * events, and it keeps every customer's books. Replaying an event it has already seen is a
 * no-op, so it is safe to re-run from any cursor.
 */
export class Books {
  readonly customers = new Map<string, Customer>();
  readonly invoices = new Map<string, Invoice>();
  private positions = new Map<string, Position>();
  private lines = new Map<string, StatementLine[]>();
  private seen = new Set<string>();
  private nextCustomer = 1n;
  private nextInvoice = 1;
  /** Deposits to the plain vault address, with no customer id. */
  readonly unattributed: StatementLine[] = [];
  /** Sweeps to treasury. */
  readonly sweeps: StatementLine[] = [];

  /** Register a customer. Their id is what goes in the W-address. */
  addCustomer(label: string, id?: bigint | number | string): Customer {
    const cid = id === undefined ? this.nextCustomer : BigInt(id);
    const customer: Customer = { id: cid.toString(), label, createdAt: now() };
    if (this.customers.has(customer.id)) throw new Error(`Customer ${customer.id} already exists`);
    this.customers.set(customer.id, customer);
    if (cid >= this.nextCustomer) this.nextCustomer = cid + 1n;
    return customer;
  }

  /** Bill a customer. Any credit they already hold is applied straight away. */
  addInvoice(input: { customerId: string | bigint; token: string; amount: bigint; memo?: string }): { invoice: Invoice; effects: Effect[] } {
    const customerId = input.customerId.toString();
    if (input.amount <= 0n) throw new Error("Invoice amount must be positive");
    const invoice: Invoice = {
      id: `inv_${this.nextInvoice++}`,
      customerId,
      token: input.token,
      amount: input.amount,
      paid: 0n,
      status: "open",
      memo: input.memo,
      createdAt: now(),
    };
    this.invoices.set(invoice.id, invoice);
    return { invoice, effects: this.allocate(customerId, input.token) };
  }

  voidInvoice(invoiceId: string): void {
    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new Error(`No invoice ${invoiceId}`);
    if (inv.status === "paid") throw new Error("A paid invoice cannot be voided; refund it instead");
    // Money already allocated to it goes back to the customer's credit.
    this.position(inv.customerId, inv.token).unapplied += inv.paid;
    inv.status = "void";
  }

  /** Apply one chain event. Returns what changed. */
  apply(e: CubbyEvent): Effect[] {
    if (this.seen.has(e.eventId)) return [];
    this.seen.add(e.eventId);

    if (e.kind === "deposit") {
      const line: StatementLine = { eventId: e.eventId, at: e.at, txHash: e.txHash, kind: e.kind, token: e.token, amount: e.amount, counterparty: e.from };
      if (e.customerId === null) {
        this.unattributed.push(line);
        return [{ type: "deposit.unattributed", token: e.token, amount: e.amount, from: e.from, txHash: e.txHash }];
      }
      const customerId = e.customerId.toString();
      const pos = this.position(customerId, e.token);
      pos.received += e.amount;
      pos.unapplied += e.amount;
      this.statement(customerId).push(line);
      const effects: Effect[] = [
        { type: "payment.received", customerId, token: e.token, amount: e.amount, from: e.from, txHash: e.txHash, known: this.customers.has(customerId) },
      ];
      effects.push(...this.allocate(customerId, e.token));
      const left = pos.unapplied;
      if (left > 0n && !this.openInvoices(customerId, e.token).length) {
        effects.push({ type: "credit.added", customerId, token: e.token, amount: left < e.amount ? left : e.amount });
      }
      return effects;
    }

    const line: StatementLine = { eventId: e.eventId, at: e.at, txHash: e.txHash, kind: e.kind, token: e.token, amount: -e.amount, counterparty: e.to };
    if (e.kind === "sweep" || e.customerId === null) {
      this.sweeps.push(line);
      return [{ type: "sweep.sent", token: e.token, amount: e.amount, to: e.to, txHash: e.txHash }];
    }
    const customerId = e.customerId.toString();
    const pos = this.position(customerId, e.token);
    pos.sent += e.amount;
    this.statement(customerId).push(line);
    const effects: Effect[] = [{ type: e.kind === "refund" ? "refund.sent" : "payout.sent", customerId, token: e.token, amount: e.amount, to: e.to, txHash: e.txHash }];
    // A refund bigger than the customer's unused credit comes out of money already applied to paid
    // invoices. Flag it, but don't carry a debt: the customer's next payment still pays their next invoice.
    const credit = pos.unapplied > 0n ? pos.unapplied : 0n;
    if (e.amount > credit) {
      pos.unapplied = 0n;
      effects.push({ type: "balance.negative", customerId, token: e.token, unapplied: credit - e.amount });
    } else pos.unapplied -= e.amount;
    return effects;
  }

  /** Apply events in order and collect every effect. */
  applyAll(events: CubbyEvent[]): Effect[] {
    return events.flatMap((e) => this.apply(e));
  }

  /** A customer's position in one token. */
  balance(customerId: string | bigint, token: string): Position & { held: bigint } {
    const p = this.positions.get(key(customerId.toString(), token)) ?? { received: 0n, sent: 0n, unapplied: 0n };
    return { ...p, held: p.received - p.sent };
  }

  /** Every line on a customer's statement, oldest first. */
  statementFor(customerId: string | bigint): StatementLine[] {
    return [...(this.lines.get(customerId.toString()) ?? [])];
  }

  invoicesFor(customerId: string | bigint): Invoice[] {
    return [...this.invoices.values()].filter((i) => i.customerId === customerId.toString());
  }

  /** Has this event already been applied? */
  hasSeen(eventId: string): boolean {
    return this.seen.has(eventId);
  }

  /** Serialise everything, including bigints, for storage. */
  toJSON(): string {
    return JSON.stringify(
      {
        v: 1,
        nextCustomer: this.nextCustomer,
        nextInvoice: this.nextInvoice,
        customers: [...this.customers.values()],
        invoices: [...this.invoices.values()],
        positions: [...this.positions.entries()],
        lines: [...this.lines.entries()],
        unattributed: this.unattributed,
        sweeps: this.sweeps,
        seen: [...this.seen],
      },
      (_, v) => (typeof v === "bigint" ? { $big: v.toString() } : v),
    );
  }

  static fromJSON(json: string): Books {
    const d = JSON.parse(json, (_, v) => (v && typeof v === "object" && "$big" in v ? BigInt(v.$big) : v));
    const b = new Books();
    b.nextCustomer = d.nextCustomer;
    b.nextInvoice = d.nextInvoice;
    for (const c of d.customers) b.customers.set(c.id, c);
    for (const i of d.invoices) b.invoices.set(i.id, i);
    for (const [k, p] of d.positions) b.positions.set(k, p);
    for (const [k, l] of d.lines) b.lines.set(k, l);
    b.unattributed.push(...d.unattributed);
    b.sweeps.push(...d.sweeps);
    for (const s of d.seen) b.seen.add(s);
    return b;
  }

  /**
   * Rebuild these books by replaying invoices and statement lines in time order with the current
   * rules. Used to repair books stored by an older version.
   */
  replay(): Books {
    const b = new Books();
    b.nextCustomer = this.nextCustomer;
    for (const c of this.customers.values()) b.customers.set(c.id, { ...c });
    type Step = { at: string; n: number; run: () => void };
    const steps: Step[] = [];
    let n = 0;
    const invs = [...this.invoices.values()].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id, undefined, { numeric: true }));
    for (const i of invs) steps.push({ at: i.createdAt, n: n++, run: () => {
      const inv: Invoice = { ...i, paid: 0n, status: "open", paidAt: undefined };
      b.invoices.set(inv.id, inv);
      if (i.status === "void") inv.status = "void";
      else { const paidAt = i.paidAt; b.allocate(inv.customerId, inv.token); if (inv.status === "paid" && paidAt) inv.paidAt = paidAt; }
    } });
    const out = (l: StatementLine, customerId: bigint | null) => ({ eventId: l.eventId, ledger: 0, at: l.at, txHash: l.txHash, token: l.token, amount: -l.amount, customerId, to: l.counterparty, toMuxedId: null, kind: l.kind as "refund" | "payout" | "sweep" });
    for (const [cid, lines] of this.lines) for (const l of lines) steps.push({ at: l.at, n: n++, run: () => {
      if (l.kind === "deposit") b.apply({ eventId: l.eventId, ledger: 0, at: l.at, txHash: l.txHash, token: l.token, amount: l.amount, kind: "deposit", customerId: BigInt(cid), from: l.counterparty });
      else b.apply(out(l, BigInt(cid)));
    } });
    for (const l of this.unattributed) steps.push({ at: l.at, n: n++, run: () => b.apply({ eventId: l.eventId, ledger: 0, at: l.at, txHash: l.txHash, token: l.token, amount: l.amount, kind: "deposit", customerId: null, from: l.counterparty }) });
    for (const l of this.sweeps) steps.push({ at: l.at, n: n++, run: () => b.apply(out(l, null)) });
    steps.sort((x, y) => x.at.localeCompare(y.at) || x.n - y.n).forEach((s) => s.run());
    b.nextInvoice = this.nextInvoice;
    for (const s of this.seen) b.seen.add(s);
    return b;
  }

  // --- internals

  private position(customerId: string, token: string): Position {
    const k = key(customerId, token);
    let p = this.positions.get(k);
    if (!p) {
      p = { received: 0n, sent: 0n, unapplied: 0n };
      this.positions.set(k, p);
    }
    return p;
  }

  private statement(customerId: string): StatementLine[] {
    let l = this.lines.get(customerId);
    if (!l) {
      l = [];
      this.lines.set(customerId, l);
    }
    return l;
  }

  private openInvoices(customerId: string, token: string): Invoice[] {
    return [...this.invoices.values()]
      .filter((i) => i.customerId === customerId && i.token === token && (i.status === "open" || i.status === "partial"))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  }

  /** Spend the customer's unapplied credit on their open invoices, oldest first. */
  private allocate(customerId: string, token: string): Effect[] {
    const pos = this.position(customerId, token);
    const effects: Effect[] = [];
    for (const inv of this.openInvoices(customerId, token)) {
      if (pos.unapplied <= 0n) break;
      const due = inv.amount - inv.paid;
      const take = pos.unapplied < due ? pos.unapplied : due;
      inv.paid += take;
      pos.unapplied -= take;
      if (inv.paid === inv.amount) {
        inv.status = "paid";
        inv.paidAt = now();
        effects.push({ type: "invoice.paid", invoiceId: inv.id, customerId, amount: inv.amount });
      } else {
        inv.status = "partial";
        effects.push({ type: "invoice.partially_paid", invoiceId: inv.id, customerId, paid: inv.paid, remaining: inv.amount - inv.paid });
      }
    }
    return effects;
  }
}
