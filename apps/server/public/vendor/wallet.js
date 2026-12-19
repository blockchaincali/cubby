// One wallet connection for every Cubby page, through the Stellar Wallets Kit: Varial (formerly
// Freighter), xBull, Lobstr, Albedo, Hana, Rabet, OneKey, Bitget, Klever and more.
// The person picks a wallet once; the choice is remembered for the next page.
import { StellarWalletsKit, defaultModules, Networks } from "./swk.js";

let ready = false;
let address = null;
const KEY = "cubby.wallet";

function init(networkPassphrase) {
  if (ready) return;
  let selectedWalletId;
  try { selectedWalletId = localStorage.getItem(KEY) || undefined; } catch {}
  StellarWalletsKit.init({
    modules: defaultModules(),
    network: networkPassphrase === Networks.PUBLIC ? Networks.PUBLIC : Networks.TESTNET,
    selectedWalletId,
    authModal: { showInstallLabel: true, hideUnsupportedWallets: false },
  });
  ready = true;
}

/** Ask the person to pick a wallet (or reuse the one they picked) and return its address. */
export async function connect(networkPassphrase, { fresh = false } = {}) {
  init(networkPassphrase);
  if (address && !fresh) return address;
  let r;
  try {
    r = await StellarWalletsKit.authModal();
  } catch (e) {
    const m = String(e?.message || e || "");
    if (/closed|cancel|reject|denied/i.test(m)) throw Object.assign(new Error("No wallet picked. Press the button again to choose one."), { cancelled: true });
    throw new Error(m || "Couldn't connect to that wallet.");
  }
  address = r.address;
  try { localStorage.setItem(KEY, StellarWalletsKit.selectedModule?.productId || ""); } catch {}
  return address;
}

/** The wallet's own name, for messages ("Varial", "xBull"…). */
export const walletName = () => StellarWalletsKit.selectedModule?.productName || "your wallet";

/** Catch the most common mistake before anything is signed: the wallet is on the other network. */
export async function checkNetwork(networkPassphrase, wantLabel) {
  const n = await StellarWalletsKit.getNetwork().catch(() => null);
  if (n?.networkPassphrase && n.networkPassphrase !== networkPassphrase) {
    throw new Error(`${walletName()} is set to ${n.network || "another network"}. Switch it to ${wantLabel} in the wallet's settings, then try again.`);
  }
}

export async function sign(xdr, networkPassphrase) {
  try {
    const s = await StellarWalletsKit.signTransaction(xdr, { networkPassphrase, address });
    return s.signedTxXdr;
  } catch (e) {
    const m = String(e?.message || e || "");
    throw new Error(/reject|denied|cancel|declin/i.test(m) ? "You declined in the wallet. Nothing was sent." : m || "The wallet couldn't sign.");
  }
}

export const currentAddress = () => address;
