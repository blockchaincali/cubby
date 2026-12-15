// Persists the books, the RPC cursor, the activity feed and webhook subscriptions to one JSON file.
import fs from "node:fs";
import path from "node:path";
import { Books } from "cubby-sdk";

export function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  let state = { books: null, cursor: null, activity: [], webhooks: [], lastPayer: {} };
  if (fs.existsSync(file)) state = { ...state, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  const books = state.books ? Books.fromJSON(state.books) : new Books();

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
    save,
  };
}
