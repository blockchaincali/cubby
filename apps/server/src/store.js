// Persists the books, the RPC cursor, the activity feed and webhook subscriptions to one JSON file.
import fs from "node:fs";
import path from "node:path";
import { Books } from "cubby-sdk";

/** `vault` scopes the state: pointing the server at a new vault starts fresh books (the old file is kept). */
export function openStore(dir, vault) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  let state = { books: null, cursor: null, activity: [], webhooks: [], lastPayer: {} };
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (vault && saved.vault && saved.vault !== vault) {
      fs.renameSync(file, path.join(dir, `state.${saved.vault.slice(0, 8)}.json`));
      console.log(`[cubby] new vault ${vault}: previous state kept as state.${saved.vault.slice(0, 8)}.json`);
      state.webhooks = saved.webhooks || [];
    } else state = { ...state, ...saved };
  }
  state.vault = vault;
  state.pqTxs ||= [];
  const books = state.books ? Books.fromJSON(state.books) : new Books();
  const fresh = !state.books;

  let pending;
  function save() {
    clearTimeout(pending);
    pending = setTimeout(() => {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...state, books: books.toJSON() }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      fs.renameSync(tmp, file);
    }, 50);
  }

  return {
    books,
    get cursor() { return state.cursor; },
    set cursor(c) { state.cursor = c; save(); },
    activity: state.activity,
    webhooks: state.webhooks,
    /** Last address that paid each customer, per token: the default refund destination. */
    lastPayer: state.lastPayer,
    /** Transactions whose approval was a post-quantum signature. */
    get pqTxs() { return state.pqTxs; },
    set pqTxs(v) { state.pqTxs = v; },
    save,
    fresh,
  };
}
