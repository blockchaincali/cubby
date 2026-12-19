// Minimal EVM side of a CCTP deposit, through any injected wallet (MetaMask, Coinbase Wallet,
// Rabby…). No libraries: the three calls we make are ABI-encoded by hand.
const SEL = { approve: "095ea7b3", allowance: "dd62ed3e", balanceOf: "70a08231", depositForBurnWithHook: "779b432d" };
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const addr = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const b32 = (h) => h.replace(/^0x/, "").padStart(64, "0");

// EIP-6963: every installed wallet announces itself, so we can talk to the one the payer picks instead
// of whichever extension grabbed window.ethereum (with several wallets installed, that one may never
// have been authorised for this site, and it refuses with "not authorized").
const announced = new Map();
if (typeof window !== "undefined") {
  window.addEventListener("eip6963:announceProvider", (e) => { const d = e.detail; if (d?.info?.uuid) announced.set(d.info.uuid, d); });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}
export function wallets() {
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  const list = [...announced.values()].map((d) => ({ id: d.info.uuid, name: d.info.name, icon: d.info.icon, rdns: d.info.rdns, provider: d.provider }));
  if (!list.length && window.ethereum) list.push({ id: "injected", name: window.ethereum.isMetaMask ? "MetaMask" : "Browser wallet", provider: window.ethereum });
  return list;
}
let provider = null;
export const use = (w) => { provider = w.provider; try { localStorage.setItem("cubby.evmWallet", w.rdns || w.name); } catch {} };
export const remembered = () => { try { return localStorage.getItem("cubby.evmWallet"); } catch { return null; } };

function eth() {
  const p = provider || window.ethereum;
  if (!p) throw Object.assign(new Error("No EVM wallet found. Install MetaMask, Rabby or Coinbase Wallet to pay from another chain."), { noWallet: true });
  return p;
}
const req = (method, params = []) => eth().request({ method, params });
let account = null;

export async function connect(src) {
  [account] = await req("eth_requestAccounts");
  if (!account) throw new Error("The wallet didn't share an account.");
  const want = `0x${src.chainId.toString(16)}`;
  if ((await req("eth_chainId")) !== want) {
    try { await req("wallet_switchEthereumChain", [{ chainId: want }]); }
    catch (e) {
      if (e.code !== 4902) throw new Error(`Switch your wallet to ${src.name} and try again.`);
      await req("wallet_addEthereumChain", [{ chainId: want, chainName: src.name, rpcUrls: [src.rpcUrl], blockExplorerUrls: [src.explorer], nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }]);
    }
  }
  return account;
}

const call = async (to, data) => BigInt(await req("eth_call", [{ to, data: `0x${data}` }, "latest"]));
export const usdcBalance = (src, owner) => call(src.usdc, SEL.balanceOf + addr(owner));
export const allowance = (src, owner) => call(src.usdc, SEL.allowance + addr(owner) + addr(src.tokenMessenger));

async function send(from, to, data) {
  const tx = () => req("eth_sendTransaction", [{ from: account || from, to, data: `0x${data}` }]);
  try { return await tx(); }
  catch (e) {
    if (e?.code !== 4100) throw e;
    // The wallet hasn't authorised this account for this site yet: ask again, then retry once.
    await req("wallet_requestPermissions", [{ eth_accounts: {} }]).catch(() => {});
    [account] = await req("eth_requestAccounts");
    return tx();
  }
}
export async function waitFor(hash, onTick) {
  for (let i = 0; i < 180; i++) {
    const r = await req("eth_getTransactionReceipt", [hash]).catch(() => null);
    if (r) { if (r.status !== "0x1") throw new Error("The transaction failed on-chain."); return r; }
    onTick?.(i);
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error("Still waiting for the transaction. Check your wallet's activity.");
}
export const approve = (src, from, amount) => send(from, src.usdc, SEL.approve + addr(src.tokenMessenger) + word(amount));

/** depositForBurnWithHook(amount, destinationDomain, mintRecipient, burnToken, destinationCaller, maxFee, minFinalityThreshold, hookData) */
export function depositForBurnWithHook(src, from, q) {
  const hook = q.hookData.replace(/^0x/, "");
  const padded = hook.padEnd(Math.ceil(hook.length / 64) * 64, "0");
  const data = SEL.depositForBurnWithHook
    + word(q.amount) + word(q.stellarDomain) + b32(q.mintRecipient) + addr(src.usdc) + b32(q.destinationCaller)
    + word(q.maxFee) + word(q.minFinalityThreshold) + word(8 * 32) // offset of the bytes argument
    + word(hook.length / 2) + padded;
  return send(from, src.tokenMessenger, data);
}
