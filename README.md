# Cubby

**One vault. A cubby for every customer.**

Cubby gives businesses virtual accounts for stablecoins on Stellar. Every customer, invoice or AI agent gets its own deposit address on a single vault contract, and every payment reconciles itself: per-customer balances, statements, refunds and webhooks.

Built for Stellar Hacks: Full Orbit (December 2026).

## The problem

A business that holds money for many customers on Stellar smart accounts has two bad options today:

- **One shared contract address.** Every payment lands in the same pile, and someone matches them to customers by hand.
- **One contract per customer.** Clean books, but a deployment and storage cost for every single customer.

## The idea

Protocol 30 (Bell) added muxed contract addresses (CAP-84): a `W...` address is a contract address plus a 64-bit id. Tokens sent to a W-address land in the one contract, and the transfer event carries the id as `to_muxed_id`.

Cubby is the product layer on top of that primitive:

- **Vault:** one smart account holds USDC, EURC or USDT0 for all customers.
- **Cubbies:** a W-address per customer, invoice or API key, with QR codes and pay links.
- **Reconciliation:** exact, partial and overpayments matched automatically into per-customer statements.
- **Refunds:** back to the original payer in one click.
- **Developers:** an npm SDK and webhooks, so any marketplace, payroll tool or API business can add virtual accounts.
- **Agents:** x402 sellers give each customer's API key its own cubby, so every machine payment is attributed.

## Status

Work in progress.

- `spike/`: end-to-end check of W-addresses on testnet. **Passed**: two payments to two W-addresses on one contract, each transfer event carried the right `to_muxed_id`, and both landed in the one contract balance.
- `contracts/vault`: the Cubby vault contract (Soroban, SDK 30). Refunds, payouts and sweeps with a per-token approval threshold and daily outflow limit; every outflow emits an event tagged with the customer id. 9 tests passing (`cd contracts && cargo test`). GitHub Actions runs the tests, builds the WASM with `stellar contract build` and publishes it to the [`vault-latest` release](https://github.com/blockchaincali/cubby/releases/tag/vault-latest).

- `packages/sdk`: the `cubby-sdk` TypeScript package. W-addresses for customers, an event decoder, the `Books` reconciliation engine (exact, partial and overpayments, credit carried to the next invoice, refunds, payouts, sweeps, unattributed deposits, idempotent replay) and a `Watcher` that polls Stellar RPC. 19 tests passing, checked against W-addresses produced on testnet.
- **Testnet vault:** [`CC3A36UG…WFBQ`](https://stellar.expert/explorer/testnet/contract/CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ) (see `deployments/testnet.json`).

- `apps/server`: the Cubby app. REST API (customers, invoices, refunds, payouts, sweeps), the live Watcher on the vault, signed webhooks, a merchant dashboard and a hosted pay page (Freighter, or a demo payer for people without a wallet).

### Run the app locally

```bash
cd scripts && npm install
npm run deploy:vault      # once: deploys the vault
npm run setup:demo        # once: TUSD test dollar, demo payer, vault policy, server keys
cd ../apps/server && npm install
npm start                 # http://localhost:3000
```

### Deploy the vault to testnet

No Rust or Stellar CLI needed, only Node.js:

```bash
cd scripts
npm install
npm run deploy:vault
```

It creates and funds testnet admin and approver keys (saved to `scripts/.env`), downloads the CI-built WASM, checks its hash, deploys the vault and writes the address to `deployments/testnet.json`.

### Run the spike

```bash
cd spike
npm install
npm run spike
```

It funds two throwaway testnet accounts, deploys a stand-in vault contract, pays two different W-addresses on it, and checks that each transfer event carries the right `to_muxed_id` and that both payments land in the one contract balance.

## Findings so far

- `@stellar/stellar-sdk` 17.5 encodes, decodes and round-trips W-addresses (`Address.muxedContract`).
- `@x402/stellar` does not yet accept W-addresses as `payTo`: its destination check allows G, C and M addresses only. The facilitator compares the transfer recipient with `payTo`, so supporting W is a one-line change to that check.
