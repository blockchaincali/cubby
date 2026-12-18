# Cubby: Stablecoin Virtual Accounts on Stellar

**Virtual accounts for stablecoins on Stellar.** Every customer gets their own deposit address. Every payment lands in one vault, already labelled with who paid. No memos, no spreadsheets.

Built during Stellar Hacks: Full Orbit (14 to 29 December 2026). Runs on Stellar **testnet** (hosted demo) and **mainnet** (real USDC proof).

- **Demo video:** https://youtu.be/XUtxr26peYY
- **Live app (mainnet, real USDC):** https://cubby.up.railway.app · [dashboard](https://cubby.up.railway.app/app)
- **Live app (testnet, free):** https://cubby-testnet.up.railway.app · [dashboard](https://cubby-testnet.up.railway.app/app) · [faucet](https://cubby-testnet.up.railway.app/faucet)
- Every page has a **Mainnet / Testnet** switch. The mainnet copy is read-only: anyone can create and pay an invoice, but no keys that move money are on the server.
- **Vault contract (testnet):** [`CCC3FQ4SIMUAABML4NGKJ6DUSE27K7KNYF5LHVQS26BIN6WF2S7L3N6A`](https://stellar.expert/explorer/testnet/contract/CCC3FQ4SIMUAABML4NGKJ6DUSE27K7KNYF5LHVQS26BIN6WF2S7L3N6A)

## What it does

Today a business that takes stablecoins on Stellar shares one deposit address with every customer and asks each of them to type a memo. When a memo is forgotten, mistyped or stripped by an exchange, the payment arrives with no name on it and someone has to chase it by hand.

Banks solved this long ago with virtual accounts: a unique account number per customer, all landing in one pool. Cubby does the same on Stellar using a primitive that arrived in Protocol 30: **muxed contract addresses (CAP-84)**. A `W…` address is a contract address plus a 64-bit id. Tokens sent to it land in the one contract, and the transfer event carries the id as `to_muxed_id`.

Cubby turns that id into a customer:

1. **One vault contract** (Soroban) holds every customer's money. Refunds, payouts and sweeps leave through it, and it enforces an approval policy on-chain: a second signer above a threshold, plus a daily outflow cap.
2. **A cubby per customer:** `cubbyAddress(vault, customerId)` gives each customer, invoice payer or API key their own W-address.
3. **Books that update themselves:** a watcher reads transfer events, credits the right customer, pays their oldest invoice (partial payments and overpayments included), keeps credit, and sends signed webhooks.
4. **Quantum-safe approvals:** the business can register an **ML-DSA-65** (NIST FIPS 204) public key with the vault. From then on every outflow above the threshold, every policy change and every key rotation needs an ML-DSA-65 signature over exactly that action (token, recipient, amount, customer, one-time nonce), verified on-chain through Protocol 30's ML-DSA host function (CAP-87). Even if the classical Ed25519 keys were forged, an attacker is limited to the threshold per outflow and the daily limit.

## Who it's for

Businesses that get paid by many people in stablecoins: B2B and SaaS invoicing, marketplaces collecting for many sellers, exchanges and wallets that want a deposit address per user without creating and funding thousands of accounts, and API or AI-agent businesses that bill per key.

## How to run

You need Node.js 20 or newer. No Rust, Stellar CLI or secrets are needed to run the demo.

```bash
git clone https://github.com/blockchaincali/cubby && cd cubby
npm install && npm start
```

Or skip the install and use the live app at https://cubby.up.railway.app.

Open http://localhost:3000. That's the product page (with an interactive before-and-after demo), and the merchant dashboard is at http://localhost:3000/app.

Without any keys, the server runs **read-only** against the deployed testnet vault. It watches the chain and reconciles payments live, and you can add customers, create invoices and pay them from your own testnet wallet (Freighter or a compatible wallet, set to Testnet). The `/faucet` page funds a new wallet with test XLM through Friendbot. XLM invoices work with any funded testnet account. Refunds, sweeps and the TUSD test-token faucet are switched off until you add keys.

### Run with your own vault (full mode)

```bash
cd scripts && npm install
npm run deploy:vault     # deploys your own vault; writes keys to scripts/.env and the address to deployments/testnet.json
npm run setup:demo       # issues a TUSD test token, funds a demo payer, sets the vault policy, registers the ML-DSA-65 approver, writes apps/server/.env
cd .. && npm start
```

### Environment variables (`apps/server/.env`, written by `setup:demo`)

| Variable | Needed for | Notes |
| --- | --- | --- |
| `CUBBY_ADMIN_SECRET` | refunds, payouts, sweeps | testnet key of the vault admin; without it the server is read-only |
| `CUBBY_APPROVER_SECRET` | outflows above the policy threshold | the vault's second signer |
| `CUBBY_DEMO_PAYER_SECRET` | the testnet faucet on the pay page | sends test tokens to a visitor's wallet |
| `CUBBY_PQ_SEED` | post-quantum approvals | 32-byte hex seed of the vault's ML-DSA-65 approver key |
| `RPC_URL` | optional | defaults to `https://soroban-testnet.stellar.org` |
| `PORT`, `DATA_DIR`, `PUBLIC_URL` | optional | server port, where state is stored, public base URL |
| `CUBBY_ENV` | optional | `mainnet` runs against `deployments/mainnet.json` |
| `CUBBY_MAINNET_URL`, `CUBBY_TESTNET_URL` | optional | the two hosted copies, for the Mainnet / Testnet switch |

### Tests

```bash
cd packages/sdk && npm install && npm test      # 23 SDK tests
cd contracts && cargo test                      # 18 vault contract tests (needs Rust)
```

GitHub Actions runs both on every push, builds the contract with `stellar contract build`, and publishes the WASM and its SHA-256 to the [`vault-latest` release](https://github.com/blockchaincali/cubby/releases/tag/vault-latest). `deploy:vault` checks that hash before deploying.

## Verify it on Stellar (testnet)

| What | ID |
| --- | --- |
| Vault contract | [`CCC3FQ4S…3N6A`](https://stellar.expert/explorer/testnet/contract/CCC3FQ4SIMUAABML4NGKJ6DUSE27K7KNYF5LHVQS26BIN6WF2S7L3N6A) |
| Vault WASM upload | [`3a3dfdd9…4326`](https://stellar.expert/explorer/testnet/tx/3a3dfdd9d61680db03390454d7f14475205e5125a8e6457948965856b65b4326) |
| Vault deployment | [`8bf61e70…4b0b`](https://stellar.expert/explorer/testnet/tx/8bf61e70cdcb6b81a53b099a3d9d858754916fa9a6fd23a13b2f663f15db4b0b) |
| TUSD test token (SAC) | [`CDLIHHXL…ZBXK`](https://stellar.expert/explorer/testnet/contract/CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK) |
| TUSD token deployment | [`09aa3cee…8e89`](https://stellar.expert/explorer/testnet/tx/09aa3cee2eeddc6cb9f0d59e3b1939cacb58b2298054d04ab7f314191a4a8e89) |
| A customer paying an invoice into their own W-address, from a wallet (first vault, before the post-quantum upgrade: [`CC3A36UG…WFBQ`](https://stellar.expert/explorer/testnet/contract/CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ)) | [`1fce6a92…1f72`](https://stellar.expert/explorer/testnet/tx/1fce6a927b22a9716774aeb7de8420b5a63370e4da14e7328509bcd9d5ac1f72) |
| Every other payment | listed with explorer links on the vault page above, under “Live proof” on the product page, and in the dashboard's activity feed |

## Verify it on Stellar (mainnet)

A small production deployment with real USDC, to show the full path works outside testnet. Its limits are deliberately tiny: approval above 5 USDC or 20 XLM, at most 50 USDC or 100 XLM out per day.

| What | ID |
| --- | --- |
| Vault contract (mainnet) | [`CCXHRFGI…SDI3`](https://stellar.expert/explorer/public/contract/CCXHRFGIATT7EQJQL6OYUBFDVYI3Q2UK6TC7HVL4GUR5K75Q3VVVSDI3) |
| Code upload | [`8c17cf31…1f13`](https://stellar.expert/explorer/public/tx/8c17cf31e1b5a26125945f755c93a013d05aea96359c9e7159ef8b757a5c1f13) |
| Vault creation | [`318ed960…40ce`](https://stellar.expert/explorer/public/tx/318ed9607deef3196cd5817ead72265efc20d27d4abf3bbbdf4592def4e340ce) |
| USDC policy | [`15724823…fa41`](https://stellar.expert/explorer/public/tx/15724823573a2156f93d8519a0069424c51e67cd73527c9aae2ab0f480bcfa41) |
| XLM policy | [`4c8583c1…e4dc`](https://stellar.expert/explorer/public/tx/4c8583c190e6ca97f71f1fc727bc68271dbdeb8307472ab9878c8acf03d6e4dc) |
| Post-quantum approver registered (ML-DSA-65) | [`61279805…d189`](https://stellar.expert/explorer/public/tx/6127980593408ab33651b0697d47025557b6f965b1c24cb95b3c219702b6d189) |
| **Real USDC payment:** 0.25 USDC into customer #1's own W-address, attributed and reconciled automatically | [`b91a830b…301c`](https://stellar.expert/explorer/public/tx/b91a830ba8aae9258a7dedd30a90c5d3e642ac205e661fbdcdedc3ae95dc301c) |
| **Real USDC payment:** 0.10 USDC into customer #4's own W-address | [`b751656e…545f`](https://stellar.expert/explorer/public/tx/b751656e8c45a61b0b73baaf76accdad852f9022b24b87b02729f2c410e5545f) |

Both payments are ordinary token transfers from a wallet to a `W…` address. On-chain they land in the one vault contract with `destination_muxed_id` 1 and 4, which is how Cubby knows who paid without any memo.

Deploy your own with `cd scripts && npm run deploy:mainnet` (it never asks for a personal wallet's key: it prints an address to fund, checks each step's cost before paying, and resumes safely), run it with `npm run start:mainnet`, and get everything back with `npm run recover:mainnet -- <your address>`. Uploading the contract code cost about 14.4 XLM; everything else cost well under 1 XLM.

## Repository layout

| Path | What |
| --- | --- |
| `contracts/vault` | The vault contract (Rust, soroban-sdk 30): refunds, payouts and sweeps with an approval threshold, a daily limit and ML-DSA-65 post-quantum approval, each emitting an event tagged with the customer id |
| `packages/sdk` | `cubby-sdk` (TypeScript): W-address helpers, event decoder, `Books` reconciliation engine, `Watcher` for Stellar RPC |
| `apps/server` | Express server: REST API, live watcher, event stream, HMAC-signed webhooks, product page, dashboard (`/app`) and hosted checkout (`/pay/:invoice`) |
| `scripts` | `deploy:vault` and `setup:demo`, Node only |
| `spike` | The first end-to-end check that W-addresses work on testnet |

## What's finished, and what isn't

Finished and running on testnet:
- Vault contract with on-chain approval policy, daily limit and ML-DSA-65 post-quantum approval: replay, tampered amount, wrong recipient and wrong key are all rejected, and a signature made by the TypeScript SDK verifies in the contract (18 tests).
- Post-quantum approval costs about 2.9 million CPU instructions per outflow, well inside a transaction's budget.
- Payments to per-customer W-addresses, attributed from the transfer event and reconciled against invoices: exact, partial and overpayments, with credit, plus post-quantum message signing that matches the contract byte for byte (23 SDK tests).
- Dashboard with a live activity feed, invoices, statements, refunds with the two-signer flow, sweeps and webhooks.
- Hosted checkout that builds the payment for Freighter-compatible wallets, with a testnet funding step.

Honest limits:
- **Mainnet is a small proof deployment**, not a service: the vault is unaudited, so its limits are tiny and the hosted demo runs on testnet.
- **Wallet support for W-addresses is new.** Protocol 30 addresses only recently went live, so not every wallet or exchange can send to a `W…` address from its own send screen yet. Cubby's checkout builds the transaction itself, so Freighter-compatible wallets work today.
- **x402 is not integrated yet.** `@x402/stellar` rejects W-addresses as `payTo`: its destination check allows G, C and M addresses only. The facilitator already compares the recipient with `payTo`, so support needs a one-line change upstream. Per-API-key billing is shown as a use case, not as a finished feature.
- **The "Try it" section on the product page is an in-page simulation** that explains the idea. The live behaviour is in the dashboard and on-chain.
- **The post-quantum key lives with the server** (`CUBBY_PQ_SEED`) in this demo, so one machine holds both keys. In production it belongs on a separate device or HSM, which is the point of a second approver.
- **State is a JSON file** (`DATA_DIR/state.json`). That's fine for a demo; a real deployment would use a database.
- The `TUSD` token is a test dollar issued for the demo, not real USDC.

## Findings

- `@stellar/stellar-sdk` 17.5 encodes, decodes and round-trips W-addresses (`Address.muxedContract`), and exposes XDR fields as properties rather than methods.
- A token transfer to a W-address emits `[transfer, from, to(C), asset]` with data `{amount, to_muxed_id}`, so attribution needs no off-chain mapping beyond the id.
