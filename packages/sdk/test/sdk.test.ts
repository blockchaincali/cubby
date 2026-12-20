import { describe, expect, it, vi } from "vitest";
import { Keypair, nativeToScVal, xdr, StrKey } from "@stellar/stellar-sdk";
import { Books, cubbyAddress, decodeEvent, isCubbyOf, parseCubbyAddress, type CubbyEvent, type RawEvent } from "../src/index.js";

// Real values from the testnet spike run (14 Dec 2026).
const SPIKE_VAULT = "CAAAKQ3235ZQKAGWWK5L333M6ZWYVCG2ZPIGBKLBMXUEPIMPH7CYAZPY";
const SPIKE_W42 = "WAAAKQ3235ZQKAGWWK5L333M6ZWYVCG2ZPIGBKLBMXUEPIMPH7CYAAAAAAAAAAAAFJWYS";
const SPIKE_W7 = "WAAAKQ3235ZQKAGWWK5L333M6ZWYVCG2ZPIGBKLBMXUEPIMPH7CYAAAAAAAAAAAAA6RHY";

const VAULT = "CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ";
const USDC = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 2));
const PAYER = Keypair.random().publicKey();

const addr = (a: string) => nativeToScVal(a, { type: "address" });
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
let seq = 0;

function transferEvent(to: string, amount: bigint, muxedId?: bigint, token = USDC): RawEvent {
  const value =
    muxedId === undefined
      ? nativeToScVal(amount, { type: "i128" })
      : nativeToScVal({ amount, to_muxed_id: muxedId }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });
  seq++;
  return {
    id: `0000${seq}-0000000001`, ledger: 1000 + seq, ledgerClosedAt: `2026-12-15T10:00:${String(seq).padStart(2, "0")}Z`,
    txHash: `tx${seq}`, contractId: token,
    topic: [sym("transfer"), addr(PAYER), addr(to), nativeToScVal("USDC:GA...", { type: "string" })], value,
  };
}

function vaultEvent(name: "refund" | "payout" | "sweep", amount: bigint, customerId?: bigint, to = PAYER): RawEvent {
  seq++;
  const topic = name === "sweep" ? [sym(name), addr(USDC)] : [sym(name), nativeToScVal(customerId!, { type: "u64" }), addr(USDC)];
  return {
    id: `0000${seq}-0000000002`, ledger: 1000 + seq, ledgerClosedAt: `2026-12-15T10:01:${String(seq).padStart(2, "0")}Z`,
    txHash: `tx${seq}`, contractId: VAULT, topic,
    value: nativeToScVal({ amount, to }, { type: { amount: ["symbol", "i128"], to: ["symbol", "address"] } }),
  };
}

const dec = (r: RawEvent) => decodeEvent(r, VAULT) as CubbyEvent;

describe("addresses", () => {
  it("matches the W-addresses produced on testnet", () => {
    expect(cubbyAddress(SPIKE_VAULT, 42)).toBe(SPIKE_W42);
    expect(cubbyAddress(SPIKE_VAULT, 7n)).toBe(SPIKE_W7);
  });
  it("round-trips vault and customer id", () => {
    const w = cubbyAddress(VAULT, 18446744073709551615n);
    expect(parseCubbyAddress(w)).toEqual({ vault: VAULT, customerId: 18446744073709551615n });
    expect(isCubbyOf(VAULT, w)).toBe(true);
    expect(isCubbyOf(SPIKE_VAULT, w)).toBe(false);
  });
  it("rejects bad input", () => {
    expect(() => cubbyAddress(PAYER, 1)).toThrow();
    expect(() => cubbyAddress(VAULT, -1)).toThrow();
    expect(() => parseCubbyAddress(PAYER)).toThrow();
  });
});

describe("decodeEvent", () => {
  it("reads a deposit to a cubby with its to_muxed_id", () => {
    const e = dec(transferEvent(VAULT, 123_4567890n, 42n));
    expect(e).toMatchObject({ kind: "deposit", customerId: 42n, amount: 123_4567890n, token: USDC, from: PAYER });
  });
  it("reads a deposit to the plain vault as unattributed", () => {
    expect(dec(transferEvent(VAULT, 5n))).toMatchObject({ kind: "deposit", customerId: null, amount: 5n });
  });
  it("ignores transfers to other addresses and non-transfer events", () => {
    expect(decodeEvent(transferEvent(OTHER, 5n, 1n), VAULT)).toBeNull();
    const fee = { ...transferEvent(VAULT, 5n), topic: [sym("fee"), addr(PAYER)] };
    expect(decodeEvent(fee, VAULT)).toBeNull();
  });
  it("reads refunds, payouts and sweeps from the vault", () => {
    expect(dec(vaultEvent("refund", 10n, 42n))).toMatchObject({ kind: "refund", customerId: 42n, amount: 10n, token: USDC, to: PAYER, toMuxedId: null });
    expect(dec(vaultEvent("payout", 11n, 7n))).toMatchObject({ kind: "payout", customerId: 7n });
    expect(dec(vaultEvent("sweep", 12n))).toMatchObject({ kind: "sweep", customerId: null, token: USDC });
  });
});

describe("Books", () => {
  function setup() {
    const books = new Books();
    const ada = books.addCustomer("Ada Studio");
    return { books, ada };
  }

  it("marks an invoice paid on an exact payment", () => {
    const { books, ada } = setup();
    const { invoice } = books.addInvoice({ customerId: ada.id, token: USDC, amount: 100n });
    const fx = books.apply(dec(transferEvent(VAULT, 100n, BigInt(ada.id))));
    expect(fx.map((f) => f.type)).toEqual(["payment.received", "invoice.paid"]);
    expect(books.invoices.get(invoice.id)!.status).toBe("paid");
    expect(books.balance(ada.id, USDC)).toMatchObject({ received: 100n, unapplied: 0n, held: 100n });
  });

  it("tracks partial payments until the invoice is settled", () => {
    const { books, ada } = setup();
    const { invoice } = books.addInvoice({ customerId: ada.id, token: USDC, amount: 100n });
    expect(books.apply(dec(transferEvent(VAULT, 30n, 1n))).map((f) => f.type)).toEqual(["payment.received", "invoice.partially_paid"]);
    expect(books.invoices.get(invoice.id)).toMatchObject({ status: "partial", paid: 30n });
    books.apply(dec(transferEvent(VAULT, 70n, 1n)));
    expect(books.invoices.get(invoice.id)).toMatchObject({ status: "paid", paid: 100n });
  });

  it("turns an overpayment into credit and spends it on the next invoice", () => {
    const { books, ada } = setup();
    books.addInvoice({ customerId: ada.id, token: USDC, amount: 100n });
    const fx = books.apply(dec(transferEvent(VAULT, 150n, 1n)));
    expect(fx).toContainEqual({ type: "credit.added", customerId: "1", token: USDC, amount: 50n });
    const next = books.addInvoice({ customerId: ada.id, token: USDC, amount: 80n });
    expect(next.effects).toContainEqual({ type: "invoice.partially_paid", invoiceId: next.invoice.id, customerId: "1", paid: 50n, remaining: 30n });
  });

  it("pays invoices oldest first", () => {
    const { books, ada } = setup();
    const a = books.addInvoice({ customerId: ada.id, token: USDC, amount: 40n }).invoice;
    const b = books.addInvoice({ customerId: ada.id, token: USDC, amount: 40n }).invoice;
    books.apply(dec(transferEvent(VAULT, 50n, 1n)));
    expect(books.invoices.get(a.id)!.status).toBe("paid");
    expect(books.invoices.get(b.id)).toMatchObject({ status: "partial", paid: 10n });
  });

  it("keeps tokens separate", () => {
    const { books, ada } = setup();
    const inv = books.addInvoice({ customerId: ada.id, token: USDC, amount: 10n }).invoice;
    books.apply(dec(transferEvent(VAULT, 10n, 1n, OTHER)));
    expect(books.invoices.get(inv.id)!.status).toBe("open");
    expect(books.balance(ada.id, OTHER).held).toBe(10n);
  });

  it("records deposits without a customer id as unattributed", () => {
    const { books } = setup();
    expect(books.apply(dec(transferEvent(VAULT, 9n))).map((f) => f.type)).toEqual(["deposit.unattributed"]);
    expect(books.unattributed).toHaveLength(1);
  });

  it("flags payments to a cubby nobody registered", () => {
    const { books } = setup();
    const [fx] = books.apply(dec(transferEvent(VAULT, 9n, 999n)));
    expect(fx).toMatchObject({ type: "payment.received", customerId: "999", known: false });
  });

  it("debits refunds and payouts, and flags a negative balance", () => {
    const { books, ada } = setup();
    books.apply(dec(transferEvent(VAULT, 50n, 1n)));
    expect(books.apply(dec(vaultEvent("refund", 20n, 1n))).map((f) => f.type)).toEqual(["refund.sent"]);
    expect(books.balance(ada.id, USDC)).toMatchObject({ received: 50n, sent: 20n, held: 30n, unapplied: 30n });
    expect(books.apply(dec(vaultEvent("payout", 40n, 1n))).map((f) => f.type)).toEqual(["payout.sent", "balance.negative"]);
    expect(books.statementFor(ada.id).map((l) => l.amount)).toEqual([50n, -20n, -40n]);
  });

  it("a refund bigger than the credit doesn't eat the next payment, and replay rebuilds the same books", () => {
    vi.useFakeTimers();
    let t = Date.parse("2026-12-01T00:00:00Z");
    const tick = () => { t += 1000; vi.setSystemTime(t); return new Date(t).toISOString(); };
    const at = (raw: RawEvent) => { const e = dec(raw); return { ...e, at: tick() }; };
    tick();
    const { books, ada } = setup();
    tick(); books.addInvoice({ customerId: ada.id, token: USDC, amount: 50n });
    books.apply(at(transferEvent(VAULT, 50n, 1n)));
    const fx = books.apply(at(vaultEvent("refund", 30n, 1n)));
    expect(fx.find((f) => f.type === "balance.negative")).toMatchObject({ unapplied: -30n });
    expect(books.balance(ada.id, USDC).unapplied).toBe(0n);
    tick(); const { invoice } = books.addInvoice({ customerId: ada.id, token: USDC, amount: 40n });
    const paid = books.apply(at({ ...transferEvent(VAULT, 40n, 1n), id: "later-1" }));
    expect(paid.map((f) => f.type)).toContain("invoice.paid");
    expect(books.invoices.get(invoice.id)?.status).toBe("paid");
    const again = books.replay();
    expect(JSON.parse(again.toJSON()).invoices.map((i: { status: string }) => i.status)).toEqual(["paid", "paid"]);
    expect(again.balance(ada.id, USDC)).toMatchObject(books.balance(ada.id, USDC));
    vi.useRealTimers();
  });

  it("records sweeps against treasury, not a customer", () => {
    const { books } = setup();
    expect(books.apply(dec(vaultEvent("sweep", 5n))).map((f) => f.type)).toEqual(["sweep.sent"]);
    expect(books.sweeps).toHaveLength(1);
  });

  it("ignores an event it has already applied", () => {
    const { books, ada } = setup();
    const e = dec(transferEvent(VAULT, 25n, 1n));
    books.apply(e);
    expect(books.apply(e)).toEqual([]);
    expect(books.balance(ada.id, USDC).received).toBe(25n);
  });

  it("returns allocated money to credit when an invoice is voided", () => {
    const { books, ada } = setup();
    const inv = books.addInvoice({ customerId: ada.id, token: USDC, amount: 100n }).invoice;
    books.apply(dec(transferEvent(VAULT, 60n, 1n)));
    books.voidInvoice(inv.id);
    expect(books.invoices.get(inv.id)!.status).toBe("void");
    expect(books.balance(ada.id, USDC).unapplied).toBe(60n);
  });

  it("survives a save and load", () => {
    const { books, ada } = setup();
    books.addInvoice({ customerId: ada.id, token: USDC, amount: 100n });
    const e = dec(transferEvent(VAULT, 30n, 1n));
    books.apply(e);
    const loaded = Books.fromJSON(books.toJSON());
    expect(loaded.balance(ada.id, USDC)).toEqual(books.balance(ada.id, USDC));
    expect(loaded.hasSeen(e.eventId)).toBe(true);
    expect(loaded.addCustomer("Next").id).toBe("2");
  });
});
