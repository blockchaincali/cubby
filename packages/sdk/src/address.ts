import { Address, StrKey } from "@stellar/stellar-sdk";

/** Largest customer id a W-address can carry (64 bits). */
export const MAX_CUSTOMER_ID = (1n << 64n) - 1n;

/**
 * The W-address (CAP-84 muxed contract address) for one customer's cubby:
 * the vault's contract address plus the customer's 64-bit id.
 */
export function cubbyAddress(vault: string, customerId: bigint | number | string): string {
  if (!StrKey.isValidContract(vault)) throw new Error(`Not a contract address: ${vault}`);
  const id = BigInt(customerId);
  if (id < 0n || id > MAX_CUSTOMER_ID) throw new Error(`Customer id out of range: ${id}`);
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(id);
  return Address.muxedContract(Buffer.concat([StrKey.decodeContract(vault), idBytes])).toString();
}

/** Split a W-address back into its vault (C...) and customer id. */
export function parseCubbyAddress(w: string): { vault: string; customerId: bigint } {
  if (!w.startsWith("W")) throw new Error(`Not a muxed contract address: ${w}`);
  const raw = Buffer.from(StrKey.decodeMuxedContract(w));
  if (raw.length !== 40) throw new Error(`Unexpected W-address length: ${raw.length}`);
  return {
    vault: StrKey.encodeContract(raw.subarray(0, 32)),
    customerId: raw.readBigUInt64BE(32),
  };
}

/** True if `w` is a W-address that belongs to `vault`. */
export function isCubbyOf(vault: string, w: string): boolean {
  try {
    return parseCubbyAddress(w).vault === vault;
  } catch {
    return false;
  }
}
