import { type CubbyEvent } from "./events.js";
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
    /** Called after each poll with the cursor to persist. */
    onCursor?: (cursor: string) => void | Promise<void>;
    intervalMs?: number;
}
/**
 * Polls Stellar RPC for deposits into the vault's cubbies and for the vault's own outflow
 * events, and feeds them into the books in order.
 */
export declare class Watcher {
    private opts;
    private server;
    private cursor?;
    private timer?;
    private running;
    /** Set if the RPC rejects topic filters; we then filter client-side. */
    private plainFilters;
    constructor(opts: WatcherOptions);
    private filters;
    /** Fetch and apply everything new since the last poll. */
    poll(): Promise<{
        events: CubbyEvent[];
        effects: Effect[];
    }>;
    start(): void;
    stop(): void;
}
