#![cfg(test)]
extern crate std;
use std::string::ToString;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Event, MuxedAddress,
};

struct Setup {
    env: Env,
    vault: Address,
    client: CubbyVaultClient<'static>,
    token: Address,
    admin: Address,
    approver: Address,
    payer: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let approver = Address::generate(&env);
    let payer = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();
    StellarAssetClient::new(&env, &token).mint(&payer, &10_000);
    let vault = env.register(CubbyVault, (admin.clone(), approver.clone()));
    let client = CubbyVaultClient::new(&env, &vault);
    Setup { env, vault, client, token, admin, approver, payer }
}

/// Pay a customer's cubby the way a wallet would: a plain token transfer to the W-address.
fn deposit(s: &Setup, customer_id: u64, amount: i128) {
    let w = MuxedAddress::new(&s.vault, customer_id);
    assert!(w.to_strkey().to_string().starts_with('W'));
    TokenClient::new(&s.env, &s.token).transfer(&s.payer, &w, &amount);
}

fn err(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

fn signers(env: &Env) -> std::vec::Vec<Address> {
    env.auths().into_iter().map(|(a, _)| a).collect()
}

#[test]
fn deposits_to_different_cubbies_land_in_one_vault() {
    let s = setup();
    deposit(&s, 42, 300);
    deposit(&s, 7, 200);
    assert_eq!(s.client.balance(&s.token), 500);
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.payer), 9_500);
}

#[test]
fn small_refund_needs_only_admin() {
    let s = setup();
    deposit(&s, 42, 300);
    s.client.set_policy(&s.token, &100, &1_000, &None);

    let to = MuxedAddress::from(&s.payer);
    s.client.refund(&s.token, &42, &to, &50, &None);

    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault),
        [Refund { customer_id: 42, token: s.token.clone(), to: s.payer.clone(), to_muxed_id: None, amount: 50 }
            .to_xdr(&s.env, &s.vault)]
    );
    let who = signers(&s.env);
    assert!(who.contains(&s.admin));
    assert!(!who.contains(&s.approver));
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.payer), 9_750);
}

#[test]
fn large_refund_needs_approver_too() {
    let s = setup();
    deposit(&s, 42, 300);
    s.client.set_policy(&s.token, &100, &1_000, &None);
    s.client.refund(&s.token, &42, &MuxedAddress::from(&s.payer), &150, &None);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
}

#[test]
fn without_a_policy_every_outflow_needs_approver() {
    let s = setup();
    deposit(&s, 1, 100);
    s.client.sweep(&s.token, &MuxedAddress::from(&s.admin), &1, &None);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
}

#[test]
fn payout_can_go_to_a_muxed_address_and_records_its_id() {
    let s = setup();
    deposit(&s, 42, 300);
    s.client.set_policy(&s.token, &500, &1_000, &None);
    // e.g. the customer's own deposit address at an exchange: a contract plus their id there
    let exchange = Address::generate(&s.env);
    let exchange_deposit = MuxedAddress::new(&exchange, 9_001);
    s.client.payout(&s.token, &42, &exchange_deposit, &120, &None);

    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault),
        [Payout { customer_id: 42, token: s.token.clone(), to: exchange.clone(), to_muxed_id: Some(9_001), amount: 120 }
            .to_xdr(&s.env, &s.vault)]
    );
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&exchange), 120);
}

#[test]
fn daily_limit_blocks_then_resets_next_day() {
    let s = setup();
    deposit(&s, 42, 1_000);
    s.client.set_policy(&s.token, &200, &200, &None);
    let to = MuxedAddress::from(&s.payer);

    s.client.payout(&s.token, &42, &to, &150, &None);
    assert_eq!(s.client.spent_today(&s.token), 150);
    assert_eq!(s.client.try_payout(&s.token, &42, &to, &100, &None), Err(Ok(err(Error::OverDailyLimit))));

    s.env.ledger().with_mut(|l| l.timestamp += DAY_SECONDS);
    assert_eq!(s.client.spent_today(&s.token), 0);
    s.client.payout(&s.token, &42, &to, &100, &None);
    assert_eq!(s.client.spent_today(&s.token), 100);
}

#[test]
fn rejects_zero_and_negative_amounts() {
    let s = setup();
    deposit(&s, 42, 100);
    let to = MuxedAddress::from(&s.payer);
    assert_eq!(s.client.try_refund(&s.token, &42, &to, &0, &None), Err(Ok(err(Error::InvalidAmount))));
    assert_eq!(s.client.try_refund(&s.token, &42, &to, &-5, &None), Err(Ok(err(Error::InvalidAmount))));
}

#[test]
fn policy_needs_both_signers_and_sane_values() {
    let s = setup();
    s.client.set_policy(&s.token, &100, &1_000, &None);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
    assert_eq!(s.client.policy(&s.token), Some(Policy { approval_threshold: 100, daily_limit: 1_000 }));
    assert_eq!(s.client.try_set_policy(&s.token, &2_000, &1_000, &None), Err(Ok(err(Error::InvalidPolicy))));
    assert_eq!(s.client.try_set_policy(&s.token, &10, &0, &None), Err(Ok(err(Error::InvalidPolicy))));
}

#[test]
#[should_panic]
fn outflow_without_admin_signature_fails() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let approver = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();
    let vault = env.register(CubbyVault, (admin, approver));
    let client = CubbyVaultClient::new(&env, &vault);
    // no auths mocked: nobody signed
    client.sweep(&token, &MuxedAddress::from(&Address::generate(&env)), &1, &None);
}

// ---------- post-quantum approver (ML-DSA-65, CAP-87) ----------

mod pq {
    use super::*;
    use ml_dsa::{Keypair, MlDsa65, SigningKey};
    use soroban_sdk::{symbol_short, xdr::ToXdr, Bytes, BytesN, Symbol};

    pub struct Pq(pub ml_dsa::ExpandedSigningKey<MlDsa65>, pub BytesN<1952>);

    pub fn keypair(env: &Env, seed: u8) -> Pq {
        let ssk = SigningKey::<MlDsa65>::from_seed(&[seed; 32].into());
        let vk = ssk.verifying_key().encode();
        Pq(ssk.expanded_key().clone(), BytesN::from_array(env, &vk.as_slice().try_into().unwrap()))
    }

    fn sign(env: &Env, k: &Pq, msg: &Bytes) -> BytesN<3309> {
        let mut buf = std::vec![0u8; msg.len() as usize];
        msg.copy_into_slice(&mut buf);
        let sig = k.0.sign_deterministic(&buf, PQ_CONTEXT).unwrap().encode();
        BytesN::from_array(env, &sig.as_slice().try_into().unwrap())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn sign_outflow(env: &Env, k: &Pq, vault: &Address, nonce: u64, action: Symbol, token: &Address, to: &MuxedAddress, amount: i128, customer: u64) -> BytesN<3309> {
        let msg = (symbol_short!("cubby_pq"), vault.clone(), nonce, action, token.clone(), to.address(), to.id(), amount, customer).to_xdr(env);
        sign(env, k, &msg)
    }

    pub fn sign_policy(env: &Env, k: &Pq, vault: &Address, nonce: u64, token: &Address, threshold: i128, limit: i128) -> BytesN<3309> {
        let msg = (symbol_short!("cubby_pq"), vault.clone(), nonce, symbol_short!("policy"), token.clone(), threshold, limit).to_xdr(env);
        sign(env, k, &msg)
    }

    pub fn sign_rotate(env: &Env, k: &Pq, vault: &Address, nonce: u64, new_key: &BytesN<1952>) -> BytesN<3309> {
        let msg = (symbol_short!("cubby_pq"), vault.clone(), nonce, symbol_short!("rotate"), new_key.clone()).to_xdr(env);
        sign(env, k, &msg)
    }
}

fn pq_setup() -> (Setup, pq::Pq) {
    let s = setup();
    s.env.cost_estimate().budget().reset_unlimited();
    deposit(&s, 42, 1_000);
    s.client.set_policy(&s.token, &100, &5_000, &None);
    let k = pq::keypair(&s.env, 7);
    s.client.set_pq_approver(&k.1, &None);
    (s, k)
}

#[test]
fn pq_signature_approves_a_large_refund_without_the_classical_approver() {
    let (s, k) = pq_setup();
    let to = MuxedAddress::from(&s.payer);
    let sig = pq::sign_outflow(&s.env, &k, &s.vault, 0, symbol_short!("refund"), &s.token, &to, 600, 42);
    s.client.refund(&s.token, &42, &to, &600, &Some(sig));
    assert!(!signers(&s.env).contains(&s.approver));
    assert_eq!(s.client.pq_nonce(), 1);
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.payer), 9_600);
}

#[test]
fn pq_mode_rejects_a_large_outflow_with_no_signature() {
    let (s, _k) = pq_setup();
    let to = MuxedAddress::from(&s.payer);
    assert_eq!(s.client.try_refund(&s.token, &42, &to, &600, &None), Err(Ok(err(Error::PqSignatureRequired))));
}

#[test]
fn pq_signature_for_a_different_amount_or_recipient_is_rejected() {
    let (s, k) = pq_setup();
    let to = MuxedAddress::from(&s.payer);
    let sig = pq::sign_outflow(&s.env, &k, &s.vault, 0, symbol_short!("refund"), &s.token, &to, 600, 42);
    assert!(s.client.try_refund(&s.token, &42, &to, &900, &Some(sig.clone())).is_err());
    let thief = MuxedAddress::from(&Address::generate(&s.env));
    assert!(s.client.try_refund(&s.token, &42, &thief, &600, &Some(sig)).is_err());
    assert_eq!(s.client.pq_nonce(), 0);
}

#[test]
fn pq_signature_cannot_be_replayed() {
    let (s, k) = pq_setup();
    let to = MuxedAddress::from(&s.payer);
    let sig = pq::sign_outflow(&s.env, &k, &s.vault, 0, symbol_short!("refund"), &s.token, &to, 300, 42);
    s.client.refund(&s.token, &42, &to, &300, &Some(sig.clone()));
    assert!(s.client.try_refund(&s.token, &42, &to, &300, &Some(sig)).is_err());
}

#[test]
fn pq_signature_from_another_key_is_rejected() {
    let (s, _k) = pq_setup();
    let other = pq::keypair(&s.env, 9);
    let to = MuxedAddress::from(&s.payer);
    let sig = pq::sign_outflow(&s.env, &other, &s.vault, 0, symbol_short!("refund"), &s.token, &to, 600, 42);
    assert!(s.client.try_refund(&s.token, &42, &to, &600, &Some(sig)).is_err());
}

#[test]
fn small_outflows_still_need_only_the_admin_in_pq_mode() {
    let (s, _k) = pq_setup();
    s.client.refund(&s.token, &42, &MuxedAddress::from(&s.payer), &50, &None);
    assert_eq!(s.client.pq_nonce(), 0);
}

#[test]
fn pq_mode_guards_policy_changes_and_key_rotation() {
    let (s, k) = pq_setup();
    // Raising the threshold without the PQ key would let classical keys move more: refused.
    assert_eq!(s.client.try_set_policy(&s.token, &5_000, &5_000, &None), Err(Ok(err(Error::PqSignatureRequired))));
    let sig = pq::sign_policy(&s.env, &k, &s.vault, 0, &s.token, 200, 5_000);
    s.client.set_policy(&s.token, &200, &5_000, &Some(sig));

    let next = pq::keypair(&s.env, 11);
    assert_eq!(s.client.try_set_pq_approver(&next.1, &None), Err(Ok(err(Error::PqSignatureRequired))));
    let sig = pq::sign_rotate(&s.env, &k, &s.vault, 1, &next.1);
    s.client.set_pq_approver(&next.1, &Some(sig));
    assert_eq!(s.client.pq_approver(), Some(next.1.clone()));
}

#[test]
fn pq_verification_fits_in_a_transaction_budget() {
    let s = setup();
    deposit(&s, 42, 1_000);
    s.client.set_policy(&s.token, &100, &5_000, &None);
    let k = pq::keypair(&s.env, 7);
    s.client.set_pq_approver(&k.1, &None);
    let to = MuxedAddress::from(&s.payer);
    let sig = pq::sign_outflow(&s.env, &k, &s.vault, 0, symbol_short!("refund"), &s.token, &to, 600, 42);
    s.env.cost_estimate().budget().reset_default();
    s.client.refund(&s.token, &42, &to, &600, &Some(sig));
    let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("PQ-approved refund used {cpu} CPU instructions");
    assert!(cpu < 100_000_000);
}

/// The TypeScript SDK (cubby-sdk `outflowMessage` + `pqSign`) produced these bytes. The contract
/// must build the identical message and accept the signature, and the key must match what Rust
/// derives from the same seed. This pins the two implementations together.
#[test]
fn signature_made_by_the_typescript_sdk_verifies_on_chain() {
    use soroban_sdk::{symbol_short, xdr::ToXdr, Bytes, BytesN, String as SString};
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let s = |x: &str| Address::from_string(&SString::from_str(&env, x));
    let vault = s("CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ");
    let token = s("CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK");
    let to = MuxedAddress::from(s("GBSLSAGFHHY6GMFZA6MXVGTGL7YAZB4WPF5ELNOFBQUIZV5NENLIP7DG"));

    let msg = (symbol_short!("cubby_pq"), vault, 3u64, symbol_short!("refund"), token, to.address(), to.id(), 600i128, 42u64).to_xdr(&env);
    assert_eq!(msg, Bytes::from_slice(&env, include_bytes!("fixtures/pq_msg.bin")));

    let pk: BytesN<1952> = BytesN::from_array(&env, include_bytes!("fixtures/pq_pk.bin"));
    assert_eq!(pk, pq::keypair(&env, 7).1);
    let sig: BytesN<3309> = BytesN::from_array(&env, include_bytes!("fixtures/pq_sig.bin"));
    env.crypto().ml_dsa_65_verify(&pk, &msg, &sig, &Bytes::from_slice(&env, PQ_CONTEXT));
}
