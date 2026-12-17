#![no_std]
//! Cubby vault: one contract that holds stablecoins for many customers.
//!
//! Money comes in with no contract call at all. A payer sends a token (USDC, EURC, ...) to the
//! customer's W-address, which is this contract's address plus the customer's 64-bit id
//! (CAP-84, Protocol 30). The token's `transfer` event carries the id as `to_muxed_id`, so every
//! deposit is attributable from chain data alone.
//!
//! Money goes out only through this contract: refunds and payouts tagged with a customer id, and
//! sweeps to treasury. Every outflow is limited by a per-token policy (an approval threshold and a
//! rolling daily limit) and emits an event, so each customer's books can be rebuilt from events.
//! Outflows may themselves go to muxed addresses (M... or W...), for example an exchange deposit.
//!
//! Post-quantum approval (CAP-87, Protocol 30): the business can register an ML-DSA-65 public key.
//! From then on every outflow above the threshold, every policy change and every key rotation must
//! carry an ML-DSA-65 signature over exactly what is being done, checked on-chain. Classical
//! (Ed25519) keys alone can then move at most the threshold per outflow and the daily limit per
//! day, even if those keys were forged.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, symbol_short, token,
    xdr::ToXdr, Address, Bytes, BytesN, Env, MuxedAddress, Symbol,
};

/// ML-DSA-65 sizes (FIPS 204, security category 3).
pub const PQ_KEY_LEN: u32 = 1952;
pub const PQ_SIG_LEN: u32 = 3309;
/// Domain separation context passed to ML-DSA. Signers must use the same bytes.
pub const PQ_CONTEXT: &[u8] = b"cubby-vault-v1";
pub type PqKey = BytesN<1952>;
pub type PqSig = BytesN<3309>;

const DAY_SECONDS: u64 = 86_400;
const TTL_THRESHOLD: u32 = 17_280; // ~1 day of ledgers
const TTL_EXTEND_TO: u32 = 518_400; // ~30 days of ledgers

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    OverDailyLimit = 2,
    InvalidPolicy = 3,
    /// A post-quantum approver is registered and this action needs its signature.
    PqSignatureRequired = 4,
}

/// Outflow rules for one token, in that token's smallest units.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Outflows above this amount also need the approver's signature.
    pub approval_threshold: i128,
    /// Total outflows allowed per UTC day.
    pub daily_limit: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Approver,
    Policy(Address),
    Spent(Address),
    PqKey,
    PqNonce,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct DaySpend {
    day: u64,
    spent: i128,
}

/// A customer was refunded (money returned to the payer).
#[contractevent]
pub struct Refund {
    #[topic]
    pub customer_id: u64,
    #[topic]
    pub token: Address,
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
}

/// A customer withdrew their balance to an address they chose.
#[contractevent]
pub struct Payout {
    #[topic]
    pub customer_id: u64,
    #[topic]
    pub token: Address,
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
}

/// The business moved funds to its treasury.
#[contractevent]
pub struct Sweep {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
}

#[contractevent]
pub struct PolicySet {
    #[topic]
    pub token: Address,
    pub approval_threshold: i128,
    pub daily_limit: i128,
}

/// A post-quantum signature authorised an action. `nonce` is the value it consumed.
#[contractevent]
pub struct PqApproved {
    #[topic]
    pub action: Symbol,
    pub nonce: u64,
}

/// The post-quantum approver key was registered or rotated.
#[contractevent]
pub struct PqApproverSet {
    pub key_hash: BytesN<32>,
}

#[contract]
pub struct CubbyVault;

#[contractimpl]
impl CubbyVault {
    /// `admin` runs day-to-day outflows. `approver` co-signs large outflows and policy changes.
    /// Either may be a classic account or a smart account (C...).
    pub fn __constructor(env: Env, admin: Address, approver: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Approver, &approver);
    }

    /// Set the outflow policy for a token. Needs both admin and approver, plus the post-quantum
    /// approver's signature once one is registered.
    pub fn set_policy(env: Env, token: Address, approval_threshold: i128, daily_limit: i128, pq_sig: Option<PqSig>) {
        Self::admin(env.clone()).require_auth();
        Self::approver(env.clone()).require_auth();
        if approval_threshold < 0 || daily_limit <= 0 || approval_threshold > daily_limit {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        if Self::pq_approver(env.clone()).is_some() {
            let action = symbol_short!("policy");
            let nonce = Self::pq_nonce(env.clone());
            let msg = (symbol_short!("cubby_pq"), env.current_contract_address(), nonce, action.clone(), token.clone(), approval_threshold, daily_limit).to_xdr(&env);
            Self::pq_check(&env, action, msg, pq_sig);
        }
        let policy = Policy { approval_threshold, daily_limit };
        let key = DataKey::Policy(token.clone());
        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump(&env);
        PolicySet { token, approval_threshold, daily_limit }.publish(&env);
    }

    /// Register or rotate the post-quantum (ML-DSA-65) approver. Needs admin and approver; a
    /// rotation also needs a signature from the current post-quantum key.
    pub fn set_pq_approver(env: Env, public_key: PqKey, pq_sig: Option<PqSig>) {
        Self::admin(env.clone()).require_auth();
        Self::approver(env.clone()).require_auth();
        if Self::pq_approver(env.clone()).is_some() {
            let action = symbol_short!("rotate");
            let nonce = Self::pq_nonce(env.clone());
            let msg = (symbol_short!("cubby_pq"), env.current_contract_address(), nonce, action.clone(), public_key.clone()).to_xdr(&env);
            Self::pq_check(&env, action, msg, pq_sig);
        }
        env.storage().instance().set(&DataKey::PqKey, &public_key);
        bump(&env);
        let key_hash: BytesN<32> = env.crypto().sha256(&Bytes::from(public_key)).into();
        PqApproverSet { key_hash }.publish(&env);
    }

    /// Return money from a customer's cubby to the payer.
    pub fn refund(env: Env, token: Address, customer_id: u64, to: MuxedAddress, amount: i128, pq_sig: Option<PqSig>) {
        let (to_addr, to_id) = Self::outflow(&env, symbol_short!("refund"), customer_id, &token, &to, amount, pq_sig);
        Refund { customer_id, token, to: to_addr, to_muxed_id: to_id, amount }.publish(&env);
    }

    /// Pay a customer's balance out to an address they chose.
    pub fn payout(env: Env, token: Address, customer_id: u64, to: MuxedAddress, amount: i128, pq_sig: Option<PqSig>) {
        let (to_addr, to_id) = Self::outflow(&env, symbol_short!("payout"), customer_id, &token, &to, amount, pq_sig);
        Payout { customer_id, token, to: to_addr, to_muxed_id: to_id, amount }.publish(&env);
    }

    /// Move funds to the business treasury.
    pub fn sweep(env: Env, token: Address, to: MuxedAddress, amount: i128, pq_sig: Option<PqSig>) {
        let (to_addr, to_id) = Self::outflow(&env, symbol_short!("sweep"), 0, &token, &to, amount, pq_sig);
        Sweep { token, to: to_addr, to_muxed_id: to_id, amount }.publish(&env);
    }

    /// The registered post-quantum approver key, if any.
    pub fn pq_approver(env: Env) -> Option<PqKey> {
        env.storage().instance().get(&DataKey::PqKey)
    }

    /// The nonce the next post-quantum signature must cover. Each use consumes it.
    pub fn pq_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    pub fn approver(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Approver).unwrap()
    }

    /// The token's policy, if one is set. Without a policy every outflow needs the approver.
    pub fn policy(env: Env, token: Address) -> Option<Policy> {
        env.storage().persistent().get(&DataKey::Policy(token))
    }

    /// Outflows of this token so far today (UTC).
    pub fn spent_today(env: Env, token: Address) -> i128 {
        let today = env.ledger().timestamp() / DAY_SECONDS;
        match env.storage().persistent().get::<_, DaySpend>(&DataKey::Spent(token)) {
            Some(s) if s.day == today => s.spent,
            _ => 0,
        }
    }

    /// The vault's balance of a token across all cubbies.
    pub fn balance(env: Env, token: Address) -> i128 {
        token::TokenClient::new(&env, &token).balance(&env.current_contract_address())
    }
}

impl CubbyVault {
    /// Verify a post-quantum signature over `msg` and consume the nonce.
    fn pq_check(env: &Env, action: Symbol, msg: Bytes, pq_sig: Option<PqSig>) {
        let key = Self::pq_approver(env.clone()).unwrap();
        let sig = pq_sig.unwrap_or_else(|| panic_with_error!(env, Error::PqSignatureRequired));
        // Panics (and so rejects the transaction) if the signature doesn't match.
        env.crypto().ml_dsa_65_verify(&key, &msg, &sig, &Bytes::from_slice(env, PQ_CONTEXT));
        let nonce = Self::pq_nonce(env.clone());
        env.storage().instance().set(&DataKey::PqNonce, &(nonce + 1));
        PqApproved { action, nonce }.publish(env);
    }

    #[allow(clippy::too_many_arguments)]
    fn outflow(env: &Env, action: Symbol, customer_id: u64, token: &Address, to: &MuxedAddress, amount: i128, pq_sig: Option<PqSig>) -> (Address, Option<u64>) {
        if amount <= 0 {
            panic_with_error!(env, Error::InvalidAmount);
        }
        Self::admin(env.clone()).require_auth();

        let policy = Self::policy(env.clone(), token.clone());
        let needs_approver = match &policy {
            Some(p) => amount > p.approval_threshold,
            None => true,
        };
        if needs_approver {
            if Self::pq_approver(env.clone()).is_some() {
                // Post-quantum mode: the ML-DSA signature replaces the classical approver.
                let nonce = Self::pq_nonce(env.clone());
                let msg = (
                    symbol_short!("cubby_pq"), env.current_contract_address(), nonce, action.clone(),
                    token.clone(), to.address(), to.id(), amount, customer_id,
                ).to_xdr(env);
                Self::pq_check(env, action, msg, pq_sig);
            } else {
                Self::approver(env.clone()).require_auth();
            }
        }

        // Rolling daily limit, only when a policy exists (no policy = approver signs everything).
        if let Some(p) = &policy {
            let key = DataKey::Spent(token.clone());
            let today = env.ledger().timestamp() / DAY_SECONDS;
            let spent = Self::spent_today(env.clone(), token.clone());
            let new_spent = spent.checked_add(amount).unwrap_or_else(|| panic_with_error!(env, Error::InvalidAmount));
            if new_spent > p.daily_limit {
                panic_with_error!(env, Error::OverDailyLimit);
            }
            env.storage().persistent().set(&key, &DaySpend { day: today, spent: new_spent });
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        bump(env);

        token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
        (to.address(), to.id())
    }
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
