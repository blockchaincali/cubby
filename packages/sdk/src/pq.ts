// Post-quantum approval for the Cubby vault (ML-DSA-65, FIPS 204; verified on-chain via CAP-87).
//
// Once a vault has a post-quantum approver, large outflows, policy changes and key rotations must
// carry an ML-DSA-65 signature over exactly what is being done. These helpers build the same
// message bytes the contract builds (the XDR of a tuple) and sign them.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Address, MuxedAccount, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { parseCubbyAddress } from "./address.js";

/** Domain-separation context. Must match `PQ_CONTEXT` in the vault contract. */
export const PQ_CONTEXT = new TextEncoder().encode("cubby-vault-v1");
export const PQ_PUBLIC_KEY_BYTES = 1952;
export const PQ_SIGNATURE_BYTES = 3309;

export type PqAction = "refund" | "payout" | "sweep";

export interface PqKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Derive an ML-DSA-65 keypair from a 32-byte seed (FIPS 204 KeyGen). Keep the seed secret. */
export function pqKeypair(seed: Uint8Array): PqKeypair {
  if (seed.length !== 32) throw new Error("The post-quantum seed must be 32 bytes");
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  return { publicKey, secretKey };
}

/** Sign a message the vault will check. Deterministic, so the same input gives the same signature. */
export function pqSign(message: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return ml_dsa65.sign(message, secretKey, { context: PQ_CONTEXT, extraEntropy: false });
}

export function pqVerify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  return ml_dsa65.verify(signature, message, publicKey, { context: PQ_CONTEXT });
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => new Address(a).toScVal();
const u64 = (n: bigint | number | string) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n: bigint | number | string) => nativeToScVal(BigInt(n), { type: "i128" });
const vec = (items: xdr.ScVal[]) => new Uint8Array(xdr.ScVal.scvVec(items).toXDR());

/** Split any destination into the base address and the muxed id the contract sees. */
export function splitMuxed(to: string): { address: string; id: bigint | null } {
  if (to.startsWith("W")) {
    const { vault, customerId } = parseCubbyAddress(to);
    return { address: vault, id: customerId };
  }
  if (to.startsWith("M")) {
    const m = MuxedAccount.fromAddress(to, "0");
    return { address: m.baseAccount().accountId(), id: BigInt(m.id()) };
  }
  if (StrKey.isValidEd25519PublicKey(to) || StrKey.isValidContract(to)) return { address: to, id: null };
  throw new Error(`Not a Stellar address: ${to}`);
}

/** Message for a refund, payout or sweep (customerId 0 for a sweep). */
export function outflowMessage(p: {
  vault: string; nonce: bigint | number; action: PqAction; token: string; to: string;
  amount: bigint | number | string; customerId?: bigint | number | string;
}): Uint8Array {
  const dest = splitMuxed(p.to);
  return vec([
    sym("cubby_pq"), addr(p.vault), u64(p.nonce), sym(p.action), addr(p.token),
    addr(dest.address), dest.id === null ? xdr.ScVal.scvVoid() : u64(dest.id),
    i128(p.amount), u64(p.customerId ?? 0),
  ]);
}

/** Message for `set_policy` once a post-quantum approver is registered. */
export function policyMessage(p: { vault: string; nonce: bigint | number; token: string; threshold: bigint; dailyLimit: bigint }): Uint8Array {
  return vec([sym("cubby_pq"), addr(p.vault), u64(p.nonce), sym("policy"), addr(p.token), i128(p.threshold), i128(p.dailyLimit)]);
}

/** Message for rotating to a new post-quantum key. */
export function rotateMessage(p: { vault: string; nonce: bigint | number; newPublicKey: Uint8Array }): Uint8Array {
  return vec([sym("cubby_pq"), addr(p.vault), u64(p.nonce), sym("rotate"), xdr.ScVal.scvBytes(Buffer.from(p.newPublicKey))]);
}
