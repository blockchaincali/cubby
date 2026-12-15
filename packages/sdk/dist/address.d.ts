/** Largest customer id a W-address can carry (64 bits). */
export declare const MAX_CUSTOMER_ID: bigint;
/**
 * The W-address (CAP-84 muxed contract address) for one customer's cubby:
 * the vault's contract address plus the customer's 64-bit id.
 */
export declare function cubbyAddress(vault: string, customerId: bigint | number | string): string;
/** Split a W-address back into its vault (C...) and customer id. */
export declare function parseCubbyAddress(w: string): {
    vault: string;
    customerId: bigint;
};
/** True if `w` is a W-address that belongs to `vault`. */
export declare function isCubbyOf(vault: string, w: string): boolean;
