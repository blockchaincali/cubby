/** Domain-separation context. Must match `PQ_CONTEXT` in the vault contract. */
export declare const PQ_CONTEXT: Uint8Array<ArrayBuffer>;
export declare const PQ_PUBLIC_KEY_BYTES = 1952;
export declare const PQ_SIGNATURE_BYTES = 3309;
export type PqAction = "refund" | "payout" | "sweep";
export interface PqKeypair {
    publicKey: Uint8Array;
    secretKey: Uint8Array;
}
/** Derive an ML-DSA-65 keypair from a 32-byte seed (FIPS 204 KeyGen). Keep the seed secret. */
export declare function pqKeypair(seed: Uint8Array): PqKeypair;
/** Sign a message the vault will check. Deterministic, so the same input gives the same signature. */
export declare function pqSign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
export declare function pqVerify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
/** Split any destination into the base address and the muxed id the contract sees. */
export declare function splitMuxed(to: string): {
    address: string;
    id: bigint | null;
};
/** Message for a refund, payout or sweep (customerId 0 for a sweep). */
export declare function outflowMessage(p: {
    vault: string;
    nonce: bigint | number;
    action: PqAction;
    token: string;
    to: string;
    amount: bigint | number | string;
    customerId?: bigint | number | string;
}): Uint8Array;
/** Message for `set_policy` once a post-quantum approver is registered. */
export declare function policyMessage(p: {
    vault: string;
    nonce: bigint | number;
    token: string;
    threshold: bigint;
    dailyLimit: bigint;
}): Uint8Array;
/** Message for rotating to a new post-quantum key. */
export declare function rotateMessage(p: {
    vault: string;
    nonce: bigint | number;
    newPublicKey: Uint8Array;
}): Uint8Array;
