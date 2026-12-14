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
    s.client.set_policy(&s.token, &100, &1_000);

    let to = MuxedAddress::from(&s.payer);
    s.client.refund(&s.token, &42, &to, &50);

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
    s.client.set_policy(&s.token, &100, &1_000);
    s.client.refund(&s.token, &42, &MuxedAddress::from(&s.payer), &150);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
}

#[test]
fn without_a_policy_every_outflow_needs_approver() {
    let s = setup();
    deposit(&s, 1, 100);
    s.client.sweep(&s.token, &MuxedAddress::from(&s.admin), &1);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
}

#[test]
fn payout_can_go_to_a_muxed_address_and_records_its_id() {
    let s = setup();
    deposit(&s, 42, 300);
    s.client.set_policy(&s.token, &500, &1_000);
    // e.g. the customer's own deposit address at an exchange: a contract plus their id there
    let exchange = Address::generate(&s.env);
    let exchange_deposit = MuxedAddress::new(&exchange, 9_001);
    s.client.payout(&s.token, &42, &exchange_deposit, &120);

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
    s.client.set_policy(&s.token, &200, &200);
    let to = MuxedAddress::from(&s.payer);

    s.client.payout(&s.token, &42, &to, &150);
    assert_eq!(s.client.spent_today(&s.token), 150);
    assert_eq!(s.client.try_payout(&s.token, &42, &to, &100), Err(Ok(err(Error::OverDailyLimit))));

    s.env.ledger().with_mut(|l| l.timestamp += DAY_SECONDS);
    assert_eq!(s.client.spent_today(&s.token), 0);
    s.client.payout(&s.token, &42, &to, &100);
    assert_eq!(s.client.spent_today(&s.token), 100);
}

#[test]
fn rejects_zero_and_negative_amounts() {
    let s = setup();
    deposit(&s, 42, 100);
    let to = MuxedAddress::from(&s.payer);
    assert_eq!(s.client.try_refund(&s.token, &42, &to, &0), Err(Ok(err(Error::InvalidAmount))));
    assert_eq!(s.client.try_refund(&s.token, &42, &to, &-5), Err(Ok(err(Error::InvalidAmount))));
}

#[test]
fn policy_needs_both_signers_and_sane_values() {
    let s = setup();
    s.client.set_policy(&s.token, &100, &1_000);
    let who = signers(&s.env);
    assert!(who.contains(&s.admin) && who.contains(&s.approver));
    assert_eq!(s.client.policy(&s.token), Some(Policy { approval_threshold: 100, daily_limit: 1_000 }));
    assert_eq!(s.client.try_set_policy(&s.token, &2_000, &1_000), Err(Ok(err(Error::InvalidPolicy))));
    assert_eq!(s.client.try_set_policy(&s.token, &10, &0), Err(Ok(err(Error::InvalidPolicy))));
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
    client.sweep(&token, &MuxedAddress::from(&Address::generate(&env)), &1);
}
