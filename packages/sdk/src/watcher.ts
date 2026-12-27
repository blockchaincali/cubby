import { nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, type CubbyEvent, type RawEvent } from "./events.js";
import type { Books, Effect } from "./books.js";

export interface WatcherOptions {
  rpcUrl: string;
  /** The vault contract (C...). */
  vault: string;
  /** Token contracts to watch for deposits (USDC, EURC, ... SAC addresses). At most 4. */
  tokens: string[];
  books: Books;
  /** Where to start the first time. Defaults to ~1 hour ago. Ignored once a cursor exists. */
  startLedger?: number;
  /** Resume from a saved cursor. */
  cursor?: string;
  onEffects?: (effects: Effect[], events: CubbyEvent[]) => void | Promise<void>;
  /**
   * Attribute a deposit that arrived at the plain vault address (no muxed id), e.g. a cross-chain
   * mint whose customer id travels in CCTP hook data. Return the customer id, or null to leave it
   * unattributed.
   */
  attribute?: (event: CubbyEvent & { kind: "deposit" }) => Promise<bigint | null> | bigint | null;
  /** Called after each poll with the cursor to persist. */
  onCursor?: (cursor: string) => void | Promise<void>;
  intervalMs?: number;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");

/**
 * Polls Stellar RPC for deposits into the vault's cubbies and for the vault's own outflow
 * events, and feeds them into the books in order.
 */
export class Watcher {
  private server: rpc.Server;
  private cursor?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  /** Set if the RPC rejects topic filters; we then filter client-side. */
  private plainFilters = false;

  constructor(private opts: WatcherOptions) {
    // Stellar RPC allows 5 filters per request and 5 contracts per filter; one filter is the vault's.
    if (opts.tokens.length > 20) throw new Error("Watch at most 20 tokens (4 filters of 5 contracts, plus the vault)");
    this.server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith("http://") });
    this.cursor = opts.cursor;
  }

  private filters(): rpc.Api.EventFilter[] {
    const vaultTopic = nativeToScVal(this.opts.vault, { type: "address" }).toXDR("base64");
    const groups: string[][] = [];
    for (let i = 0; i < this.opts.tokens.length; i += 5) groups.push(this.opts.tokens.slice(i, i + 5));
    return [
      // transfer(from, to = vault, ...) on each watched token, at most 5 tokens per filter
      ...groups.map((contractIds): rpc.Api.EventFilter => this.plainFilters
        ? { type: "contract", contractIds }
        : { type: "contract", contractIds, topics: [[sym("transfer"), "*", vaultTopic, "**"]] }),
      // refund / payout / sweep from the vault
      { type: "contract", contractIds: [this.opts.vault] },
    ];
  }

  /** Fetch and apply everything new since the last poll. */
  async poll(): Promise<{ events: CubbyEvent[]; effects: Effect[] }> {
    const events: CubbyEvent[] = [];
    for (let page = 0; page < 50; page++) {
      let req: rpc.Api.GetEventsRequest;
      if (this.cursor) {
        req = { cursor: this.cursor, filters: this.filters(), limit: 200 };
      } else {
        const start = this.opts.startLedger ?? (await this.server.getLatestLedger()).sequence - 720;
        req = { startLedger: start, filters: this.filters(), limit: 200 };
      }
      let res: rpc.Api.GetEventsResponse;
      try {
        res = await this.server.getEvents(req);
      } catch (err) {
        if (this.plainFilters || !/topic|filter|wildcard/i.test(String((err as Error).message))) throw err;
        this.plainFilters = true; // older RPC: no "**" wildcard. Fetch per token and filter here.
        res = await this.server.getEvents({ ...req, filters: this.filters() });
      }
      for (const e of res.events) {
        const raw: RawEvent = {
          id: e.id,
          ledger: e.ledger,
          ledgerClosedAt: e.ledgerClosedAt,
          txHash: e.txHash,
          contractId: e.contractId?.contractId() ?? "",
          topic: e.topic,
          value: e.value,
        };
        const decoded = decodeEvent(raw, this.opts.vault);
        if (decoded) events.push(decoded);
      }
      this.cursor = res.cursor;
      if (res.events.length < 200) break;
    }
    if (this.opts.attribute) {
      for (const e of events) {
        if (e.kind !== "deposit" || e.customerId !== null) continue;
        try {
          const id = await this.opts.attribute(e);
          if (id !== null && id !== undefined) e.customerId = BigInt(id);
        } catch { /* leave it unattributed */ }
      }
    }
    const effects = this.opts.books.applyAll(events);
    if (this.cursor) await this.opts.onCursor?.(this.cursor);
    if (effects.length) await this.opts.onEffects?.(effects, events);
    return { events, effects };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.poll();
      } catch (err) {
        console.error("[cubby] poll failed:", (err as Error).message);
      }
      if (this.running) this.timer = setTimeout(loop, this.opts.intervalMs ?? 5000);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
