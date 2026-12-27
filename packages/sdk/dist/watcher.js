import { nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { decodeEvent } from "./events.js";
const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR("base64");
/**
 * Polls Stellar RPC for deposits into the vault's cubbies and for the vault's own outflow
 * events, and feeds them into the books in order.
 */
export class Watcher {
    opts;
    server;
    cursor;
    timer;
    running = false;
    /** Set if the RPC rejects topic filters; we then filter client-side. */
    plainFilters = false;
    constructor(opts) {
        this.opts = opts;
        // Stellar RPC allows 5 filters per request and 5 contracts per filter; one filter is the vault's.
        if (opts.tokens.length > 20)
            throw new Error("Watch at most 20 tokens (4 filters of 5 contracts, plus the vault)");
        this.server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith("http://") });
        this.cursor = opts.cursor;
    }
    filters() {
        const vaultTopic = nativeToScVal(this.opts.vault, { type: "address" }).toXDR("base64");
        const groups = [];
        for (let i = 0; i < this.opts.tokens.length; i += 5)
            groups.push(this.opts.tokens.slice(i, i + 5));
        return [
            // transfer(from, to = vault, ...) on each watched token, at most 5 tokens per filter
            ...groups.map((contractIds) => this.plainFilters
                ? { type: "contract", contractIds }
                : { type: "contract", contractIds, topics: [[sym("transfer"), "*", vaultTopic, "**"]] }),
            // refund / payout / sweep from the vault
            { type: "contract", contractIds: [this.opts.vault] },
        ];
    }
    /** Fetch and apply everything new since the last poll. */
    async poll() {
        const events = [];
        for (let page = 0; page < 50; page++) {
            let req;
            if (this.cursor) {
                req = { cursor: this.cursor, filters: this.filters(), limit: 200 };
            }
            else {
                const start = this.opts.startLedger ?? (await this.server.getLatestLedger()).sequence - 720;
                req = { startLedger: start, filters: this.filters(), limit: 200 };
            }
            let res;
            try {
                res = await this.server.getEvents(req);
            }
            catch (err) {
                if (this.plainFilters || !/topic|filter|wildcard/i.test(String(err.message)))
                    throw err;
                this.plainFilters = true; // older RPC: no "**" wildcard. Fetch per token and filter here.
                res = await this.server.getEvents({ ...req, filters: this.filters() });
            }
            for (const e of res.events) {
                const raw = {
                    id: e.id,
                    ledger: e.ledger,
                    ledgerClosedAt: e.ledgerClosedAt,
                    txHash: e.txHash,
                    contractId: e.contractId?.contractId() ?? "",
                    topic: e.topic,
                    value: e.value,
                };
                const decoded = decodeEvent(raw, this.opts.vault);
                if (decoded)
                    events.push(decoded);
            }
            this.cursor = res.cursor;
            if (res.events.length < 200)
                break;
        }
        if (this.opts.attribute) {
            for (const e of events) {
                if (e.kind !== "deposit" || e.customerId !== null)
                    continue;
                try {
                    const id = await this.opts.attribute(e);
                    if (id !== null && id !== undefined)
                        e.customerId = BigInt(id);
                }
                catch { /* leave it unattributed */ }
            }
        }
        const effects = this.opts.books.applyAll(events);
        if (this.cursor)
            await this.opts.onCursor?.(this.cursor);
        if (effects.length)
            await this.opts.onEffects?.(effects, events);
        return { events, effects };
    }
    start() {
        if (this.running)
            return;
        this.running = true;
        const loop = async () => {
            if (!this.running)
                return;
            try {
                await this.poll();
            }
            catch (err) {
                console.error("[cubby] poll failed:", err.message);
            }
            if (this.running)
                this.timer = setTimeout(loop, this.opts.intervalMs ?? 5000);
        };
        void loop();
    }
    stop() {
        this.running = false;
        if (this.timer)
            clearTimeout(this.timer);
    }
}
