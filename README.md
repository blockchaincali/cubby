# Cubby: Stablecoin Virtual Accounts on Stellar

**Virtual accounts for stablecoins on Stellar.** Every customer gets their own deposit address. Every payment lands in one vault, already labelled with who paid. No memos, no spreadsheets.

Built during Stellar Hacks: Full Orbit (December 2026 to 1 January 2027). Runs on Stellar **testnet** (hosted demo) and **mainnet** (real USDC proof).

- **Demo video:** https://youtu.be/iLiIn0dAZzg
- **Try it here (testnet, free, recommended for judging):** https://cubby-testnet.up.railway.app · [dashboard](https://cubby-testnet.up.railway.app/app) · [faucet](https://cubby-testnet.up.railway.app/faucet). Every feature works here with test money, no real wallet funds needed.
- **Live on mainnet (real USDC proof):** https://cubby.up.railway.app · [dashboard](https://cubby.up.railway.app/app)
- **Docs:** https://cubby-testnet.up.railway.app/docs (quickstart, concepts, REST API with live calls, webhooks, SDK, x402)
- Every page has a **Mainnet / Testnet** switch. The mainnet copy is read-only: anyone can create and pay an invoice, but no keys that move money are on the server.
- **Vault contract (testnet):** [`CD72R6LXMMRAXBKRVGQZSWYMNHBTNSDSOWYMNSH7IQSZZTXVYVBVELZZ`](https://stellar.expert/explorer/testnet/contract/CD72R6LXMMRAXBKRVGQZSWYMNHBTNSDSOWYMNSH7IQSZZTXVYVBVELZZ), deployed from the [verified build](https://github.com/blockchaincali/cubby/releases/tag/vault-v1.0.0)

## What it does

Exchanges, custodial wallets and payment services on Stellar commonly take deposits into one shared account and tell customers apart by a memo. It happens often enough that Stellar has a standard for it: [SEP-29](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0029.md) lets an account declare that payments to it need a memo. When a memo is forgotten or mistyped, the payment arrives with no name on it and someone has to chase it by hand.

Banks solved this long ago with virtual accounts: a unique account number per customer, all landing in one pool. Cubby does the same on Stellar using a primitive that arrived in Protocol 30: **muxed contract addresses (CAP-84)**. A `W…` address is a contract address plus a 64-bit id. Tokens sent to it land in the one contract, and the transfer event carries the id as `to_muxed_id`.

Cubby turns that id into a customer:

1. **One vault contract** (Soroban) holds every customer's money. Refunds, payouts and sweeps leave through it, and it enforces an approval policy on-chain: a second signer above a threshold, plus a daily outflow cap.
2. **A cubby per customer:** `cubbyAddress(vault, customerId)` gives each customer, invoice payer or API key their own W-address.
3. **Books that update themselves:** a watcher reads transfer events, credits the right customer, pays their oldest invoice (partial payments and overpayments included), keeps credit, and sends signed webhooks.
4. **Quantum-safe approvals, signed on the approver's own device:** the business registers an **ML-DSA-65** (NIST FIPS 204) public key with the vault. From then on every outflow above the threshold, every policy change and every key rotation needs an ML-DSA-65 signature over exactly that action (token, recipient, amount, customer, one-time nonce), verified on-chain through Protocol 30's ML-DSA host function (CAP-87). The key never touches the server: the server opens an approval request, and the approver's phone or laptop (the `/approver` page) rebuilds the message from the request's details, signs it in the browser and sends back only the signature. A stolen server key is limited to the threshold per outflow and the daily cap.
5. **Pay from another chain, still into your cubby:** a customer holding USDC on Base (Ethereum L2) pays the same invoice through **Circle CCTP V2**. The pay page burns USDC on Base with `depositForBurnWithHook` to Circle's `CctpForwarder` on Stellar, naming the vault as the forward recipient and the customer's id in the hook's integrator payload. Cubby fetches Circle's attestation, calls `mint_and_forward` on Stellar, and credits the deposit to that customer's cubby, the same way as a native payment. If someone else relays the mint, Cubby still attributes it by reading the CCTP message from the transaction.
6. **x402 pay-per-call into a W-address:** each API key or AI agent is a customer with its own cubby. A call to `/api/agent/quote` answers HTTP 402 with that key's W-address as `payTo`; the caller pays and gets the data, and the money lands in the vault already labelled with the key. Each key can carry its own price per call, set from the dashboard (or `POST /api/agent/price`), and the 402 quotes exactly that key's rate. Built on the official x402 packages, with the two-method extension W-addresses need (see [docs/x402-w-addresses.md](docs/x402-w-addresses.md)).

## Who it's for

Businesses that get paid by many people in stablecoins: B2B and SaaS invoicing, marketplaces collecting for many sellers, exchanges and wallets that want a deposit address per user without creating and funding thousands of accounts, and API or AI-agent businesses that bill per key.

## Business model

Cubby charges the way payment infrastructure does: a small fee on each payment it reconciles, plus a flat plan once a business grows ([pricing page](https://cubby-testnet.up.railway.app/pricing)).

| | Starter | Growth | Scale |
|---|---|---|---|
| Monthly | free | 49 | 299 |
| Fee per payment | 0.5%, max 5 | 0.2%, max 2 | 0.1%, max 1 |
| Cubbies | 25 | 2,500 | unlimited |
| Invoices a month | 100 | unlimited | unlimited |
| AI operator requests a month | 100 | 2,000 | unlimited |

- **Fees accrue per payment.** Each stablecoin payment that lands in a cubby adds its fee to the month's total, recorded next to the payment's transaction (XLM carries no fee).
- **Cubby gets paid through the vault's own rules.** Settling fees, or paying for a plan, is a `sweep` from the merchant's vault to the merchant's own **muxed address on Cubby's fee account** (`M…`: Cubby's account plus a merchant id derived from the vault), so Cubby's revenue arrives already labelled with who paid. Above the approval threshold it waits for the merchant's post-quantum signature, and the daily cap counts it. Cubby never holds a key that can pull money.
- **Limits are enforced** with HTTP 402: creating a cubby, invoice, webhook or operator request past the plan's limit answers 402 with the plan to upgrade to, and the dashboard opens the upgrade dialog right there.
- Code: [`apps/server/src/billing.js`](apps/server/src/billing.js), with tests in `apps/server/test/billing.test.js`. On testnet the whole loop runs with test dollars; the mainnet copy shows billing read-only.

## How to run

You need Node.js 22.12 or newer. No Rust, Stellar CLI or secrets are needed to run the demo.

```bash
git clone https://github.com/blockchaincali/cubby && cd cubby
npm install && npm start
```

Or skip the install and use the live app at https://cubby-testnet.up.railway.app (testnet, every feature on).

Open http://localhost:3000. That's the product page (with an interactive before-and-after demo), and the merchant dashboard is at http://localhost:3000/app.

Without any keys, the server runs **read-only** against the deployed testnet vault. It watches the chain and reconciles payments live, and you can add customers, create invoices and pay them from your own testnet wallet (any major Stellar wallet through the [Stellar Wallets Kit](https://stellarwalletskit.dev): Varial (formerly Freighter), xBull, Lobstr, Albedo, Hana and more, set to Testnet). The `/faucet` page funds a new wallet with test XLM through Friendbot. XLM invoices work with any funded testnet account. Refunds, sweeps and the TUSD test-token faucet are switched off until you add keys.

### Run with your own vault (full mode)

```bash
cd scripts && npm install
npm run deploy:vault     # deploys your own vault; writes keys to scripts/.env and the address to deployments/testnet.json
npm run setup:demo       # issues a TUSD test token, funds a demo payer, sets the vault policy, registers the ML-DSA-65 approver, writes apps/server/.env
cd .. && npm start
```

`setup:demo` keeps the post-quantum seed on your machine (`scripts/.env`) and, on testnet only, publishes it in `deployments/testnet.json` so visitors can try the approver page. `npm run pq:rotate` registers a new approver key, signed by the old one.

Try the paid API as an AI agent (testnet): `npm run agent -- https://cubby-testnet.up.railway.app rk_myagent`. To pay from an identity made with the Stellar CLI instead, as in Stellar's agent-CLI x402 guide:

```bash
stellar keys generate agent-1 --network testnet --fund
cd apps/server && STELLAR_SECRET="$(stellar keys secret agent-1)" npm run agent -- https://cubby-testnet.up.railway.app rk_myagent
```

Pay a testnet USDC invoice from Base Sepolia: create a USDC invoice in the testnet dashboard, open its pay page and use **Pay from another chain**. You need an EVM wallet (MetaMask, Rabby, Coinbase Wallet) with a little Base Sepolia ETH and test USDC from [faucet.circle.com](https://faucet.circle.com). Fast transfers settle in about a minute; standard ones wait for Base finality.

On Railway (or any host), attach a volume and set `DATA_DIR` to it so the SQLite database survives redeploys.

### Environment variables (`apps/server/.env`, written by `setup:demo`)

| Variable | Needed for | Notes |
| --- | --- | --- |
| `CUBBY_ADMIN_SECRET` | refunds, payouts, sweeps | testnet key of the vault admin; without it the server is read-only |
| `CUBBY_APPROVER_SECRET` | outflows above the policy threshold | the vault's second signer |
| `CUBBY_DEMO_PAYER_SECRET` | the testnet faucet on the pay page | sends test tokens to a visitor's wallet |
| `CUBBY_X402_PRICE` | optional | default price of one paid API call in the first token (0.05 on testnet, 0.01 on mainnet); each API key can override it from the dashboard |
| `ORBIO_API_KEY` | the AI operator and docs assistant (any network; on a read-only copy the operator can't refund or sweep) | key for Orbio's inference gateway; without it the operator is hidden. Optional: `ORBIO_BASE_URL`, `ORBIO_MODEL` |
| `CUBBY_FEE_ACCOUNT` | optional, mainnet billing | Cubby's fee account (G…). On testnet it is derived from the admin key and created at startup |
| `RPC_URL` | optional | defaults to `https://soroban-testnet.stellar.org` |
| `PORT`, `DATA_DIR`, `PUBLIC_URL` | optional | server port, the folder for the SQLite database, public base URL |
| `CUBBY_ENV` | optional | `mainnet` runs against `deployments/mainnet.json` |
| `CUBBY_MAINNET_URL`, `CUBBY_TESTNET_URL` | optional | the two hosted copies, for the Mainnet / Testnet switch |

### Tests

From the repository root, after `npm install`:

```bash
npm test                  # 24 SDK tests and 39 server tests
npm run test:contract     # 18 vault contract tests (needs Rust)
```

The server tests start a real keyless copy of the app and call its API, and cover the approver device, x402, SQLite, CCTP, Vault Lab, AI operator, billing and webhooks.

GitHub Actions runs each suite when its code changes, builds the contract with `stellar contract build`, and publishes the WASM and its SHA-256 to the [`vault-latest` release](https://github.com/blockchaincali/cubby/releases/tag/vault-latest). `deploy:vault` checks that hash before deploying.

**Verifiable builds (SEP-55).** The *Verified vault release* workflow builds the vault in a clean GitHub runner with `source_repo=github:blockchaincali/cubby` in its metadata, publishes it as a release, attests it with GitHub's build provenance and registers it with StellarExpert. `npm run deploy:vault -- --verified` deploys that exact file (hash checked), and anyone can check a vault with `stellar contract verify --id <vault>`. The testnet vault runs this build; the mainnet vault predates it and will move to it on its next deployment.

## Verify it on Stellar (testnet)

| What | ID |
| --- | --- |
| Vault contract, deployed from the verified build | [`CD72R6LX…ELZZ`](https://stellar.expert/explorer/testnet/contract/CD72R6LXMMRAXBKRVGQZSWYMNHBTNSDSOWYMNSH7IQSZZTXVYVBVELZZ) |
| Verified build: release `vault-v1.0.0`, WASM sha256 `95e29d1a…0004`, GitHub build attestation | [release](https://github.com/blockchaincali/cubby/releases/tag/vault-v1.0.0) · [attestations](https://github.com/blockchaincali/cubby/attestations) |
| Vault WASM upload | [`2812d521…2a0f`](https://stellar.expert/explorer/testnet/tx/2812d5213de6146418344d5de886203851871a1ff08a32ecde9fa98979772a0f) |
| Vault deployment | [`e031d6c2…e642`](https://stellar.expert/explorer/testnet/tx/e031d6c2f3013035f77405992b88520e3a8a9b7f569df42763d14766cabbe642) |
| Post-quantum approver registered on this vault | [`c62483a1…c7de`](https://stellar.expert/explorer/testnet/tx/c62483a15e0bcaea3f31c8331e29cea4905ebc8e530f5884a6c061554b1ac7de) |
| TUSD test token (SAC) | [`CDLIHHXL…ZBXK`](https://stellar.expert/explorer/testnet/contract/CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK) |
| TUSD token deployment | [`09aa3cee…8e89`](https://stellar.expert/explorer/testnet/tx/09aa3cee2eeddc6cb9f0d59e3b1939cacb58b2298054d04ab7f314191a4a8e89) |

**Payments, approvals and billing on this vault**

| What | ID |
| --- | --- |
| A customer paying an invoice into their W-address on this vault (Atlas Analytics, 40 TUSD, inv_13) | [`62946357…d28b`](https://stellar.expert/explorer/testnet/tx/629463574ebaaaed4944718c01b3e433f64235312f80a0951de041ef7865d28b) |
| The built-in demo wallet paying a 40 TUSD invoice (inv_15) into the customer's W-address | [`cbd3f288…1688`](https://stellar.expert/explorer/testnet/tx/cbd3f28826252852cbd3451851abe99cca2b79a5d3ba40bc1180a92b34501688) |
| **Cross-chain on this vault:** 2.00 USDC burned on Base Sepolia from MetaMask, minted on Stellar through Circle CCTP V2 into Northwind Studio's cubby (id 1), paying inv_16 | [`f51ac036…d28d`](https://stellar.expert/explorer/testnet/tx/f51ac036824a86cc4e1643319784a4d021c7ac09edcca21b161601381e6cd28d) |
| A 550 TUSD refund above the threshold, signed with ML-DSA-65 on the approver device (the server never held the key) | [`53e03c58…ab39`](https://stellar.expert/explorer/testnet/tx/53e03c58269cc6e5287a1933f3910e01819d9bdfbd9eee6a15f518b2a857ab39) |
| A 600 TUSD sweep approved with an ML-DSA-65 signature, verified on chain | [`95dc7568…90db`](https://stellar.expert/explorer/testnet/tx/95dc7568312b3ffdced005023659c9aeead1b75ce9f66455c35af1e4be4f90db) |
| x402: an AI agent's paid call at a per-key price (0.02 TUSD for `rk_partner`), into the key's own W-address | [`09387c10…6cd2`](https://stellar.expert/explorer/testnet/tx/09387c10de64e8d7afcdd81642d32288fad92d4c1c00260154854044021f6cd2) |
| Billing: the Growth plan paid from the vault to the merchant's muxed address on Cubby's fee account | [`a2326dbf…a5f2`](https://stellar.expert/explorer/testnet/tx/a2326dbf7dd920041f4684575107c5b482c99ca45571d86fac6307ff5c63a5f2) |
| Billing: a month's Cubby fees settled the same way | [`b44a33b7…2459`](https://stellar.expert/explorer/testnet/tx/b44a33b70cf65693f757a9341125a60f4e5b03a097a45a3860361170dff72459) |
| EURC payout policy set with a post-quantum signature | [`9b742eaa…825e`](https://stellar.expert/explorer/testnet/tx/9b742eaa7c4ec645bd6d4d9fac2164722ad5b72db46c64402e320cfebe78825e) |

Every other payment is listed with explorer links on the vault page above, under “Live proof” on the product page, and in the dashboard's activity feed.

**Attacks the vault refused.** Each of these was sent to the live vault from the [Vault Lab](https://cubby-testnet.up.railway.app/lab) and failed on chain, as it should. Run them again yourself from that page.

| Attack | Failed transaction |
| --- | --- |
| No post-quantum approval on a large refund | [`3bca43e3…9148`](https://stellar.expert/explorer/testnet/tx/3bca43e32b197e67230b659ca6f2cf7ae399f06f92cab10a82970db32b7f9148) |
| Amount changed after signing | [`0c8e9aca…0d8f`](https://stellar.expert/explorer/testnet/tx/0c8e9aca2047c7ad9bf5b16818706fccf16fbb49b6298a9ea6c10d7506630d8f) |
| Recipient swapped after signing | [`9aafac95…7316`](https://stellar.expert/explorer/testnet/tx/9aafac954b2999543f4a8572e25bf79add62765d76eb889c1003f1866cfb7316) |
| An old approval replayed | [`a98ad6b0…fefb`](https://stellar.expert/explorer/testnet/tx/a98ad6b01fb074f80f848fe2e93e1ec571787a80d5a168a4c12fa6f6a475fefb) |
| Signed with the wrong post-quantum key | [`7982cf7d…d4f7`](https://stellar.expert/explorer/testnet/tx/7982cf7df680da5169636f7ab5bd253650a749646c7c11c2e3d2b5c0e070d4f7) |
| Over the daily cap | [`6c625475…0121`](https://stellar.expert/explorer/testnet/tx/6c625475537da34f84853098c593a6086c059de550201702ef50e54c13f50121) |
| Forged admin | [`398f7d5e…1318`](https://stellar.expert/explorer/testnet/tx/398f7d5e180794a5b2b341ffccada4bffcb64a2ef1979915583c97a87f421318) |
| Negative amount | [`cc21f9ca…5baa`](https://stellar.expert/explorer/testnet/tx/cc21f9ca3c2a3d28939c7308e91596b51fb94276e7173b5e5807b1cc5a855baa) |

**Earlier testnet vaults.** The first row ran on the first vault; the other three ran on the second, [`CCC3FQ4S…3N6A`](https://stellar.expert/explorer/testnet/contract/CCC3FQ4SIMUAABML4NGKJ6DUSE27K7KNYF5LHVQS26BIN6WF2S7L3N6A), before the redeploy from the verified build.

| What | ID |
| --- | --- |
| A customer paying an invoice into their own W-address, from a wallet (first vault, before the post-quantum upgrade: [`CC3A36UG…WFBQ`](https://stellar.expert/explorer/testnet/contract/CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ)) | [`1fce6a92…1f72`](https://stellar.expert/explorer/testnet/tx/1fce6a927b22a9716774aeb7de8420b5a63370e4da14e7328509bcd9d5ac1f72) |
| x402: an AI agent's paid API call, settled into its API key's own W-address | [`57405842…4c06`](https://stellar.expert/explorer/testnet/tx/57405842827fbf1f5cf010358e2956ed4fc2f64aa596981f22e1f3c562284c06) |
| A 550 TUSD refund above the threshold, signed with ML-DSA-65 on the approver device (the server never held the key) | [`170f25ef…edc6`](https://stellar.expert/explorer/testnet/tx/170f25ef932586b0e9a0ca77d3aab8f323f2066967b441ab22375dac9b93edc6) |
| **Cross-chain:** 2.00 USDC burned on Base Sepolia, minted on Stellar through Circle CCTP V2 and credited to API key rk_agent's cubby (id 4), paying inv_5 in full | [`ac5b9890…9bfb`](https://stellar.expert/explorer/testnet/tx/ac5b9890aad17c4afe0d647ebdaa7a4dfd9c8e7df9bdb63fbb4a8c2451749bfb) |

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
| `packages/sdk` | `cubby-sdk` 0.3.1 (TypeScript): W-address helpers, event decoder, `Books` reconciliation engine, `Watcher` for Stellar RPC with an `attribute` hook for deposits that arrive through a forwarder |
| `apps/server` | Express server: REST API, live watcher, event stream, HMAC-signed webhooks, product page, dashboard (`/app`) and hosted checkout (`/pay/:invoice`) |
| `apps/server/public/approver.html` | The approver device: holds the ML-DSA-65 key in the browser and signs approval requests |
| `apps/server/src/x402.js` | x402 pay-per-call into W-addresses (official x402 packages + W-address extension) |
| `apps/server/src/cctp.js` | Circle CCTP V2: quotes, hook data, attestation polling, `mint_and_forward` relay and attribution |
| `apps/server/public/vendor` | Browser bundles: Stellar Wallets Kit, ML-DSA-65, the approver device, the EVM burn for CCTP |
| `scripts` | `deploy:vault`, `setup:demo`, `deploy:mainnet`, `recover:mainnet`, `pq:demo-key`, `pq:rotate`, Node only |
| `docs` | The x402 W-address write-up and the DoraHacks graphics |
| `spike` | The first end-to-end check that W-addresses work on testnet |

## What's finished, and what isn't

Finished and running:
- **Vault contract** with an on-chain approval policy, daily limit and ML-DSA-65 post-quantum approval: replay, tampered amount, wrong recipient and wrong key are all rejected, and a signature made by the TypeScript SDK verifies in the contract (18 tests). Post-quantum approval costs about 2.9 million CPU instructions per outflow, well inside a transaction's budget.
- **Payments to per-customer W-addresses**, attributed from the transfer event and reconciled against invoices: exact, partial and overpayments, with credit (24 SDK tests). Live on mainnet with real USDC, including a payment sent from a wallet's own send screen straight to a W-address ([`b751656e…545f`](https://stellar.expert/explorer/public/tx/b751656e8c45a61b0b73baaf76accdad852f9022b24b87b02729f2c410e5545f)).
- **Approver device:** the post-quantum key lives in the approver's browser (`/approver`), never on the server. Messages built in the browser match the SDK and the contract byte for byte (server tests). The key can be **locked with a passkey** (Face ID, Touch ID, Windows Hello or a security key): the seed is encrypted with AES-GCM under a key derived from the passkey's PRF output, so a copied browser profile can't approve anything.
- **AI operator (testnet and mainnet):** tell the dashboard what to do in plain words ("bill Northwind 250 TUSD for January", "who still owes me?", "sweep 600 TUSD to the treasury"). A model on Orbio's inference gateway turns it into Cubby actions; the server checks each one against the real books, and the dashboard runs them through the same endpoints as the buttons. Money leaving the vault still meets the contract's payout policy, so above the threshold the post-quantum approver has to sign on their device: the agent can't get around it. On mainnet it reads the live books and can add and bill customers, but the copy holds no vault keys, so refunds and sweeps are refused there and pointed to testnet. Needs `ORBIO_API_KEY` (and optionally `ORBIO_BASE_URL`, `ORBIO_MODEL`, default `anthropic/claude-haiku-5.5`).
- **Any Stellar wallet** at checkout and on the faucet through the Stellar Wallets Kit, with a network check before signing.
- **Issuer controls on show:** the dashboard reads each accepted asset's issuer flags from Horizon and shows whether the issuer can claw back or freeze balances. Circle's USDC: no clawback, trustlines revocable.
- **x402 pay-per-call** into each API key's own W-address, on the official x402 packages, with an AI-agent demo in the dashboard and `npm run agent` (server tests cover the W-address checks).
- **SQLite storage** (WAL, one transaction per save) for customers, invoices, activity, webhooks, API keys and x402 payments; a legacy `state.json` is imported automatically.
- **Billing (Cubby's own business model):** per-payment fees, Starter/Growth/Scale plans with enforced limits (HTTP 402), fee settlement and plan payments as on-chain sweeps to a muxed fee address, and a [pricing page](https://cubby-testnet.up.railway.app/pricing) with a cost calculator (billing tests).
- **Vault Lab** (`/lab`): eight real attacks sent to the live testnet vault, each refused inside a ledger for the expected reason, with an honest control that must pass first.
- **Docs with an AI assistant** ([/docs](https://cubby-testnet.up.railway.app/docs)): quickstart, concepts, the full REST API with live calls, webhooks, SDK and x402, plus "Ask Cubby", which answers from the docs only, with working code and links to the sections it used. It can't act on anything: hands-on requests ("bill Northwind 250 TUSD") are handed to the dashboard's operator. It works on mainnet too; a copy without a model key sends its questions to the testnet copy.
- **Floating AI operator** on the home page: suggestions answer in place and anything that acts hands off to the dashboard to finish.
- Dashboard with a live activity feed, invoices, statements, refunds, sweeps and HMAC-signed webhooks; hosted checkout with wallet and network checks; a testnet faucet.

Honest limits:
- **Billing is single-merchant and charges up front.** This deployment runs one vault, so plans and fees belong to that one merchant. Upgrading pays the first month on chain, but expiry and monthly renewal aren't enforced yet, so a plan stays on until the merchant changes it. Fees are settled when the merchant presses Settle, not on a schedule.
- **The mainnet vault is unaudited**, so its limits are deliberately small (approval above 5 USDC, at most 50 USDC out per day). Both are on-chain settings the owner can raise.
- **The "Try it" section on the product page is an in-page simulation** that explains the idea. The live behaviour is in the dashboard and on-chain.
- **On testnet, the approver key is published** (`demoApproverSeed` in `deployments/testnet.json`) so anyone can try the approver device. The mainnet approver key has never left the owner's machine.
- The `TUSD` token is a test dollar issued for the demo, not real USDC. The testnet vault also accepts Circle's testnet USDC, which is what cross-chain deposits use.
- **Cross-chain deposits are testnet-only on the hosted app.** The mainnet copy has no relayer key, so it hides the option rather than let a payer's USDC wait for someone else to relay the mint. Circle's documentation lists G, C and M addresses as forward recipients, not W, so Cubby forwards to the vault's C-address and carries the customer id in the hook payload instead of a W-address.
- Only Base (Sepolia on testnet) is wired up as a source chain; other CCTP chains need their domain and contract addresses added to `cctp.js`.

## Findings

- `@stellar/stellar-sdk` 17.5 encodes, decodes and round-trips W-addresses (`Address.muxedContract`), and exposes XDR fields as properties rather than methods.
- A token transfer to a W-address emits `[transfer, from, to(C), asset]` with data `{amount, to_muxed_id}`, so attribution needs no off-chain mapping beyond the id.
