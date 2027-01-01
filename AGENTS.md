# AGENTS.md

Notes for AI agents and judges running Cubby. The [README](README.md) has the full story.

## Fastest check: the live app

- Testnet (every feature, free test money): https://cubby-testnet.up.railway.app
- Dashboard: https://cubby-testnet.up.railway.app/app · Vault Lab: /lab · Pricing: /pricing · Faucet: /faucet · Docs: /docs
- Mainnet (real USDC, read-only): https://cubby.up.railway.app
- Testnet vault: `CD72R6LXMMRAXBKRVGQZSWYMNHBTNSDSOWYMNSH7IQSZZTXVYVBVELZZ`
- Mainnet vault: `CCXHRFGIATT7EQJQL6OYUBFDVYI3Q2UK6TC7HVL4GUR5K75Q3VVVSDI3`

## Run it locally

Needs Node.js 22.12+. No keys or Rust needed for the demo.

```bash
git clone https://github.com/blockchaincali/cubby && cd cubby
npm install
npm start            # http://localhost:3000, dashboard at /app
```

Without keys the server is read-only against the deployed testnet vault: it watches the chain, reconciles payments, and lets you create customers and invoices and pay them from any testnet wallet. Refunds, sweeps, billing charges, the AI operator and x402 need keys (see below).

## Full mode (your own vault)

```bash
cd scripts && npm install
npm run deploy:vault   # deploy a vault; writes scripts/.env and deployments/testnet.json
npm run setup:demo     # test token, demo payer, policy, ML-DSA-65 approver; writes apps/server/.env
cd .. && npm start
```

Environment variables live in `apps/server/.env` (never committed). Names only, no values:

| Variable | Purpose |
| --- | --- |
| `CUBBY_ADMIN_SECRET` | vault admin; enables refunds, payouts, sweeps, billing charges, x402 settlement |
| `CUBBY_APPROVER_SECRET` | the vault's second signer |
| `CUBBY_DEMO_PAYER_SECRET` | testnet faucet and the demo AI agent's wallet |
| `ORBIO_API_KEY` | AI operator and docs assistant (any network; a read-only copy's operator can't refund or sweep); optional `ORBIO_BASE_URL`, `ORBIO_MODEL` |
| `CUBBY_TESTNET_URL`, `CUBBY_MAINNET_URL` | the other network's copy: the network switch, and where a copy without a model key sends docs questions |
| `CUBBY_X402_PRICE` | default price per paid API call |
| `CUBBY_FEE_ACCOUNT` | Cubby's fee account on mainnet (derived automatically on testnet) |
| `CUBBY_ENV` | `mainnet` to run against `deployments/mainnet.json` |
| `RPC_URL`, `PORT`, `DATA_DIR`, `PUBLIC_URL` | optional |

## Tests

```bash
npm test                  # 24 SDK tests and 39 server tests
npm run test:contract     # 18 contract tests (needs Rust)
```

## Layout

- `contracts/vault` — Soroban vault (W-addresses, payout policy, daily cap, ML-DSA-65 approvals)
- `packages/sdk` — TypeScript SDK (`cubbyAddress`, watcher, reconciliation, PQ messages); `dist/` is committed
- `apps/server` — Express server and every web page (`public/`); billing in `src/billing.js`, x402 in `src/x402.js`
- `scripts` — deploy, setup, policy and key-rotation scripts
- `deployments/*.json` — contract ids per network

## What's mocked or unfinished

See "What's finished, and what isn't" in the README. In short: the mainnet vault is unaudited and has tiny limits; the home page's "Try it" panel is an in-page simulation; the testnet approver key is published on purpose; billing doesn't yet expire or renew plans.
