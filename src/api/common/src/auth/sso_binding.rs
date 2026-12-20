// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Which upstream account each SSO email signed in with, and what a sign-in or request may do
//! with that record.

use common::{meta::organization::SsoDomainConnector, utils::jwt::DexSubject};
use config::meta::sso::{ConnectorPolicies, ConnectorPolicy, LinkMode, effective_link};
use db::{
    sso_binding::{BindMethod, Binding, BindingState, CachedBindings, Identity, SubjectKind},
    sso_link::LinkRequest,
    sso_refused::RefusedReason,
};
use serde::Deserialize;

use super::sso_identity::SsoRefusal;

/// Wrong codes one emailed code takes; a new code gets its own.
pub const CODE_TRIES: u32 = 5;

/// A sign-in that may go on only after the emailed code for `identity` is typed.
#[derive(Clone, Debug)]
pub struct LinkRequired {
    pub email: String,
    pub identity: Identity,
    pub subject_kind: SubjectKind,
    /// The `users.id` the decision was made for; the link binds only while the row keeps it.
    pub account_id: String,
    /// A first sign-up: no row holds the email yet, and `account_id` is the id it will get.
    pub sign_up: bool,
}

impl std::fmt::Display for LinkRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&SsoRefusal::LinkPending.to_string())
    }
}

impl std::error::Error for LinkRequired {}

/// A sign-in refused because its email is bound to another identity; the audit records both
/// sides, never a token.
#[derive(Clone, Debug, PartialEq)]
pub struct BindingConflict {
    pub email: String,
    pub refusal: SsoRefusal,
    pub connector_id: String,
    pub issuer: String,
    pub bound_connectors: Vec<String>,
}

impl BindingConflict {
    pub fn audit_detail(&self) -> String {
        format!(
            "{} signed in through connector {} ({}); bound connectors: {}",
            self.email,
            self.connector_id,
            self.issuer,
            self.bound_connectors.join(", ")
        )
    }
}

impl std::fmt::Display for BindingConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.refusal.to_string())
    }
}

/// What a sign-in does with its binding.
#[derive(Clone, Debug, PartialEq)]
pub enum LoginAction {
    Accept,
    /// Write `binding` while its pair key still holds `revision`.
    Write {
        binding: Box<Binding>,
        revision: Option<u64>,
        confirms_remap: bool,
    },
    Link,
    /// A first sign-up that goes on only after the emailed code; nothing is written.
    ConfirmSignUp,
    Refuse(SsoRefusal),
    /// Move `old` to `binding`: the same row and connector under the subject form the policy names.
    Rewrite {
        old: Box<Binding>,
        binding: Box<Binding>,
    },
    /// The domain's bound connector won a first-sighting conflict: retire the other identities.
    Settle {
        retire: Vec<Identity>,
    },
}

/// Everything a sign-in's binding decision reads, already fetched.
pub struct LoginFacts<'a> {
    pub email: &'a str,
    pub identity: &'a Identity,
    pub subject_kind: SubjectKind,
    pub entry: Option<&'a ConnectorPolicy>,
    pub current: &'a CachedBindings,
    pub pair: Option<(&'a Binding, u64)>,
    /// The user row's id, `None` when there is no row.
    pub account_id: Option<&'a str>,
    /// The id the row a sign-up creates gets; `None` where no account is created.
    pub sign_up_id: Option<&'a str>,
    /// The sha256 of the sign-in's access token, recorded on the binding a sign-up writes.
    pub sign_up_token: Option<&'a str>,
    pub smtp_enabled: bool,
    /// SMTP is set up to send codes, even while a failed send pauses them.
    pub smtp_configured: bool,
    pub domain: &'a DomainAuthority,
    /// The row is a native account that signs in with a password.
    pub password_row: bool,
    /// The sign-in carries its invitation email's unspent proof for this email.
    pub invite_proven: bool,
}

/// Who speaks for an email's domain at sign-in.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum DomainAuthority {
    /// No org verified the domain and bound a connector to it.
    #[default]
    Policy,
    /// The org that verified the domain bound this connector to it, whatever the policy says.
    Bound(String),
    /// The policy names the domain for the signing-in connector, but the org bound another one;
    /// that connector adds no identity there.
    Disputed,
}

/// The proof a connector can give that an existing account is the same person.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkDecision {
    Proven,
    EmailLink,
    Refuse,
}

/// What a typed code gets; a wrong code, a request with no code and another browser's code all
/// read `Wrong`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeVerdict {
    Matched,
    Wrong,
    TooManyTries,
    Expired,
}

/// One identity from Dex storage (`refresh_token` or `user_identity`) to seed.
#[derive(Clone, Debug, Deserialize)]
pub struct SeedRow {
    pub email: String,
    pub connector_id: String,
    pub subject: String,
    /// When Dex last saw the identity, in microseconds.
    pub last_used: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SeedVerdict {
    Seed,
    BeforeCutoff,
    UnknownConnector,
    NotExternalUser,
    AlreadyBound,
    Conflict,
    /// The email's users row changed between the decision and the write.
    AccountChanged,
    /// Dex saw the identity at or after this build first checked bindings: a sign-in since then
    /// bound it, or must prove the email with a code.
    SeenSinceUpgrade,
    /// A new identity of an email that has a pair a sign-in made or holds since the upgrade.
    EmailBoundSinceUpgrade,
}

/// What O2 already holds for a seed row's identity and its email, read under the email's lock.
#[derive(Clone, Copy, Debug)]
pub struct SeedHeld<'a> {
    pub identity: &'a Identity,
    pub pair_owner: Option<&'a Binding>,
    pub email_bindings: &'a CachedBindings,
    /// When this build first checked bindings, in microseconds.
    pub epoch: i64,
}

/// The row a seed would bind: an SSO row, or a password row the admin named; never root.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SeedAccount {
    Sso,
    NamedPassword,
    Password,
    Root,
}

impl SeedAccount {
    pub fn of(is_external: bool, is_root: bool, named: bool) -> Self {
        match (is_root, is_external, named) {
            (true, ..) => Self::Root,
            (false, true, _) => Self::Sso,
            (false, false, true) => Self::NamedPassword,
            (false, false, false) => Self::Password,
        }
    }
}

/// What a sign-in's outcome does to its entry in the refused sign-ins an admin sees.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusedNote {
    Record(RefusedReason),
    Forget,
    Keep,
}

/// What a sign-in that may create the account brings: the id its row gets, the sha256 of its
/// access token, and its invitation email's proof when the browser holds one.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy)]
pub struct SignUpClaim<'a> {
    pub id: &'a str,
    pub token_sha256: &'a str,
    pub invite: Option<&'a db::sso_invite_proof::CarriedProof>,
}

/// A sign-in's claims, decided under the email's lock and, for a write, under the locks it needs.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy)]
struct SignIn<'a> {
    email: &'a str,
    subject: Option<&'a DexSubject>,
    iat: Option<i64>,
    sign_up: Option<SignUpClaim<'a>>,
    entry: Option<&'a ConnectorPolicy>,
    path: &'a str,
}

/// What a sign-in reads from the email state; a sign-up's invitation proof is read whatever the
/// SMTP state, so a paused send never drops it.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EmailFacts {
    sending: bool,
    /// SMTP is set up to send codes, even while a failed send pauses them.
    configured: bool,
    reads_invite: bool,
}

/// The writer locks a sign-in's decision runs under.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Locks {
    /// Decides from cached authority and never writes.
    Email,
    /// The email's lock at a domain no org verified; the write re-reads that before and after.
    Quiet,
    DomainAndEmail,
}

/// A decision under the email's lock alone would create or retire a binding; nothing was written.
#[cfg(feature = "enterprise")]
#[derive(Debug)]
struct CreatesBinding;

#[cfg(feature = "enterprise")]
impl std::fmt::Display for CreatesBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the sign-in creates a binding")
    }
}

#[cfg(feature = "enterprise")]
impl std::error::Error for CreatesBinding {}

/// An org verified the email's domain before a quiet pass wrote; nothing was written.
#[cfg(feature = "enterprise")]
#[derive(Debug)]
struct DomainGained;

#[cfg(feature = "enterprise")]
impl std::fmt::Display for DomainGained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the email's domain was verified during sign-in")
    }
}

#[cfg(feature = "enterprise")]
impl std::error::Error for DomainGained {}

/// A pair held back as provisional while its domain may have changed hands, from an org verifying
/// it or a lost lease; it is settled under the domain's lock before the sign-in goes on.
#[cfg(feature = "enterprise")]
#[derive(Debug)]
struct Unsettled {
    binding: Box<Binding>,
    decided: DomainAuthority,
}

#[cfg(feature = "enterprise")]
impl std::fmt::Display for Unsettled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "the new binding of {} is not settled",
            self.binding.email
        )
    }
}

#[cfg(feature = "enterprise")]
impl std::error::Error for Unsettled {}

/// A binding a sign-in decided to write, with the domain authority it decided under.
#[cfg(feature = "enterprise")]
#[derive(Clone)]
struct DecidedWrite {
    binding: Binding,
    pair_revision: Option<u64>,
    guard: db::sso_binding::EmailGuard,
    confirms_remap: bool,
    decided: DomainAuthority,
}

/// A binding store step of a sign-in's write, so a test can fail one or stop before it.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Commit,
    Promote,
    Demote,
    Settle,
}

/// Where a domain's authority or a request's binding is read: node caches, or the primary for a
/// decision that must see what another node just wrote.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthorityRead {
    Cached,
    Primary,
}

/// Checks a sign-in's identity against its email's bindings and records it, before any write; a
/// refusal from another identity carries a [`BindingConflict`] for the audit.
#[cfg(feature = "enterprise")]
pub async fn bind_or_check(
    email: &str,
    subject: Option<&DexSubject>,
    iat: Option<i64>,
    sign_up: Option<SignUpClaim<'_>>,
    entry: Option<&ConnectorPolicy>,
    path: &str,
) -> anyhow::Result<()> {
    if subject.is_some_and(is_exchange) {
        return Ok(());
    }
    let sign_in = &SignIn {
        email,
        subject,
        iat,
        sign_up,
        entry,
        path,
    };
    let cached = has_cached_binding(email);
    let quiet = || async {
        domain_unverified(email).await.unwrap_or_else(|e| {
            log::error!("[SSO] reading whether the domain of {email} is verified failed: {e}");
            false
        })
    };
    let decided = bind_serialized(email, cached, quiet, |locks| {
        decide_and_bind(sign_in, locks)
    });
    let outcome = match decided.await.map_err(anyhow::Error::downcast::<Unsettled>) {
        Ok(()) => Ok(()),
        Err(Ok(unsettled)) => {
            let Binding {
                email, identity, ..
            } = unsettled.binding.as_ref();
            let reread =
                || domain_authority_of(email, &identity.connector_id, AuthorityRead::Primary);
            settle_written(&unsettled, path, reread).await
        }
        Err(Err(e)) => Err(e),
    };
    let outcome = match outcome {
        Err(e) if e.is::<db::sso_lock::WritersBusy>() => {
            let connector = subject.map(|s| s.connector.as_str());
            let refusal = SsoRefusal::BindingStoreFailed;
            super::sso_identity::log_refusal(email, connector, path, refusal);
            Err(refusal.into())
        }
        outcome => outcome,
    };
    settle_subject(outcome, email, subject, entry).await
}

/// Lists a refusal made before the binding check, such as the connector policy's domain rule;
/// the sign-in is not through, so no entry is cleared.
#[cfg(feature = "enterprise")]
pub async fn note_early_refusal(
    email: &str,
    subject: Option<&DexSubject>,
    entry: Option<&ConnectorPolicy>,
    refusal: SsoRefusal,
) -> SsoRefusal {
    let _ = settle_subject(Err(refusal.into()), email, subject, entry).await;
    refusal
}

/// Lists a refusal an admin can fix, or clears the identity's entry once it gets in; a failed
/// list write is logged and never changes the outcome.
#[cfg(feature = "enterprise")]
pub async fn settle_refused_sign_in(
    outcome: anyhow::Result<()>,
    email: &str,
    identity: &Identity,
    subject_kind: SubjectKind,
) -> anyhow::Result<()> {
    use openobserve_core::sign_in_methods as methods;

    note_refused(outcome, |note| async move {
        match note {
            RefusedNote::Record(reason) => {
                methods::record_refused_sign_in(email, identity, subject_kind, reason, false).await
            }
            RefusedNote::Forget => methods::forget_refused_sign_in(email, identity).await,
            RefusedNote::Keep => Ok(()),
        }
    })
    .await
}

/// Runs `write` for the outcome's note and hands the outcome back unchanged, whatever it returns.
pub async fn note_refused<F, Fut>(outcome: anyhow::Result<()>, write: F) -> anyhow::Result<()>
where
    F: FnOnce(RefusedNote) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let note = refused_note(&outcome);
    if note != RefusedNote::Keep
        && let Err(e) = write(note).await
    {
        log::warn!("[SSO] updating the refused sign-ins failed: {e}");
    }
    outcome
}

/// Only the refusals an admin can act on or should see are listed: another method, the domain
/// rule, a retirement, and root, which no admin can allow.
pub fn refused_note(outcome: &anyhow::Result<()>) -> RefusedNote {
    let Err(error) = outcome else {
        return RefusedNote::Forget;
    };
    match error.downcast_ref::<SsoRefusal>() {
        Some(SsoRefusal::BindingMismatch | SsoRefusal::PasswordAccount | SsoRefusal::Root) => {
            RefusedNote::Record(RefusedReason::OtherMethod)
        }
        Some(SsoRefusal::ForeignDomain | SsoRefusal::DomainDisputed) => {
            RefusedNote::Record(RefusedReason::DomainMethod)
        }
        Some(SsoRefusal::BindingRetired) => RefusedNote::Record(RefusedReason::RetiredMethod),
        _ => RefusedNote::Keep,
    }
}

/// The per-request check; with cached bindings it reads the users row only on a users-cache miss
/// for an account they name. A Dex `sub` naming no connector refuses.
#[cfg(feature = "enterprise")]
pub async fn check_request(
    email: &str,
    subject: Option<&DexSubject>,
    iat: Option<i64>,
    token: &str,
    read: AuthorityRead,
) -> Result<(), SsoRefusal> {
    let connector = subject.map(|s| s.connector.as_str());
    let cached = match read {
        AuthorityRead::Cached => account_bindings(email),
        AuthorityRead::Primary => {
            let held = db::sso_binding::load(email).await.map_err(|e| {
                log::error!("[SSO] reading the bindings of {email} failed: {e}");
                SsoRefusal::BindingStoreFailed
            })?;
            of_current_account(held)
        }
    };
    let named = cached.account_id.is_some();
    let created_at = account_created_at(email, connector, named, "request").await?;
    check_token_age(
        email,
        connector,
        iat,
        created_at,
        || created_by(&cached, token, created_at),
        "request",
    )?;
    if subject.is_some_and(is_exchange) {
        return Ok(());
    }
    let policies = o2_dex::config::connector_policy();
    let identity =
        subject.map(|subject| identity_for(subject, policies.get(&subject.connector), email).0);
    let now = config::utils::time::now_micros();
    let trusted = db::sso_binding::cache_serves_requests(now) && !cached.stale;
    request_verdict(&cached, identity.as_ref(), trusted, now, iat)
}

/// Refuses renewing a session whose sign-in at `login_at` (µs) came before a revoke of its
/// identity or account, so a restore never revives it.
#[cfg(feature = "enterprise")]
pub fn check_session_start(
    email: &str,
    subject: Option<&DexSubject>,
    login_at: Option<i64>,
    path: &str,
) -> Result<(), SsoRefusal> {
    let cached = account_bindings(email);
    let policies = o2_dex::config::connector_policy();
    let identity =
        subject.map(|subject| identity_for(subject, policies.get(&subject.connector), email).0);
    if !cached.began_before_revoke(identity.as_ref(), login_at) {
        return Ok(());
    }
    let connector = subject.map(|s| s.connector.as_str());
    super::sso_identity::log_refusal(email, connector, path, SsoRefusal::BindingRetired);
    Err(SsoRefusal::BindingRetired)
}

/// Refuses a token minted before its existing user's row was created, judged on the users cache
/// and on the row itself when the cache misses it.
#[cfg(feature = "enterprise")]
pub async fn check_account_token_age(
    email: &str,
    connector: Option<&str>,
    iat: Option<i64>,
    path: &str,
) -> Result<(), SsoRefusal> {
    let created_at = account_created_at(email, connector, true, path).await?;
    check_token_age(email, connector, iat, created_at, || false, path)
}

/// Connectors the email holds a `bound` binding through.
#[cfg(feature = "enterprise")]
pub fn bound_connectors(email: &str) -> Vec<String> {
    account_bindings(email)
        .bindings
        .into_iter()
        .filter(|b| b.state == BindingState::Bound)
        .map(|b| b.identity.connector_id)
        .collect()
}

/// An SSO user's invite needs the binding this sign-in uses to prove the email; a native
/// user's invite is not an SSO sign-in, so it passes as before.
#[cfg(feature = "enterprise")]
pub async fn may_accept_invite(email: &str, headers: &axum::http::HeaderMap) -> bool {
    let email = db::sso_binding::normalize_email(email);
    let native = common::infra::config::USERS
        .get(&email)
        .is_some_and(|user| !user.user_type.is_external());
    if native {
        return true;
    }
    let signed_in = signed_in_identity(headers)
        .await
        .filter(|(signed_in, ..)| *signed_in == email)
        .map(|(_, identity, _)| identity);
    let cached = account_bindings(&email);
    let policies = o2_dex::config::connector_policy();
    let allowed = invite_acceptance_allowed(&cached, &policies, &email, signed_in.as_ref(), true);
    if !allowed {
        log::warn!("[SSO] {email} may not accept an invite: its sign-in's binding proves nothing");
    }
    allowed
}

/// The email and Dex identity a request is signed in with, from its session or bearer token.
#[cfg(feature = "enterprise")]
pub async fn signed_in_identity(
    headers: &axum::http::HeaderMap,
) -> Option<(String, Identity, SubjectKind)> {
    let auth = openobserve_core::auth::extract_auth_str_from_headers(headers).await;
    let token = auth.strip_prefix("Bearer ")?.trim();
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let purpose = common::utils::jwt::TokenPurpose::Request { exchange_connector };
    let (verified, data) = common::utils::jwt::verify_dex_token(token, purpose, true)
        .await
        .ok()
        .filter(|(verified, _)| verified.is_valid)?;
    let subject = data?
        .claims
        .get("sub")
        .and_then(serde_json::Value::as_str)
        .and_then(super::sso_identity::binding_subject)?;
    let entry = o2_dex::config::connector_policy()
        .get(&subject.connector)
        .cloned();
    let email = db::sso_binding::normalize_email(&verified.user_email);
    let (identity, kind) = identity_for(&subject, entry.as_ref(), &email);
    Some((email, identity, kind))
}

/// Who speaks for the email's domain: only Cloud orgs verify domains and bind connectors to them.
#[cfg(feature = "enterprise")]
pub async fn domain_authority_of(
    email: &str,
    connector: &str,
    read: AuthorityRead,
) -> anyhow::Result<DomainAuthority> {
    #[cfg(feature = "cloud")]
    {
        let Some((_, domain)) = email.rsplit_once('@') else {
            return Ok(DomainAuthority::Policy);
        };
        let domain = domain.trim().trim_end_matches('.').to_ascii_lowercase();
        let bound = bound_domain_connector(&domain, read)
            .await
            .inspect_err(|e| {
                log::error!("[SSO] reading the connector bound to {domain} failed: {e}");
            })?;
        let policies = o2_dex::config::connector_policy();
        let authority = domain_authority(&policies, &domain, bound.as_deref(), connector);
        if authority == DomainAuthority::Disputed {
            log::warn!(
                "[SSO] {domain}: the connector policy names it for {connector}, but the org that verified it bound {}; new sign-in methods through {connector} refused",
                bound.as_deref().unwrap_or_default()
            );
        }
        Ok(authority)
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = (email, connector, read);
        Ok(DomainAuthority::Policy)
    }
}

/// The identity a Dex subject binds as: a mutable connector binds the email instead of its id.
#[cfg(feature = "enterprise")]
pub fn identity_for(
    subject: &DexSubject,
    entry: Option<&ConnectorPolicy>,
    email: &str,
) -> (Identity, SubjectKind) {
    let issuer = entry.map_or_else(
        || {
            config::meta::sso::default_issuer(
                &o2_dex::config::get_config().dex_url,
                &subject.connector,
            )
        },
        |entry| entry.issuer.clone(),
    );
    build_identity(issuer, subject, entry, email)
}

pub fn build_identity(
    issuer: String,
    subject: &DexSubject,
    entry: Option<&ConnectorPolicy>,
    email: &str,
) -> (Identity, SubjectKind) {
    let mutable = entry.is_some_and(|entry| !entry.immutable_subject);
    let (id, kind) = if mutable {
        (db::sso_binding::normalize_email(email), SubjectKind::Email)
    } else {
        (subject.user_id.clone(), SubjectKind::Upstream)
    };
    let identity = Identity {
        issuer,
        connector_id: subject.connector.clone(),
        subject: id,
    };
    (identity, kind)
}

/// What a sign-in does with its binding, given the email's bindings and the pair's record.
pub fn decide_login(facts: &LoginFacts<'_>, now: i64) -> LoginAction {
    let action = decide_for_row(facts, now);
    if !facts.password_row {
        return action;
    }
    // Only an emailed link or an admin proves a password account; a seeded pair is one an admin
    // named. Never a sighting or a domain, which an unverified email would pass.
    let unproven = || {
        if facts.smtp_enabled {
            LoginAction::Link
        } else {
            LoginAction::Refuse(SsoRefusal::PasswordAccount)
        }
    };
    match action {
        LoginAction::Write { binding, .. } if binding.bind_method != BindMethod::Seed => unproven(),
        LoginAction::Refuse(SsoRefusal::BindingMismatch) => unproven(),
        LoginAction::Link if !facts.smtp_enabled => unproven(),
        action => action,
    }
}

fn decide_for_row(facts: &LoginFacts<'_>, now: i64) -> LoginAction {
    let connector = facts.identity.connector_id.as_str();
    // The connector an org bound to its verified domain links like a `domain_proof` entry, and
    // only it may add identities for that domain; other connectors keep their existing bindings.
    let (proof, foreign) = match facts.domain {
        DomainAuthority::Disputed => (LinkDecision::Refuse, Some(SsoRefusal::DomainDisputed)),
        DomainAuthority::Bound(bound) if bound != connector => {
            (LinkDecision::Refuse, Some(SsoRefusal::ForeignDomain))
        }
        DomainAuthority::Bound(_) if facts.entry.is_none_or(|e| e.immutable_subject) => {
            (LinkDecision::Proven, None)
        }
        _ => (
            link_decision(facts.entry, facts.email, facts.smtp_enabled),
            None,
        ),
    };
    let account = facts.account_id;
    // Written bound: the sign-in re-checks the domain after the commit and settles a lost race.
    let fresh = |bind_method, first| Binding {
        identity: facts.identity.clone(),
        email: facts.email.to_string(),
        state: BindingState::Bound,
        subject_kind: facts.subject_kind,
        bind_method,
        remap_from: None,
        account_id: account.or(facts.sign_up_id).map(str::to_string),
        sign_up_token: facts
            .sign_up_token
            .filter(|_| account.is_none())
            .map(str::to_string),
        account_key: facts.current.account_key.clone(),
        row_region: None,
        rows: Default::default(),
        first,
        moved_to: None,
        retired_at: None,
        created_at: now,
        updated_at: now,
    };
    let promote = |binding: &Binding, bind_method| Binding {
        state: BindingState::Bound,
        bind_method,
        account_id: account.map(str::to_string),
        updated_at: now,
        ..binding.clone()
    };
    let write = |binding, revision, confirms_remap| LoginAction::Write {
        binding: Box::new(binding),
        revision,
        confirms_remap,
    };
    // A refresh never creates the account, so a deleted one ends the session it renews.
    if account.is_none() && facts.sign_up_id.is_none() {
        return LoginAction::Refuse(SsoRefusal::AccountNotFound);
    }
    let current = match account {
        Some(id) => for_account(facts.current.clone(), id),
        None => facts.current.clone(),
    };
    // A pair of this email made for another account, or with no row, belongs to a deleted one.
    let pair = facts.pair.filter(|(held, _)| {
        held.email != facts.email || account.is_some_and(|id| facts.current.counts(held, id))
    });
    // A retire-all also wins over a live pair, such as one a link committed while it ran.
    let locked = account.is_some_and(|id| facts.current.locked(id));
    // Only an admin reinstates a retired pair: a link or a sighting would hand it to whoever holds
    // the address now. A subject-form move back revives the pair the move retired.
    if let Some((held, _)) = pair.filter(|(held, _)| held.state == BindingState::Retired) {
        return match moved_back(&current, held, facts, now) {
            Some(action) if !locked => action,
            _ => LoginAction::Refuse(SsoRefusal::BindingRetired),
        };
    }
    // A pair of this email that its email key does not list was left by a write racing a delete;
    // a stale provisional one was never a method, and this sign-in may write over it.
    let stale = |held: &Binding| {
        held.state == BindingState::Provisional && !db::sso_binding::settling(held, now)
    };
    let listed = pair
        .filter(|(held, _)| held.email != facts.email || current.find(facts.identity).is_some())
        .filter(|(held, _)| !stale(held));
    let moved = (account.is_some() && listed.is_none() && facts.pair.is_none())
        .then(|| other_subject_form(&current, facts))
        .flatten()
        .map(|old| subject_moved(old, facts, now));
    // An existing binding of this connector keeps working at a domain bound to another one.
    if let (None, Some(refusal)) = (listed, foreign) {
        return match moved {
            Some(_) if locked => LoginAction::Refuse(SsoRefusal::BindingRetired),
            Some(action) => action,
            None => LoginAction::Refuse(refusal),
        };
    }
    if locked {
        return LoginAction::Refuse(SsoRefusal::BindingRetired);
    }
    if let Some(action) = conflict_action(facts, listed.map(|(held, _)| held), now) {
        return action;
    }
    if let Some(action) = moved {
        return action;
    }
    match listed {
        Some((held, _)) if held.email != facts.email => {
            LoginAction::Refuse(SsoRefusal::PairBoundToOtherUser)
        }
        Some((held, revision)) => match held.state {
            BindingState::Bound if unsettled_pair(held, facts) => match foreign {
                Some(_) => LoginAction::Settle {
                    retire: vec![held.identity.clone()],
                },
                None => write(promote(held, held.bind_method), Some(revision), false),
            },
            BindingState::Bound | BindingState::PendingRemap => LoginAction::Accept,
            BindingState::Retired => LoginAction::Refuse(SsoRefusal::BindingRetired),
            // Its sign-in has not settled it: the re-read after its commit failed or still runs.
            BindingState::Provisional => LoginAction::Refuse(SsoRefusal::BindingStoreFailed),
            BindingState::Seeded => write(promote(held, BindMethod::Seed), Some(revision), false),
            BindingState::Observed => match proof {
                LinkDecision::Proven => {
                    write(promote(held, BindMethod::Domain), Some(revision), false)
                }
                LinkDecision::EmailLink => LoginAction::Link,
                LinkDecision::Refuse => LoginAction::Refuse(SsoRefusal::BindingMismatch),
            },
        },
        None if account.is_some_and(|id| facts.current.all_retired(id)) => {
            LoginAction::Refuse(SsoRefusal::BindingRetired)
        }
        None => {
            let revision = facts.pair.map(|(_, rev)| rev);
            let live_other = current.bindings.iter().any(|b| {
                let held = b.state.is_live() || db::sso_binding::settling(b, now);
                held && b.identity != *facts.identity
            });
            let pending = current.pending_for(facts.identity).is_some();
            // Only an account that never held a binding (pre-upgrade) binds the identity it signs
            // in with; one whose pairs an admin moved away needs proof.
            let unbound = facts.current.bindings.iter().all(&stale)
                && facts.pair.is_none_or(|(held, _)| stale(held))
                && !facts.current.was_bound(account);
            // Decided with no other pair of the account: one another region decided at the same
            // time makes a conflict both regions see once replication lands.
            let first = !live_other;
            let signs_up = !pending && account.is_none() && !live_other;
            if proof == LinkDecision::Proven {
                write(fresh(BindMethod::Domain, first), revision, pending)
            } else if signs_up && facts.smtp_configured && !sign_up_proven(facts, now) {
                LoginAction::ConfirmSignUp
            } else if signs_up {
                write(fresh(BindMethod::SignUp, first), revision, false)
            } else if account.is_some() && unbound {
                write(fresh(BindMethod::Sighting, first), revision, false)
            } else if proof == LinkDecision::EmailLink {
                LoginAction::Link
            } else {
                LoginAction::Refuse(SsoRefusal::BindingMismatch)
            }
        }
    }
}

/// Whether a sign-in's invitation still proves its email: its proof is unspent and its invite is
/// pending, as accepting it requires; a failed read proves nothing.
#[cfg(feature = "cloud")]
async fn invite_proves(carried: &db::sso_invite_proof::CarriedProof, email: &str) -> bool {
    let now = config::utils::time::now_micros();
    if !db::sso_invite_proof::proves(carried, email, now).await {
        return false;
    }
    let token = &carried.invite_token;
    match openobserve_core::organization::pending_invitation(email, token).await {
        Ok(_) => true,
        Err(e) => {
            log::info!("[SSO] {email}'s invitation no longer proves the email: {e}");
            false
        }
    }
}

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn invite_proves(_carried: &db::sso_invite_proof::CarriedProof, _email: &str) -> bool {
    false
}

/// A first sign-up's email is proven by its invitation email, or by the sign-up code this
/// identity redeemed: a provisional link pair naming no account, unlike any account's link.
fn sign_up_proven(facts: &LoginFacts<'_>, now: i64) -> bool {
    let redeemed = facts.pair.is_some_and(|(held, _)| {
        held.email == facts.email
            && held.bind_method == BindMethod::Link
            && held.account_id.is_none()
            && db::sso_binding::settling(held, now)
    });
    facts.invite_proven || redeemed
}

#[cfg(any(feature = "enterprise", test))]
fn email_facts(blocker: Option<config::meta::sso::EmailLinkBlocker>, has_row: bool) -> EmailFacts {
    EmailFacts {
        sending: blocker.is_none(),
        configured: blocker.is_none_or(|b| b == config::meta::sso::EmailLinkBlocker::Failing),
        reads_invite: !has_row,
    }
}

/// A pair a sign-in wrote bound whose history it never recorded: its settle failed or crashed, so
/// the next sign-in settles it again instead of accepting it.
fn unsettled_pair(held: &Binding, facts: &LoginFacts<'_>) -> bool {
    let checked = matches!(
        held.bind_method,
        BindMethod::Sighting | BindMethod::SignUp | BindMethod::Domain
    );
    checked && held.account_id.is_some() && !facts.current.was_bound(held.account_id.as_deref())
}

/// Moves `old` to the identity signing in: the same account and connector under the subject form
/// its policy entry names now.
fn subject_moved(old: &Binding, facts: &LoginFacts<'_>, now: i64) -> LoginAction {
    LoginAction::Rewrite {
        old: Box::new(old.clone()),
        binding: Box::new(Binding {
            identity: facts.identity.clone(),
            subject_kind: facts.subject_kind,
            state: BindingState::Bound,
            remap_from: None,
            sign_up_token: None,
            account_id: facts.account_id.map(str::to_string),
            row_region: None,
            first: false,
            moved_to: None,
            updated_at: now,
            ..old.clone()
        }),
    }
}

/// A pair a subject-form move retired, signing in under that form again: the live pair it moved
/// to, of the same account and connector, moves back to it.
fn moved_back(
    current: &CachedBindings,
    held: &Binding,
    facts: &LoginFacts<'_>,
    now: i64,
) -> Option<LoginAction> {
    let moved_to = held
        .moved_to
        .as_deref()
        .filter(|_| held.email == facts.email)?;
    let live = current.bindings.iter().find(|b| {
        b.state.is_live()
            && b.identity.id() == moved_to
            && b.identity.same_connector(&held.identity)
            && b.subject_kind != facts.subject_kind
    })?;
    Some(LoginAction::Rewrite {
        old: Box::new(live.clone()),
        binding: Box::new(Binding {
            subject_kind: facts.subject_kind,
            state: BindingState::Bound,
            account_id: facts.account_id.map(str::to_string),
            row_region: None,
            first: false,
            moved_to: None,
            updated_at: now,
            ..held.clone()
        }),
    })
}

/// A bound pair in a first-sighting conflict: the domain's bound connector wins when exactly one
/// conflicting identity is its own, otherwise every identity needs the emailed link.
fn conflict_action(
    facts: &LoginFacts<'_>,
    held: Option<&Binding>,
    now: i64,
) -> Option<LoginAction> {
    let held = held.filter(|h| h.email == facts.email && h.state == BindingState::Bound)?;
    let conflict = facts.current.conflict(facts.account_id?, now);
    if !conflict.iter().any(|b| b.identity == held.identity) {
        return None;
    }
    if let DomainAuthority::Bound(bound) = facts.domain {
        let (won, lost): (Vec<&Binding>, Vec<&Binding>) = conflict
            .iter()
            .partition(|b| b.identity.connector_id == *bound);
        if won.len() == 1 {
            return Some(if won[0].identity == held.identity {
                let retire = lost.iter().map(|b| b.identity.clone()).collect();
                LoginAction::Settle { retire }
            } else {
                LoginAction::Refuse(SsoRefusal::ForeignDomain)
            });
        }
    }
    Some(if facts.smtp_enabled {
        LoginAction::Link
    } else {
        LoginAction::Refuse(SsoRefusal::BindingMismatch)
    })
}

/// A live binding of this row through the same connector under the other subject form, as turning
/// a connector's `immutable_subject` on or off leaves every existing one; never another connector.
fn other_subject_form<'a>(
    current: &'a CachedBindings,
    facts: &LoginFacts<'_>,
) -> Option<&'a Binding> {
    current.bindings.iter().find(|b| {
        matches!(b.state, BindingState::Bound | BindingState::Seeded)
            && b.identity.connector_id == facts.identity.connector_id
            && b.identity != *facts.identity
            && matches!(b.subject_kind, SubjectKind::Upstream | SubjectKind::Email)
            && b.subject_kind != facts.subject_kind
    })
}

/// The audit record of a sign-in refused because the email is bound to another identity.
pub fn binding_conflict(facts: &LoginFacts<'_>, refusal: SsoRefusal) -> Option<BindingConflict> {
    if !matches!(
        refusal,
        SsoRefusal::BindingMismatch
            | SsoRefusal::PairBoundToOtherUser
            | SsoRefusal::ForeignDomain
            | SsoRefusal::DomainDisputed
    ) {
        return None;
    }
    let domain_bound = match facts.domain {
        DomainAuthority::Bound(bound) => Some(bound.clone()),
        _ => None,
    };
    let mut bound_connectors: Vec<String> = facts
        .current
        .bindings
        .iter()
        .filter(|b| b.state.is_live() && b.identity != *facts.identity)
        .map(|b| b.identity.connector_id.clone())
        .chain(domain_bound)
        .collect();
    bound_connectors.sort();
    bound_connectors.dedup();
    Some(BindingConflict {
        email: facts.email.to_string(),
        refusal,
        connector_id: facts.identity.connector_id.clone(),
        issuer: facts.identity.issuer.clone(),
        bound_connectors,
    })
}

/// Who speaks for `domain` at a sign-in through `connector`: the connector the org that verified
/// it bound wins over the policy, and another connector the policy names for it is refused.
pub fn domain_authority(
    policies: &ConnectorPolicies,
    domain: &str,
    bound: Option<&str>,
    connector: &str,
) -> DomainAuthority {
    let Some(bound) = bound else {
        return DomainAuthority::Policy;
    };
    let claimed = connector != bound
        && policies
            .get(connector)
            .is_some_and(|entry| entry.speaks_for(domain));
    if claimed {
        DomainAuthority::Disputed
    } else {
        DomainAuthority::Bound(bound.to_string())
    }
}

/// Both reads take the owner the node cache names, the one domain join uses, so a transfer's
/// second Verified org never splits them; `read` only picks which copy of its settings is read.
pub async fn owner_bound_connector<F, Fut>(
    domain: &str,
    cached_owner: Option<String>,
    read: AuthorityRead,
    settings_of: F,
) -> anyhow::Result<Option<String>>
where
    F: FnOnce(String, AuthorityRead) -> Fut,
    Fut: Future<Output = anyhow::Result<Vec<SsoDomainConnector>>>,
{
    let Some(owner) = cached_owner else {
        return Ok(None);
    };
    let connectors = settings_of(owner, read).await?;
    Ok(bound_connector(&connectors, domain).map(String::from))
}

/// The connector one owner's settings bind to `domain`; domain join matches the same way.
pub fn bound_connector<'a>(connectors: &'a [SsoDomainConnector], domain: &str) -> Option<&'a str> {
    connectors
        .iter()
        .find(|bound| bound.domain.eq_ignore_ascii_case(domain))
        .map(|bound| bound.connector_id.as_str())
}

/// A request passes only on a `bound` pair, and never while the node's cache is not `trusted`.
/// `iat` is the token's, in whole seconds, so a token from a revoke's own second counts as older.
pub fn request_verdict(
    cached: &CachedBindings,
    identity: Option<&Identity>,
    trusted: bool,
    now: i64,
    iat: Option<i64>,
) -> Result<(), SsoRefusal> {
    let found = identity.and_then(|id| cached.find(id));
    let state = found.map(|b| b.state);
    let locked = cached
        .account_id
        .as_ref()
        .is_some_and(|row| cached.locked(row));
    let revoked = cached.began_before_revoke(identity, iat.map(|s| s.saturating_mul(1_000_000)));
    // A first-sighting conflict ends a session won inside the replication lag.
    let conflicted = found
        .zip(cached.account_id.as_deref())
        .is_some_and(|(b, row)| cached.in_conflict(&b.identity, row, now));
    match (state, identity) {
        (Some(BindingState::Retired), _) => Err(SsoRefusal::BindingRetired),
        _ if locked || revoked => Err(SsoRefusal::BindingRetired),
        _ if !trusted => Err(SsoRefusal::BindingStoreFailed),
        (_, None) => Err(SsoRefusal::NoSubject),
        (Some(BindingState::Bound), _) if !conflicted => Ok(()),
        _ => Err(SsoRefusal::BindingMismatch),
    }
}

/// A token minted before its user's row, other than the one whose sign-in `created` it, was minted
/// for a deleted account at the same email. `iat` is in seconds, `created_at` in microseconds.
pub fn issued_for_account(
    iat: Option<i64>,
    created_at: Option<i64>,
    created: impl Fn() -> bool,
) -> Result<(), SsoRefusal> {
    match (iat, created_at) {
        (None, _) => Err(SsoRefusal::NoIssuedAt),
        (Some(iat), Some(created_at)) if iat < created_at.div_euclid(1_000_000) && !created() => {
            Err(SsoRefusal::TokenBeforeAccount)
        }
        _ => Ok(()),
    }
}

/// The `created_at` of an existing account's row the users cache missed, as `read` from the table:
/// no row or a failed read refuses, so None never stands in for a row.
pub fn missed_row_created_at(read: anyhow::Result<Option<i64>>) -> Result<Option<i64>, SsoRefusal> {
    match read {
        Ok(Some(created_at)) => Ok(Some(created_at)),
        Ok(None) => Err(SsoRefusal::AccountNotFound),
        Err(_) => Err(SsoRefusal::BindingStoreFailed),
    }
}

/// Whether `token` is the access token whose sign-in created the row these bindings were made for;
/// never when the users cache's `created_at` names another row than the binding cache read.
pub fn created_by(account: &CachedBindings, token: &str, created_at: Option<i64>) -> bool {
    if account.account_created_at.is_none() || account.account_created_at != created_at {
        return false;
    }
    let mut recorded = account
        .bindings
        .iter()
        .filter_map(|b| b.sign_up_token.as_deref())
        .peekable();
    if recorded.peek().is_none() {
        return false;
    }
    let digest = db::sso_binding::token_sha256(token);
    recorded.any(|hash| hash == digest)
}

/// The bindings made for the account whose users row here is `account_id`; the others belong to
/// a deleted account at the same email.
pub fn for_account(cached: CachedBindings, account_id: &str) -> CachedBindings {
    let bindings = cached
        .bindings
        .iter()
        .filter(|b| cached.counts(b, account_id))
        .cloned()
        .collect();
    CachedBindings { bindings, ..cached }
}

/// An existing account links to a new identity only with proof: a domain the admin listed for a
/// `domain_proof` connector, or the emailed link for an `email_proof` one.
pub fn link_decision(
    entry: Option<&ConnectorPolicy>,
    email: &str,
    smtp_enabled: bool,
) -> LinkDecision {
    match effective_link(entry, smtp_enabled) {
        LinkMode::Never => LinkDecision::Refuse,
        LinkMode::EmailProof => LinkDecision::EmailLink,
        LinkMode::DomainProof => {
            let Some(entry) = entry else {
                return LinkDecision::Refuse;
            };
            let domain = email.rsplit_once('@').map(|(_, d)| d).unwrap_or_default();
            if entry.speaks_for(domain.trim_end_matches('.')) {
                LinkDecision::Proven
            } else {
                LinkDecision::Refuse
            }
        }
    }
}

/// Why a request takes no more tries: used or expired, or every try spent.
pub fn code_spent(request: &LinkRequest, now: i64) -> Option<CodeVerdict> {
    if request.used_at.is_some() || request.expires_at <= now {
        Some(CodeVerdict::Expired)
    } else if request.tries >= CODE_TRIES {
        Some(CodeVerdict::TooManyTries)
    } else {
        None
    }
}

/// Judges a code against a request whose `tries` already counts this try; a request with no
/// code never matches, so it answers like a wrong code.
pub fn judge_code(reserved: &LinkRequest, cookie: &str, code: &str) -> CodeVerdict {
    let typed = db::sso_link::code_hash(cookie, code);
    let matched = reserved.code_hash.as_ref().is_some_and(|hash| {
        config::utils::str::constant_time_eq(hash.as_bytes(), typed.as_bytes())
    });
    if matched {
        CodeVerdict::Matched
    } else if reserved.tries >= CODE_TRIES {
        CodeVerdict::TooManyTries
    } else {
        CodeVerdict::Wrong
    }
}

/// Whether an emailed link still binds `identity` to the users row `account_id` when redeemed:
/// never once every method was retired, nor once the domain's bound connector is another one.
pub fn link_redeemable(
    current: &CachedBindings,
    account_id: &str,
    identity: &Identity,
    domain: &DomainAuthority,
) -> Result<(), SsoRefusal> {
    if current.all_retired(account_id) {
        return Err(SsoRefusal::BindingRetired);
    }
    match domain {
        DomainAuthority::Bound(bound) if *bound != identity.connector_id => {
            Err(SsoRefusal::ForeignDomain)
        }
        DomainAuthority::Disputed => Err(SsoRefusal::DomainDisputed),
        _ => Ok(()),
    }
}

/// Settles a pair committed provisional: bound when the domain re-read still allows it, retired
/// with the refusal when another connector won the domain; a failed step leaves it provisional.
pub async fn settle_new_pair<F, Fut>(
    binding: &Binding,
    decided: &DomainAuthority,
    reread: F,
) -> anyhow::Result<Option<SsoRefusal>>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<DomainAuthority>>,
{
    let now = reread().await?;
    let Some(refusal) = lost_domain(binding, decided, &now) else {
        return promoted(binding).await;
    };
    retire_lost(binding).await?;
    Ok(Some(refusal))
}

/// The refusal for a new pair whose domain another connector won after `decided` was read.
fn lost_domain(
    binding: &Binding,
    decided: &DomainAuthority,
    now: &DomainAuthority,
) -> Option<SsoRefusal> {
    let refusal = match now {
        DomainAuthority::Bound(bound) if *bound != binding.identity.connector_id => {
            SsoRefusal::ForeignDomain
        }
        DomainAuthority::Disputed => SsoRefusal::DomainDisputed,
        _ => return None,
    };
    (now != decided).then_some(refusal)
}

async fn retire_lost(binding: &Binding) -> anyhow::Result<()> {
    log::warn!(
        "[SSO] {}: its domain was bound to another connector while {} committed a new sign-in method; that method is retired",
        binding.email,
        binding.identity.connector_id
    );
    db::sso_binding::retire_pairs(&binding.email, std::slice::from_ref(&binding.identity)).await
}

async fn promoted(binding: &Binding) -> anyhow::Result<Option<SsoRefusal>> {
    if !db::sso_binding::promote(binding).await? {
        anyhow::bail!(
            "the new binding of {} was swept or retired before it settled",
            binding.email
        );
    }
    Ok(None)
}

/// An invite link is redeemed only by the identity that asked for it, signed in as the invited
/// email.
pub fn invite_redeemer_allowed(
    request: &LinkRequest,
    signed_in: Option<(&str, &Identity)>,
) -> bool {
    let db::sso_link::LinkPurpose::Invite { identity, .. } = &request.purpose else {
        return false;
    };
    signed_in.is_some_and(|(email, redeemer)| {
        db::sso_binding::normalize_email(email) == db::sso_binding::normalize_email(&request.email)
            && redeemer == identity
    })
}

/// An SSO user's invite is accepted only through the signed-in identity's own
/// binding, made through a connector that speaks for the domain, the link, a seed or an admin.
pub fn invite_acceptance_allowed(
    cached: &CachedBindings,
    policies: &ConnectorPolicies,
    email: &str,
    signed_in: Option<&Identity>,
    is_sso_user: bool,
) -> bool {
    if !is_sso_user {
        return true;
    }
    let Some(signed_in) = signed_in else {
        return false;
    };
    let domain = email.rsplit_once('@').map(|(_, d)| d).unwrap_or_default();
    cached.bindings.iter().any(|b| {
        b.state == BindingState::Bound
            && b.identity == *signed_in
            && match b.bind_method {
                BindMethod::Domain | BindMethod::Link | BindMethod::Seed | BindMethod::Admin => {
                    true
                }
                BindMethod::SignUp | BindMethod::Sighting => policies
                    .get(&b.identity.connector_id)
                    .is_some_and(|entry| entry.speaks_for(domain)),
            }
    })
}

/// Whether a Dex identity may be seeded for the users row `account_id`: seen since the sweep,
/// through a listed connector, for an SSO user, and not clashing with what O2 holds for that row.
pub fn seed_verdict(
    row: &SeedRow,
    cutoff: i64,
    policies: &ConnectorPolicies,
    account: Option<SeedAccount>,
    account_id: &str,
    held: &SeedHeld<'_>,
) -> SeedVerdict {
    let SeedHeld {
        identity,
        pair_owner,
        email_bindings,
        epoch,
    } = *held;
    if row.last_used < cutoff {
        return SeedVerdict::BeforeCutoff;
    }
    if !policies.is_empty() && policies.get(&row.connector_id).is_none() {
        return SeedVerdict::UnknownConnector;
    }
    if !matches!(account, Some(SeedAccount::Sso | SeedAccount::NamedPassword)) {
        return SeedVerdict::NotExternalUser;
    }
    let email = db::sso_binding::normalize_email(&row.email);
    // A binding of this email made for another row belongs to a deleted account.
    let of_row = |b: &Binding| b.email != email || email_bindings.counts(b, account_id);
    let live = |b: &Binding| b.state.is_live() && of_row(b);
    match pair_owner.filter(|b| live(b)) {
        Some(owner) if owner.email == email => return SeedVerdict::AlreadyBound,
        Some(_) => return SeedVerdict::Conflict,
        None => {}
    }
    let other_subject = email_bindings.bindings.iter().any(|b| {
        live(b) && b.identity.connector_id == row.connector_id && b.identity.subject != row.subject
    });
    if other_subject {
        return SeedVerdict::Conflict;
    }
    if row.last_used >= epoch {
        return SeedVerdict::SeenSinceUpgrade;
    }
    // Seeded and Observed pairs came from before the deploy; any other is a sign-in since, and an
    // export taken after it may list an identity that sign-in was refused for.
    let signed_in = email_bindings.bindings.iter().any(|b| {
        matches!(
            b.state,
            BindingState::Bound | BindingState::Provisional | BindingState::PendingRemap
        ) && b.identity != *identity
            && of_row(b)
    });
    if signed_in {
        SeedVerdict::EmailBoundSinceUpgrade
    } else {
        SeedVerdict::Seed
    }
}

#[cfg(feature = "enterprise")]
async fn settle_subject(
    outcome: anyhow::Result<()>,
    email: &str,
    subject: Option<&DexSubject>,
    entry: Option<&ConnectorPolicy>,
) -> anyhow::Result<()> {
    let Some(subject) = subject.filter(|s| !is_exchange(s)) else {
        return outcome;
    };
    let email = db::sso_binding::normalize_email(email);
    let (identity, subject_kind) = identity_for(subject, entry, &email);
    settle_refused_sign_in(outcome, &email, &identity, subject_kind).await
}

/// Decides under the email's lock, and a verified domain's lock first as redemption does, so no
/// retirement or link commits between the read and the write.
#[cfg(feature = "enterprise")]
async fn bind_serialized<Q, QF, F, Fut>(
    email: &str,
    cached: bool,
    quiet: Q,
    decide: F,
) -> anyhow::Result<()>
where
    Q: FnOnce() -> QF,
    QF: std::future::Future<Output = bool>,
    F: Fn(Locks) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    use db::sso_lock::{LockKey, serialized};

    // With no binding cached, the cached pass could only find that the sign-in creates one.
    if cached {
        let first = serialized(&[LockKey::Email(email)], decide(Locks::Email)).await;
        if !first.as_ref().is_err_and(|e| e.is::<CreatesBinding>()) {
            return first;
        }
    }
    // A domain without authority has nothing to race, so its sign-ins never queue on one lock.
    if quiet().await {
        let written = serialized(&[LockKey::Email(email)], decide(Locks::Quiet)).await;
        if !written.as_ref().is_err_and(|e| e.is::<DomainGained>()) {
            return written;
        }
    }
    let domain = db::sso_lock::email_domain(email);
    let mut keys = vec![LockKey::Email(email)];
    keys.extend(domain.as_deref().map(LockKey::Domain));
    serialized(&keys, decide(Locks::DomainAndEmail)).await
}

#[cfg(feature = "enterprise")]
async fn decide_and_bind(sign_in: &SignIn<'_>, locks: Locks) -> anyhow::Result<()> {
    use db::sso_binding::WriteOutcome;

    use super::sso_identity::log_refusal;

    let SignIn {
        email,
        subject,
        iat,
        sign_up,
        entry,
        path,
    } = *sign_in;
    if subject.is_some_and(is_exchange) {
        return Ok(());
    }
    let sign_up_id = sign_up.map(|claim| claim.id);
    let email = db::sso_binding::normalize_email(email);
    let connector = subject.map(|s| s.connector.as_str());
    let refuse = |refusal: SsoRefusal| -> anyhow::Result<()> {
        log_refusal(&email, connector, path, refusal);
        Err(refusal.into())
    };
    let Some(subject) = subject else {
        return refuse(SsoRefusal::NoSubject);
    };
    let (identity, subject_kind) = identity_for(subject, entry, &email);
    let read = match locks {
        Locks::Email => Some(AuthorityRead::Cached),
        Locks::DomainAndEmail => Some(AuthorityRead::Primary),
        // No org verified the domain, so none bound a connector to it: the policy speaks for it.
        Locks::Quiet => None,
    };
    let domain = match read {
        Some(read) => match domain_authority_of(&email, &subject.connector, read).await {
            Ok(domain) => domain,
            Err(_) => return refuse(SsoRefusal::BindingStoreFailed),
        },
        None => DomainAuthority::Policy,
    };
    let (current, revision, pair, row, password_row) =
        match read_login_facts(&email, &identity).await {
            Ok(read) => read,
            Err(e) => {
                log::error!("[SSO] reading the bindings of {email} failed: {e}");
                return refuse(SsoRefusal::BindingStoreFailed);
            }
        };
    let created_at = row.as_ref().map(|row| row.created_at);
    let decided = row.as_ref().map(|row| row.id.clone());
    check_token_age(&email, connector, iat, created_at, || false, path)?;
    let email_state = email_facts(config::meta::sso::email_links_blocked(), row.is_some());
    let invite = sign_up.and_then(|claim| claim.invite);
    let invite_proven = match invite {
        Some(carried) if email_state.reads_invite => invite_proves(carried, &email).await,
        _ => false,
    };
    let facts = LoginFacts {
        email: &email,
        identity: &identity,
        subject_kind,
        entry,
        current: &current,
        pair: pair.as_ref().map(|(b, rev)| (b, *rev)),
        account_id: row.as_ref().map(|row| row.id.as_str()),
        sign_up_id,
        sign_up_token: sign_up.map(|claim| claim.token_sha256),
        smtp_enabled: email_state.sending,
        smtp_configured: email_state.configured,
        domain: &domain,
        password_row,
        invite_proven,
    };
    let trusted = db::sso_binding::cache_ready();
    let (binding, pair_revision, confirms_remap) =
        match decide_under(&facts, locks, config::utils::time::now_micros(), trusted)? {
            LoginAction::Accept => return Ok(()),
            LoginAction::Rewrite { old, binding } => {
                return rewrite_subject_form(&email, &old, &binding, decided.as_deref(), path)
                    .await;
            }
            LoginAction::Settle { retire } if retire.contains(&identity) => {
                return retire_unsettled(&email, &identity, &domain, path).await;
            }
            LoginAction::Settle { retire } => return settle_conflict(&email, &retire, path).await,
            LoginAction::Write {
                binding,
                revision,
                confirms_remap,
            } => (binding, revision, confirms_remap),
            LoginAction::Link => {
                log_refusal(&email, connector, path, SsoRefusal::LinkPending);
                // A link proves the email for one users row; with none there is nothing to link.
                let Some(row) = row else {
                    return Err(SsoRefusal::LinkPending.into());
                };
                return Err(LinkRequired {
                    email,
                    identity,
                    subject_kind,
                    account_id: row.id,
                    sign_up: false,
                }
                .into());
            }
            LoginAction::ConfirmSignUp => {
                log_refusal(&email, connector, path, SsoRefusal::LinkPending);
                let Some(id) = sign_up_id else {
                    return Err(SsoRefusal::LinkPending.into());
                };
                return Err(LinkRequired {
                    email,
                    identity,
                    subject_kind,
                    account_id: id.to_string(),
                    sign_up: true,
                }
                .into());
            }
            LoginAction::Refuse(refusal) => {
                log_refusal(&email, connector, path, refusal);
                let refused = anyhow::Error::from(refusal);
                return Err(match binding_conflict(&facts, refusal) {
                    Some(conflict) => {
                        log::warn!("[SSO] sign-in conflict: {}", conflict.audit_detail());
                        refused.context(conflict)
                    }
                    None => refused,
                });
            }
        };
    // A retry would judge this identity against a re-created row, so any change refuses; the user
    // signs in again.
    match row_unchanged(&email, decided.as_deref()).await {
        Ok(true) => {}
        Ok(false) => {
            log::warn!("[SSO] the account of {email} was re-created during sign-in; refused");
            log_refusal(&email, connector, path, SsoRefusal::AccountChanged);
            return Err(SsoRefusal::AccountChanged.into());
        }
        Err(e) => {
            log::error!("[SSO] re-reading the account of {email} failed: {e}");
            return refuse(SsoRefusal::BindingStoreFailed);
        }
    }
    let write = DecidedWrite {
        binding: *binding,
        pair_revision,
        guard: db::sso_binding::EmailGuard::Seen(revision),
        confirms_remap,
        decided: domain,
    };
    let written = match locks {
        Locks::Quiet => commit_held(write, true, || domain_unverified(&email), store_step).await,
        // A replicated org-settings apply takes no domain lock, so the lease alone is not enough.
        _ => {
            let (decided, written) = (write.decided.clone(), write.binding.clone());
            let reread = || {
                let (email, decided, written) = (&email, &decided, &written);
                async move {
                    db::sso_lock::fence().await?;
                    let connector = &written.identity.connector_id;
                    let now = domain_authority_of(email, connector, AuthorityRead::Primary).await?;
                    Ok(lost_domain(written, decided, &now).is_none())
                }
            };
            commit_held(write, false, reread, store_step).await
        }
    };
    match written {
        Ok(WriteOutcome::Written) => Ok(()),
        Ok(WriteOutcome::Changed) => {
            log::warn!("[SSO] the bindings of {email} changed during sign-in; refused");
            log_refusal(&email, connector, path, SsoRefusal::AccountChanged);
            Err(SsoRefusal::AccountChanged.into())
        }
        Err(e) if e.is::<DomainGained>() || e.is::<Unsettled>() => Err(e),
        Err(e) => {
            log::error!("[SSO] writing the binding of {email} failed: {e}");
            refuse(SsoRefusal::BindingStoreFailed)
        }
    }
}

/// Writes and settles a decided pair while `held` says its domain kept its authority; a quiet pass
/// writes it provisional first, so a crash leaves a pair requests refuse and the sweeper deletes.
#[cfg(feature = "enterprise")]
async fn commit_held<H, HF, S, SF>(
    write: DecidedWrite,
    quiet: bool,
    held: H,
    store: S,
) -> anyhow::Result<db::sso_binding::WriteOutcome>
where
    H: Fn() -> HF,
    HF: std::future::Future<Output = anyhow::Result<bool>>,
    S: Fn(Step, DecidedWrite) -> SF,
    SF: std::future::Future<Output = anyhow::Result<db::sso_binding::WriteOutcome>>,
{
    use db::sso_binding::{WriteOutcome, commit, commit_confirming_remap};

    let binding = &write.binding;
    // A seeded pair is bound whatever the domain says, so it is written settled at once.
    if binding.bind_method == BindMethod::Seed {
        let (revision, guard) = (write.pair_revision, write.guard);
        return if write.confirms_remap {
            commit_confirming_remap(binding, revision, guard).await
        } else {
            commit(binding, revision, guard).await
        };
    }
    if quiet && !held().await? {
        return Err(DomainGained.into());
    }
    let staged = DecidedWrite {
        binding: Binding {
            state: BindingState::Provisional,
            ..binding.clone()
        },
        ..write.clone()
    };
    let first = if quiet { &staged } else { &write };
    match store(Step::Commit, first.clone()).await {
        Ok(WriteOutcome::Written) => {}
        Ok(changed) => return Ok(changed),
        // The outcome is unknown: a provisional pair is swept, a bound one is held back.
        Err(e) => return Err(held_back(&store, &write, e).await),
    }
    if quiet {
        if !kept(&held, binding).await {
            return Err(unsettled(&staged));
        }
        match store(Step::Promote, staged.clone()).await {
            Ok(WriteOutcome::Written) => {}
            Ok(_) => anyhow::bail!("the new binding of {} was swept or retired", binding.email),
            Err(e) => return Err(held_back(&store, &write, e).await),
        }
    }
    // Rechecked after the bound write too, so a verification landing during the write is seen.
    if !kept(&held, binding).await {
        let lost = anyhow::anyhow!("the domain of {} changed during sign-in", binding.email);
        if !hold_back(&store, &write).await {
            return Err(lost);
        }
        return Err(unsettled(&staged));
    }
    match store(Step::Settle, write.clone()).await {
        Ok(WriteOutcome::Written) => Ok(WriteOutcome::Written),
        Ok(_) => anyhow::bail!(
            "the new binding of {} changed before it settled",
            binding.email
        ),
        Err(e) => Err(held_back(&store, &write, e).await),
    }
}

/// Settles a pair held back during its write, under the domain's lock: bound when the re-read
/// still allows it, retired when another connector won the domain, else left provisional.
#[cfg(feature = "enterprise")]
async fn settle_written<R, RF>(unsettled: &Unsettled, path: &str, reread: R) -> anyhow::Result<()>
where
    R: FnOnce() -> RF,
    RF: std::future::Future<Output = anyhow::Result<DomainAuthority>>,
{
    use db::sso_lock::{LockKey, serialized};

    let Unsettled { binding, decided } = unsettled;
    let email = binding.email.as_str();
    let domain = db::sso_lock::email_domain(email);
    let mut keys = vec![LockKey::Email(email)];
    keys.extend(domain.as_deref().map(LockKey::Domain));
    let settled = serialized(&keys, settle_new_pair(binding, decided, reread)).await;
    let refusal = match settled {
        Ok(None) => return Ok(()),
        Ok(Some(refusal)) => refusal,
        Err(e) => {
            log::error!("[SSO] settling the new binding of {email} failed, it is held back: {e}");
            // A promote may have landed before its history failed; no unproven pair stays bound.
            let write = DecidedWrite {
                binding: Binding {
                    state: BindingState::Bound,
                    ..binding.as_ref().clone()
                },
                pair_revision: None,
                guard: db::sso_binding::EmailGuard::Latest,
                confirms_remap: false,
                decided: decided.clone(),
            };
            hold_back(&store_step, &write).await;
            SsoRefusal::BindingStoreFailed
        }
    };
    let connector = Some(binding.identity.connector_id.as_str());
    super::sso_identity::log_refusal(email, connector, path, refusal);
    Err(refusal.into())
}

/// The binding store's side of each [`Step`].
#[cfg(feature = "enterprise")]
async fn store_step(
    step: Step,
    write: DecidedWrite,
) -> anyhow::Result<db::sso_binding::WriteOutcome> {
    use db::sso_binding::{
        WriteOutcome, commit_unsettled, demote, note_settled, promote_unsettled,
    };

    let DecidedWrite {
        binding,
        pair_revision,
        guard,
        confirms_remap,
        ..
    } = write;
    let done = match step {
        Step::Commit => {
            return commit_unsettled(&binding, pair_revision, guard, confirms_remap).await;
        }
        Step::Promote => promote_unsettled(&binding).await?,
        Step::Demote => demote(&binding).await?,
        Step::Settle => note_settled(&binding).await?,
    };
    Ok(if done {
        WriteOutcome::Written
    } else {
        WriteOutcome::Changed
    })
}

/// Holds a bound write back as provisional, trying twice; false when both attempts failed, which
/// leaves it bound with no history, so the next sign-in through it settles it again.
#[cfg(feature = "enterprise")]
async fn hold_back<S, SF>(store: &S, write: &DecidedWrite) -> bool
where
    S: Fn(Step, DecidedWrite) -> SF,
    SF: std::future::Future<Output = anyhow::Result<db::sso_binding::WriteOutcome>>,
{
    let email = &write.binding.email;
    for attempt in 1..=2 {
        match store(Step::Demote, write.clone()).await {
            Ok(_) => return true,
            Err(e) => {
                log::error!("[SSO] holding back the new binding of {email} failed ({attempt}): {e}")
            }
        }
    }
    false
}

/// [`hold_back`] after a failed write step, handing back that step's error.
#[cfg(feature = "enterprise")]
async fn held_back<S, SF>(store: &S, write: &DecidedWrite, e: anyhow::Error) -> anyhow::Error
where
    S: Fn(Step, DecidedWrite) -> SF,
    SF: std::future::Future<Output = anyhow::Result<db::sso_binding::WriteOutcome>>,
{
    log::error!(
        "[SSO] writing the binding of {} failed: {e}",
        write.binding.email
    );
    hold_back(store, write).await;
    e
}

/// Whether `held` still says the domain kept its authority; a failed read says it did not.
#[cfg(feature = "enterprise")]
async fn kept<H, HF>(held: &H, binding: &Binding) -> bool
where
    H: Fn() -> HF,
    HF: std::future::Future<Output = anyhow::Result<bool>>,
{
    held().await.unwrap_or_else(|e| {
        log::error!(
            "[SSO] re-checking the domain of {} failed: {e}",
            binding.email
        );
        false
    })
}

#[cfg(feature = "enterprise")]
fn unsettled(staged: &DecidedWrite) -> anyhow::Error {
    Unsettled {
        binding: Box::new(staged.binding.clone()),
        decided: staged.decided.clone(),
    }
    .into()
}

/// Moves a binding to the subject form the connector's policy entry names, under the locks the
/// sign-in holds; a row re-created or a pair taken meanwhile refuses.
#[cfg(feature = "enterprise")]
async fn rewrite_subject_form(
    email: &str,
    old: &Binding,
    binding: &Binding,
    decided: Option<&str>,
    path: &str,
) -> anyhow::Result<()> {
    use super::sso_identity::log_refusal;

    let connector = Some(binding.identity.connector_id.as_str());
    let moved = match row_unchanged(email, decided).await {
        Ok(true) => db::sso_binding::move_pair(old, binding).await,
        Ok(false) => Ok(false),
        Err(e) => Err(e),
    };
    match moved {
        Ok(true) => {
            let detail = format!(
                "sso binding of {email} through {} moved to the {:?} subject the connector policy names",
                binding.identity.connector_id, binding.subject_kind
            );
            log::info!("[SSO] {detail}");
            audit_sign_in_change(email, path, detail).await;
            Ok(())
        }
        Ok(false) => {
            log_refusal(email, connector, path, SsoRefusal::AccountChanged);
            Err(SsoRefusal::AccountChanged.into())
        }
        Err(e) => {
            log::error!("[SSO] moving the binding of {email} to its new subject failed: {e}");
            log_refusal(email, connector, path, SsoRefusal::BindingStoreFailed);
            Err(SsoRefusal::BindingStoreFailed.into())
        }
    }
}

/// A decision that writes or retires is made from the primary's domain authority, never from this
/// node's cache: under the domain's lock too, or at a domain the primary says no org verified.
#[cfg(feature = "enterprise")]
fn decide_under(
    facts: &LoginFacts<'_>,
    locks: Locks,
    now: i64,
    trusted: bool,
) -> anyhow::Result<LoginAction> {
    let action = decide_login(facts, now);
    let writes = matches!(
        action,
        LoginAction::Write { .. } | LoginAction::Rewrite { .. } | LoginAction::Settle { .. }
    );
    if writes && locks == Locks::Email {
        return Err(CreatesBinding.into());
    }
    // An untrusted node may have missed a retirement, so it writes no binding.
    if writes && !trusted {
        return Err(SsoRefusal::BindingStoreFailed.into());
    }
    Ok(action)
}

/// Retires a pair its sign-in never settled at a domain another connector won since, and refuses.
#[cfg(feature = "enterprise")]
async fn retire_unsettled(
    email: &str,
    identity: &Identity,
    domain: &DomainAuthority,
    path: &str,
) -> anyhow::Result<()> {
    use super::sso_identity::log_refusal;

    let refusal = match domain {
        DomainAuthority::Disputed => SsoRefusal::DomainDisputed,
        _ => SsoRefusal::ForeignDomain,
    };
    let connector = Some(identity.connector_id.as_str());
    if let Err(e) = db::sso_binding::retire_pairs(email, std::slice::from_ref(identity)).await {
        log::error!("[SSO] retiring the unsettled method of {email} failed: {e}");
        log_refusal(email, connector, path, SsoRefusal::BindingStoreFailed);
        return Err(SsoRefusal::BindingStoreFailed.into());
    }
    log::warn!(
        "[SSO] {email}: {} never settled its new sign-in method and the domain went to another connector; it is retired",
        identity.connector_id
    );
    log_refusal(email, connector, path, refusal);
    Err(refusal.into())
}

/// Retires the identities that lost a first-sighting conflict to the domain's bound connector.
#[cfg(feature = "enterprise")]
async fn settle_conflict(email: &str, retire: &[Identity], path: &str) -> anyhow::Result<()> {
    use super::sso_identity::log_refusal;

    if let Err(e) = db::sso_binding::retire_pairs(email, retire).await {
        log::error!(
            "[SSO] retiring the methods {email} lost to its domain's connector failed: {e}"
        );
        log_refusal(email, None, path, SsoRefusal::BindingStoreFailed);
        return Err(SsoRefusal::BindingStoreFailed.into());
    }
    let lost: Vec<&str> = retire.iter().map(|i| i.connector_id.as_str()).collect();
    let detail = format!(
        "sso first sign-ins of {email} raced across regions; the domain's bound connector kept it and retired {}",
        lost.join(", ")
    );
    log::warn!("[SSO] {detail}");
    audit_sign_in_change(email, path, detail).await;
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn audit_sign_in_change(email: &str, path: &str, detail: String) {
    use o2_enterprise::enterprise::common::auditor::{AuditMessage, Protocol, ResponseMeta};

    audit::audit(AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: email.to_string(),
        org_id: config::META_ORG_ID.to_string(),
        _timestamp: config::utils::time::now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "GET".to_string(),
            http_path: path.to_string(),
            http_body: String::new(),
            http_query_params: String::new(),
            http_response_code: 200,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        mobile: None,
        fleet_id: None,
        target: Some(detail),
        v2: Default::default(),
    })
    .await;
}

/// The user row's id and `created_at`, read first so the rest is judged against it, then the
/// email's bindings with its key's revision and the pair's record.
#[cfg(feature = "enterprise")]
async fn read_login_facts(
    email: &str,
    identity: &Identity,
) -> anyhow::Result<(
    CachedBindings,
    Option<u64>,
    Option<(Binding, u64)>,
    Option<infra::table::users::UserRow>,
    bool,
)> {
    let (row, user_type) = infra::table::users::find_typed_row_primary(email)
        .await?
        .unzip();
    let password_row = user_type.is_some_and(|user_type| !user_type.is_external());
    let (current, revision, pair) =
        db::sso_binding::load_sign_in(email, identity, row.clone()).await?;
    Ok((current, revision, pair, row, password_row))
}

/// Whether the email's users row id is still `decided`, re-read just before a binding write.
#[cfg(feature = "enterprise")]
async fn row_unchanged(email: &str, decided: Option<&str>) -> anyhow::Result<bool> {
    let primary = infra::db::get_orm_client_rw().await;
    Ok(infra::table::users::get_id_by_email_with(primary, email)
        .await?
        .as_deref()
        == decided)
}

/// The users row `created_at` the token checks judge against: the users cache's, else, when an
/// `account` exists, the row read from the table so the two caches cannot disagree silently.
#[cfg(feature = "enterprise")]
async fn account_created_at(
    email: &str,
    connector: Option<&str>,
    account: bool,
    path: &str,
) -> Result<Option<i64>, SsoRefusal> {
    use super::sso_identity::log_refusal;

    if let Some(created_at) = cached_created_at(email) {
        return Ok(Some(created_at));
    }
    if !account {
        return Ok(None);
    }
    let read = infra::table::users::find_row(&db::sso_binding::normalize_email(email))
        .await
        .map(|row| row.map(|row| row.created_at))
        .map_err(anyhow::Error::from);
    if let Err(e) = &read {
        log::error!("[SSO] reading the account of {email} failed: {e}");
    }
    let resolved = missed_row_created_at(read);
    if let Err(refusal) = resolved {
        log_refusal(email, connector, path, refusal);
    }
    resolved
}

#[cfg(feature = "enterprise")]
fn check_token_age(
    email: &str,
    connector: Option<&str>,
    iat: Option<i64>,
    created_at: Option<i64>,
    created: impl Fn() -> bool,
    path: &str,
) -> Result<(), SsoRefusal> {
    issued_for_account(iat, created_at, created)
        .inspect_err(|refusal| super::sso_identity::log_refusal(email, connector, path, *refusal))
}

/// This node's bindings of the email's current users row, as its binding cache last read both;
/// none without a row.
#[cfg(feature = "enterprise")]
fn account_bindings(email: &str) -> CachedBindings {
    of_current_account(db::sso_binding::cached(email).unwrap_or_default())
}

#[cfg(feature = "enterprise")]
fn of_current_account(held: CachedBindings) -> CachedBindings {
    match held.account_id.clone() {
        Some(id) => for_account(held, &id),
        None => CachedBindings {
            bindings: Vec::new(),
            ..held
        },
    }
}

#[cfg(feature = "enterprise")]
fn has_cached_binding(email: &str) -> bool {
    db::sso_binding::cached(email).is_some_and(|cached| !cached.bindings.is_empty())
}

#[cfg(feature = "enterprise")]
fn cached_created_at(email: &str) -> Option<i64> {
    common::infra::config::USERS
        .get(&db::sso_binding::normalize_email(email))
        .map(|user| user.created_at)
}

/// Whether the primary says no org verified the email's domain, so no connector is bound to it;
/// only a verification changes that, and a sign-in re-reads it around its write.
#[cfg(feature = "enterprise")]
#[cfg_attr(not(feature = "cloud"), allow(clippy::unused_async))]
async fn domain_unverified(email: &str) -> anyhow::Result<bool> {
    #[cfg(feature = "cloud")]
    {
        let Some(domain) = db::sso_lock::email_domain(email) else {
            return Ok(true);
        };
        let org = infra::table::org_domain_ownership::get_verified_org_for_domain_primary(&domain)
            .await?;
        Ok(org.is_none())
    }
    #[cfg(not(feature = "cloud"))]
    {
        // Only Cloud orgs verify domains, so a domain's authority never changes here.
        let _ = email;
        Ok(true)
    }
}

#[cfg(feature = "cloud")]
async fn bound_domain_connector(
    domain: &str,
    read: AuthorityRead,
) -> anyhow::Result<Option<String>> {
    use openobserve_core::org_domain_ownership::get_cached_org_for_domain;

    let owner = get_cached_org_for_domain(domain).await;
    owner_bound_connector(domain, owner, read, |org_id, read| async move {
        let settings = match read {
            AuthorityRead::Cached => db::organization::get_org_setting(&org_id).await?,
            AuthorityRead::Primary => db::organization::read_org_setting_primary(&org_id).await?,
        };
        Ok(settings.sso_domain_connectors)
    })
    .await
}

#[cfg(feature = "enterprise")]
fn is_exchange(subject: &DexSubject) -> bool {
    let exchange = &o2_dex::config::get_config().token_exchange_connector_id;
    !exchange.is_empty() && subject.connector == *exchange
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMAIL: &str = "a@corp.io";

    #[tokio::test]
    async fn both_domain_reads_take_the_owner_domain_join_uses() {
        let bound = |connector: &str| {
            vec![SsoDomainConnector {
                domain: "Corp.IO".into(),
                connector_id: connector.into(),
            }]
        };
        // A transfer: a and b are both Verified and the node cache names a.
        for (name, cached, expected) in [
            ("the cached owner's connector", Some("a"), Some("google")),
            ("no owner in the cache", None, None),
        ] {
            let mut asked = Vec::new();
            for read in [AuthorityRead::Cached, AuthorityRead::Primary] {
                let settings_of = |org: String, _| {
                    asked.push(org.clone());
                    let connectors = match org.as_str() {
                        "a" => bound("google"),
                        "b" => bound("okta"),
                        _ => Vec::new(),
                    };
                    async move { Ok::<_, anyhow::Error>(connectors) }
                };
                let owner = cached.map(String::from);
                let got = owner_bound_connector("corp.io", owner, read, settings_of).await;
                assert_eq!(got.unwrap().as_deref(), expected, "{name}, {read:?}");
            }
            let owners: Vec<String> = cached
                .iter()
                .flat_map(|o| [o.to_string(), o.to_string()])
                .collect();
            assert_eq!(asked, owners, "{name}: both reads asked the same owner");
        }
    }

    fn identity(connector: &str, subject: &str) -> Identity {
        Identity {
            issuer: format!("dex:x#{connector}"),
            connector_id: connector.to_string(),
            subject: subject.to_string(),
        }
    }

    fn binding(email: &str, id: &Identity, state: BindingState, method: BindMethod) -> Binding {
        Binding {
            identity: id.clone(),
            email: email.to_string(),
            state,
            subject_kind: SubjectKind::Upstream,
            bind_method: method,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: Some("acct".into()),
            created_at: 1,
            updated_at: 1,
        }
    }

    fn policies() -> ConnectorPolicies {
        ConnectorPolicies::parse(
            r#"[
                {"id":"okta","domains":["corp.io"],"link":"domain_proof","immutable_subject":true},
                {"id":"google","link":"email_proof","immutable_subject":true},
                {"id":"github"}
            ]"#,
            "https://dex.x.io/dex",
            "",
        )
        .unwrap()
    }

    #[derive(Debug, PartialEq)]
    enum Want {
        Accept,
        Write(BindingState, BindMethod),
        Link,
        ConfirmSignUp,
        Refuse(SsoRefusal),
        Rewrite(SubjectKind),
        Settle(Vec<String>),
    }

    /// Name, identity, the email's bindings, the pair's record, the row's id, want.
    type Case<'a> = (
        &'a str,
        &'a Identity,
        &'a CachedBindings,
        Option<Binding>,
        Option<&'a str>,
        Want,
    );

    /// Name, outcome, whether the list write fails, the note written, the refusal handed back.
    type NoteCase<'a> = (
        &'a str,
        anyhow::Result<()>,
        bool,
        Option<RefusedNote>,
        Option<SsoRefusal>,
    );

    #[test]
    fn a_sign_in_binds_only_what_it_can_prove() {
        use BindMethod::*;
        use BindingState::*;
        use SsoRefusal::*;

        let policies = policies();
        let (okta, google, github, google2) = (
            identity("okta", "u1"),
            identity("google", "g1"),
            identity("github", "h1"),
            identity("google", "g2"),
        );
        // A settled bound pair left its account's bound history on the email.
        let history = |state| (state == Bound).then(|| "acct".to_string());
        let held = |state, method| CachedBindings {
            bindings: vec![binding(EMAIL, &google, state, method)],
            bound_for: history(state),
            ..Default::default()
        };
        let pending = CachedBindings {
            bindings: vec![Binding {
                remap_from: Some("google".into()),
                ..binding(EMAIL, &identity("github", ""), PendingRemap, Admin)
            }],
            ..Default::default()
        };
        let none = CachedBindings::default();
        let other = binding("b@corp.io", &google, Bound, SignUp);
        let other_retired = binding("b@corp.io", &google, Retired, SignUp);
        let same = |state| binding(EMAIL, &google, state, Sighting);
        let (bound, seeded) = (held(Bound, SignUp), held(Seeded, Seed));
        let never_settled = CachedBindings {
            bound_for: None,
            ..bound.clone()
        };
        let no_id = |binding: Binding| Binding {
            account_id: None,
            ..binding
        };
        let legacy = CachedBindings {
            bindings: vec![no_id(binding(EMAIL, &google, Bound, SignUp))],
            ..Default::default()
        };
        let observed = held(Observed, Sighting);
        let retired = held(Retired, SignUp);
        let provisional = held(Provisional, Sighting);
        let unsettled = Binding {
            updated_at: 9 - db::sso_binding::PROVISIONAL_MAX_AGE.as_micros() as i64,
            ..same(Provisional)
        };
        let swept_late = CachedBindings {
            bindings: vec![unsettled.clone()],
            ..Default::default()
        };
        let retired_all = |row: &str| CachedBindings {
            retired_all_for: Some(row.to_string()),
            ..Default::default()
        };
        let (held_none, deleted_row) = (retired_all("acct"), retired_all("gone"));
        let raced_link = CachedBindings {
            bindings: vec![binding(EMAIL, &google, Bound, Sighting)],
            retired_all_for: Some("acct".into()),
            ..Default::default()
        };
        let email_form = |row: &str| CachedBindings {
            bindings: vec![Binding {
                identity: identity("google", EMAIL),
                subject_kind: SubjectKind::Email,
                account_id: Some(row.into()),
                ..binding(EMAIL, &google, Bound, SignUp)
            }],
            ..Default::default()
        };
        let (email_form, email_form_gone) = (email_form("acct"), email_form("gone"));
        let moved_away = CachedBindings {
            bound_for: Some("acct".into()),
            ..Default::default()
        };
        let half_retired = CachedBindings {
            bindings: vec![
                binding(EMAIL, &google, Retired, SignUp),
                binding(EMAIL, &okta, Bound, SignUp),
            ],
            bound_for: history(Bound),
            ..Default::default()
        };
        let rows = |made: &[(&str, &str)], released: &[&str]| {
            let mut by_region = std::collections::BTreeMap::<String, Vec<String>>::new();
            for (region, row) in made {
                by_region
                    .entry(region.to_string())
                    .or_default()
                    .push(row.to_string());
            }
            let released = released.iter().map(|id| id.to_string()).collect();
            db::sso_binding::RowIds {
                by_region,
                released,
            }
        };
        let keyed = |row: &str, key: &str, region: &str| Binding {
            account_id: Some(row.into()),
            account_key: Some(key.into()),
            row_region: Some(region.into()),
            rows: rows(&[(region, row)], &[]),
            ..binding(EMAIL, &google, Bound, SignUp)
        };
        let of_key = |pair: Binding| CachedBindings {
            bindings: vec![pair],
            account_key: Some("k".into()),
            ..Default::default()
        };
        let settled = |held: CachedBindings| CachedBindings {
            bound_key: held.account_key.clone(),
            ..held
        };
        let elsewhere = settled(of_key(keyed("r1-row", "k", "r1")));
        let locked_elsewhere = CachedBindings {
            retired_all_key: Some("k".into()),
            retired_all_for: Some("r2-row".into()),
            ..elsewhere.clone()
        };
        let (deleted_key, here_other_row) = (
            of_key(keyed("r1-row", "old", "r1")),
            of_key(keyed("gone", "k", "")),
        );
        let first = |id: &Identity, region: &str| Binding {
            identity: id.clone(),
            first: true,
            ..keyed(&format!("{region}-row"), "k", region)
        };
        let raced = CachedBindings {
            bindings: vec![first(&google, ""), first(&okta, "r2")],
            ..of_key(first(&google, ""))
        };
        let first_once = settled(of_key(first(&google, "")));
        // Raced sign-ups of one identity: here beside the sign-up that made the row, and one
        // whose insert lost to another row, here or in r1.
        let raced_here = Binding {
            rows: rows(&[("", "acct"), ("", "-row")], &[]),
            ..first(&google, "")
        };
        let lost = |made: &[(&str, &str)], failed: &str| {
            let pair = Binding {
                rows: rows(made, &[failed]),
                ..first(&google, "")
            };
            (settled(of_key(pair.clone())), pair)
        };
        let raced_here = (settled(of_key(raced_here.clone())), raced_here);
        let (lost_here, linked_here, lost_there) = (
            lost(&[("", "-row"), ("r1", "r1-row")], "-row"),
            lost(&[("", "-row"), ("", "acct"), ("r1", "r1-row")], "-row"),
            lost(&[("", "acct"), ("r1", "r1-row")], "r1-row"),
        );
        let moved_off = Binding {
            moved_to: Some(identity("google", EMAIL).id()),
            ..same(Retired)
        };
        let email_form_locked = CachedBindings {
            retired_all_for: Some("acct".into()),
            ..email_form.clone()
        };
        #[rustfmt::skip]
        let cases: Vec<Case<'_>> = vec![
            ("new user", &google, &none, None, None, Want::Write(Bound, SignUp)),
            ("same pair", &google, &bound, Some(same(Bound)), Some("acct"), Want::Accept),
            ("a pair its sign-in wrote but never settled", &google, &never_settled, Some(same(Bound)), Some("acct"), Want::Write(Bound, Sighting)),
            ("second pair, domain proof", &okta, &bound, None, Some("acct"), Want::Write(Bound, Domain)),
            ("second pair, no proof", &github, &bound, None, Some("acct"), Want::Refuse(BindingMismatch)),
            ("second pair, email proof", &google2, &bound, None, Some("acct"), Want::Link),
            ("an account's first sign-in, email proof", &google, &none, None, Some("acct"), Want::Write(Bound, Sighting)),
            ("an account's first sign-in, no proof", &github, &none, None, Some("acct"), Want::Write(Bound, Sighting)),
            ("pairs moved to another email, a new connector", &github, &moved_away, None, Some("acct"), Want::Refuse(BindingMismatch)),
            ("the connector's subject form changed", &google, &email_form, None, Some("acct"), Want::Rewrite(SubjectKind::Email)),
            ("another connector, an email-form binding", &github, &email_form, None, Some("acct"), Want::Refuse(BindingMismatch)),
            ("the subject form changed for a deleted row", &google, &email_form_gone, None, Some("acct"), Want::Link),
            ("pair bound to another email", &google, &none, Some(other), None, Want::Refuse(PairBoundToOtherUser)),
            ("retired pair", &google, &none, Some(same(Retired)), Some("acct"), Want::Refuse(BindingRetired)),
            ("pair retired for another email", &google, &none, Some(other_retired), None, Want::Refuse(BindingRetired)),
            ("unlisted pair of this email", &google, &none, Some(same(Bound)), Some("acct"), Want::Link),
            ("seeded promotes", &google, &seeded, Some(same(Seeded)), Some("acct"), Want::Write(Bound, Seed)),
            ("observed needs the link", &google, &observed, Some(same(Observed)), Some("acct"), Want::Link),
            ("a provisional pair its sign-in never settled", &google, &provisional, Some(same(Provisional)), Some("acct"), Want::Refuse(BindingStoreFailed)),
            ("another identity while one is provisional", &github, &provisional, None, None, Want::Refuse(BindingMismatch)),
            ("a stale provisional pair, the same identity again", &google, &swept_late, Some(unsettled.clone()), Some("acct"), Want::Write(Bound, Sighting)),
            ("another identity next to a stale provisional one", &github, &swept_late, None, None, Want::Write(Bound, SignUp)),
            ("pending remap, no proof", &github, &pending, None, Some("acct"), Want::Refuse(BindingMismatch)),
            ("pair left by a deleted account, no row", &google, &bound, Some(same(Bound)), None, Want::Write(Bound, SignUp)),
            ("identity left by a deleted account, no row", &github, &bound, None, None, Want::Refuse(BindingMismatch)),
            ("pair made for a deleted row", &google, &bound, Some(same(Bound)), Some("gone"), Want::Link),
            ("binding made for a deleted row", &github, &bound, None, Some("gone"), Want::Refuse(BindingMismatch)),
            ("binding with no row id", &google, &legacy, Some(no_id(same(Bound))), Some("acct"), Want::Link),
            ("every method retired, a new identity", &google2, &retired, None, Some("acct"), Want::Refuse(BindingRetired)),
            ("every method retired, no proof", &github, &retired, None, Some("acct"), Want::Refuse(BindingRetired)),
            ("every method retired, domain proof", &okta, &retired, None, Some("acct"), Want::Refuse(BindingRetired)),
            ("retire-all of an account that held no method", &github, &held_none, None, Some("acct"), Want::Refuse(BindingRetired)),
            ("retire-all racing a link, the linked pair", &google, &raced_link, Some(same(Bound)), Some("acct"), Want::Refuse(BindingRetired)),
            ("retire-all of a deleted row, the new account's first sign-in", &github, &deleted_row, None, Some("acct"), Want::Write(Bound, Sighting)),
            ("one of two retired, the other", &okta, &half_retired, Some(binding(EMAIL, &okta, Bound, SignUp)), Some("acct"), Want::Accept),
            ("one of two retired, the retired one", &google, &half_retired, Some(same(Retired)), Some("acct"), Want::Refuse(BindingRetired)),
            ("another region's pair of the account", &google, &elsewhere, Some(keyed("r1-row", "k", "r1")), Some("acct"), Want::Accept),
            ("another region's retire-all of the account", &google, &locked_elsewhere, Some(keyed("r1-row", "k", "r1")), Some("acct"), Want::Refuse(BindingRetired)),
            ("another region's pair of a deleted account", &google, &deleted_key, Some(keyed("r1-row", "old", "r1")), Some("acct"), Want::Link),
            ("this region's pair of a deleted row, its tombstone not yet written", &google, &here_other_row, Some(keyed("gone", "k", "")), Some("acct"), Want::Link),
            ("a first sighting another region raced, this identity", &google, &raced, Some(first(&google, "")), Some("-row"), Want::Refuse(BindingMismatch)),
            ("a first sighting another region raced, the other identity", &okta, &raced, Some(first(&okta, "r2")), Some("-row"), Want::Refuse(BindingMismatch)),
            ("the same identity first in both regions", &google, &first_once, Some(first(&google, "")), Some("-row"), Want::Accept),
            ("the same identity first in both regions, a racing sign-up's write here", &google, &raced_here.0, Some(raced_here.1.clone()), Some("acct"), Want::Accept),
            ("the same identity first in both regions, the sign-up here lost its insert", &google, &lost_here.0, Some(lost_here.1.clone()), Some("acct"), Want::Link),
            ("the same identity first in both regions, the sign-up here lost its insert, then the link proved the row", &google, &linked_here.0, Some(linked_here.1.clone()), Some("acct"), Want::Accept),
            ("the same identity first in both regions, the sign-up in r1 lost its insert", &google, &lost_there.0, Some(lost_there.1.clone()), Some("acct"), Want::Accept),
            ("the subject form changed back after a move", &google, &email_form, Some(moved_off.clone()), Some("acct"), Want::Rewrite(SubjectKind::Email)),
            ("the subject form changed back, every method retired", &google, &email_form_locked, Some(moved_off.clone()), Some("acct"), Want::Refuse(BindingRetired)),
            ("the subject form changed back to an admin-retired pair", &google, &email_form, Some(same(Retired)), Some("acct"), Want::Refuse(BindingRetired)),
        ];
        for (name, id, current, pair, account, want) in cases {
            let facts = LoginFacts {
                email: EMAIL,
                identity: id,
                subject_kind: SubjectKind::Upstream,
                entry: policies.get(&id.connector_id),
                current,
                pair: pair.as_ref().map(|b| (b, 7)),
                account_id: account,
                sign_up_id: Some("signup"),
                sign_up_token: Some("h"),
                smtp_enabled: false,
                smtp_configured: false,
                password_row: false,
                invite_proven: false,
                domain: &DomainAuthority::Policy,
            };
            let got = match decide_login(&facts, 9) {
                LoginAction::Accept => Want::Accept,
                LoginAction::Write {
                    binding, revision, ..
                } => {
                    assert_eq!(revision, pair.as_ref().map(|_| 7), "{name}: revision");
                    let made_for = binding.account_id.as_deref();
                    assert_eq!(
                        made_for,
                        Some(account.unwrap_or("signup")),
                        "{name}: its row"
                    );
                    assert_eq!(
                        binding.sign_up_token.as_deref(),
                        account.is_none().then_some("h"),
                        "{name}: its creating token"
                    );
                    Want::Write(binding.state, binding.bind_method)
                }
                LoginAction::Link => Want::Link,
                LoginAction::ConfirmSignUp => Want::ConfirmSignUp,
                LoginAction::Refuse(refusal) => Want::Refuse(refusal),
                LoginAction::Rewrite { old, binding } => {
                    assert_eq!(old.identity.connector_id, binding.identity.connector_id);
                    assert_eq!(binding.account_id.as_deref(), account, "{name}: its row");
                    Want::Rewrite(old.subject_kind)
                }
                LoginAction::Settle { retire } => {
                    Want::Settle(retire.into_iter().map(|i| i.connector_id).collect())
                }
            };
            assert_eq!(got, want, "{name}");
        }
        // With SMTP a first sign-up waits for the emailed code unless its invitation email or a
        // code it redeemed proved the email; a domain's bound connector is in the next table.
        let redeemed = no_id(binding(EMAIL, &google, Provisional, Link));
        let max_age = i64::try_from(db::sso_binding::PROVISIONAL_MAX_AGE.as_micros()).unwrap();
        let expired = Binding {
            updated_at: 9 - max_age,
            ..redeemed.clone()
        };
        let expired_held = CachedBindings {
            bindings: vec![expired.clone()],
            ..Default::default()
        };
        let redeemed_held = CachedBindings {
            bindings: vec![redeemed.clone()],
            ..Default::default()
        };
        let (unsettled, linked) = (held(Provisional, Link), held(Bound, Link));
        // (configured, sending): a failed send pauses codes but leaves SMTP configured.
        let (off, paused, on) = ((false, false), (true, false), (true, true));
        #[rustfmt::skip]
        let sign_ups = [
            ("a first sign-up, no SMTP", &none, None, off, false, Want::Write(Bound, SignUp)),
            ("a first sign-up waits for the emailed code", &none, None, on, false, Want::ConfirmSignUp),
            ("a first sign-up while a failed send pauses codes still waits for one", &none, None, paused, false, Want::ConfirmSignUp),
            ("a first sign-up from its invitation email", &none, None, on, true, Want::Write(Bound, SignUp)),
            ("an invitation email still proves the sign-up while codes are paused", &none, None, paused, true, Want::Write(Bound, SignUp)),
            ("the sign-in after its sign-up code was redeemed", &redeemed_held, Some(redeemed.clone()), on, false, Want::Write(Bound, SignUp)),
            ("a redeemed sign-up code still counts while codes are paused", &redeemed_held, Some(redeemed), paused, false, Want::Write(Bound, SignUp)),
            ("a sign-up code redeemed too long ago proves nothing", &expired_held, Some(expired), on, false, Want::ConfirmSignUp),
            ("a pair left by a deleted account proves nothing", &bound, Some(same(Bound)), on, false, Want::ConfirmSignUp),
            ("a deleted account's linked pair proves nothing", &linked, Some(binding(EMAIL, &google, Bound, Link)), on, false, Want::ConfirmSignUp),
            ("a deleted account's unsettled link proves nothing", &unsettled, Some(binding(EMAIL, &google, Provisional, Link)), on, false, Want::ConfirmSignUp),
        ];
        for (name, current, pair, (configured, smtp), invite, want) in sign_ups {
            let facts = LoginFacts {
                email: EMAIL,
                identity: &google,
                subject_kind: SubjectKind::Upstream,
                entry: policies.get("google"),
                current,
                pair: pair.as_ref().map(|b| (b, 7)),
                account_id: None,
                sign_up_id: Some("signup"),
                sign_up_token: Some("h"),
                smtp_enabled: smtp,
                smtp_configured: configured,
                password_row: false,
                invite_proven: invite,
                domain: &DomainAuthority::Policy,
            };
            let got = match decide_login(&facts, 9) {
                LoginAction::Write { binding, .. } => {
                    assert_eq!(binding.account_id.as_deref(), Some("signup"), "{name}");
                    Want::Write(binding.state, binding.bind_method)
                }
                LoginAction::ConfirmSignUp => Want::ConfirmSignUp,
                other => panic!("{name}: {other:?}"),
            };
            assert_eq!(got, want, "{name}");
        }
        let (failing, off) = (
            Some(config::meta::sso::EmailLinkBlocker::Failing),
            Some(config::meta::sso::EmailLinkBlocker::Off),
        );
        #[rustfmt::skip]
        let email_states = [
            ("codes go out", None, false, (true, true, true)),
            ("a failed send pauses codes, the invitation is still read", failing, false, (false, true, true)),
            ("SMTP is not set up", off, false, (false, false, true)),
            ("an existing account reads no invitation", None, true, (true, true, false)),
        ];
        for (name, blocker, has_row, (sending, configured, reads_invite)) in email_states {
            let want = EmailFacts {
                sending,
                configured,
                reads_invite,
            };
            assert_eq!(email_facts(blocker, has_row), want, "{name}");
        }
        let conflict = LoginFacts {
            email: EMAIL,
            identity: &github,
            subject_kind: SubjectKind::Upstream,
            entry: policies.get("github"),
            current: &bound,
            pair: None,
            account_id: Some("acct"),
            sign_up_id: None,
            sign_up_token: None,
            smtp_enabled: false,
            smtp_configured: false,
            password_row: false,
            invite_proven: false,
            domain: &DomainAuthority::Policy,
        };
        assert_eq!(
            binding_conflict(&conflict, BindingMismatch),
            Some(BindingConflict {
                email: EMAIL.to_string(),
                refusal: BindingMismatch,
                connector_id: "github".to_string(),
                issuer: "dex:x#github".to_string(),
                bound_connectors: vec!["google".to_string()],
            }),
            "a sign-in from another identity is audited with both connectors"
        );
        assert_eq!(binding_conflict(&conflict, BindingRetired), None);
        let (corp, ldap) = (identity("corp", "c1"), identity("ldap", "l1"));
        let owners = ConnectorPolicies::parse(
            r#"[
                {"id":"okta","domains":["corp.io"],"link":"domain_proof","immutable_subject":true},
                {"id":"ldap","domains":["corp.io"],"link":"never","immutable_subject":true},
                {"id":"google","link":"email_proof","immutable_subject":true},
                {"id":"github"}
            ]"#,
            "https://dex.x.io/dex",
            "",
        )
        .unwrap();
        let okta_bound = CachedBindings {
            bindings: vec![binding(EMAIL, &okta, Bound, SignUp)],
            bound_for: history(Bound),
            ..Default::default()
        };
        let okta_pair = binding(EMAIL, &okta, Bound, SignUp);
        #[rustfmt::skip]
        let domain_cases = [
            ("verified domain, its bound connector links", &corp, &bound, None, Some("acct"), Some("corp"), Want::Write(Bound, Domain)),
            ("verified domain, its bound connector signs up", &corp, &none, None, None, Some("corp"), Want::Write(Bound, Domain)),
            ("verified domain, another connector may not link even by email", &google2, &bound, None, Some("acct"), Some("corp"), Want::Refuse(ForeignDomain)),
            ("verified domain, another connector may not sign up", &google, &none, None, None, Some("corp"), Want::Refuse(ForeignDomain)),
            ("verified domain, another connector's binding keeps working", &google, &bound, Some(same(Bound)), Some("acct"), Some("corp"), Want::Accept),
            ("verified domain, another connector's binding never settled", &google, &never_settled, Some(same(Bound)), Some("acct"), Some("corp"), Want::Settle(vec!["google".into()])),
            ("unverified domain, unchanged", &google2, &bound, None, Some("acct"), None, Want::Link),
            ("policy names the domain for another connector, that one may not link", &okta, &bound, None, Some("acct"), Some("corp"), Want::Refuse(DomainDisputed)),
            ("policy names the domain for another connector, its existing binding keeps signing in", &okta, &okta_bound, Some(okta_pair), Some("acct"), Some("corp"), Want::Accept),
            ("policy names the domain for the bound connector, another named one is refused", &okta, &bound, None, Some("acct"), Some("ldap"), Want::Refuse(DomainDisputed)),
            ("policy names the domain for the bound connector, an unnamed one may not link", &google2, &bound, None, Some("acct"), Some("ldap"), Want::Refuse(ForeignDomain)),
            ("policy names the domain for the bound connector, an unnamed one may not sign up", &github, &none, None, None, Some("ldap"), Want::Refuse(ForeignDomain)),
            ("the bound connector links whatever its policy link mode", &ldap, &bound, None, Some("acct"), Some("ldap"), Want::Write(Bound, Domain)),
            ("the subject form changed at a domain bound to another connector", &google, &email_form, None, Some("acct"), Some("corp"), Want::Rewrite(SubjectKind::Email)),
            ("another connector, an email-form binding, a domain bound elsewhere", &github, &email_form, None, Some("acct"), Some("corp"), Want::Refuse(ForeignDomain)),
            ("first sightings raced, no bound connector", &google, &raced, Some(first(&google, "")), Some("-row"), None, Want::Link),
            ("first sightings raced, the bound connector wins", &okta, &raced, Some(first(&okta, "r2")), Some("-row"), Some("okta"), Want::Settle(vec!["google".into()])),
            ("first sightings raced, another connector loses", &google, &raced, Some(first(&google, "")), Some("-row"), Some("okta"), Want::Refuse(ForeignDomain)),
        ];
        for (name, id, current, pair, account, bound_to, want) in domain_cases {
            let domain = domain_authority(&owners, "corp.io", bound_to, &id.connector_id);
            let facts = LoginFacts {
                email: EMAIL,
                identity: id,
                subject_kind: SubjectKind::Upstream,
                entry: owners.get(&id.connector_id),
                current,
                pair: pair.as_ref().map(|b| (b, 7)),
                account_id: account,
                sign_up_id: Some("signup"),
                sign_up_token: Some("h"),
                smtp_enabled: true,
                smtp_configured: true,
                password_row: false,
                invite_proven: false,
                domain: &domain,
            };
            let got = match decide_login(&facts, 9) {
                LoginAction::Accept => Want::Accept,
                LoginAction::Write { binding, .. } => {
                    Want::Write(binding.state, binding.bind_method)
                }
                LoginAction::Link => Want::Link,
                LoginAction::ConfirmSignUp => Want::ConfirmSignUp,
                LoginAction::Refuse(refusal) => Want::Refuse(refusal),
                LoginAction::Rewrite { old, binding } => {
                    assert_eq!(old.identity.connector_id, binding.identity.connector_id);
                    assert_eq!(binding.account_id.as_deref(), account, "{name}: its row");
                    Want::Rewrite(old.subject_kind)
                }
                LoginAction::Settle { retire } => {
                    Want::Settle(retire.into_iter().map(|i| i.connector_id).collect())
                }
            };
            assert_eq!(got, want, "{name}");
            if let (Want::Refuse(ForeignDomain), Some(bound_to)) = (&want, bound_to) {
                let conflict = binding_conflict(&facts, ForeignDomain).unwrap();
                assert!(
                    conflict.bound_connectors.iter().any(|c| c == bound_to),
                    "{name}"
                );
            }
        }
        let owned = |bound: &str| DomainAuthority::Bound(bound.to_string());
        for (name, domain, bound, connector, want) in [
            (
                "no verified owner, or one that failed re-verification",
                "corp.io",
                None,
                "okta",
                DomainAuthority::Policy,
            ),
            (
                "a verified domain the policy does not name",
                "other.io",
                Some("corp"),
                "okta",
                owned("corp"),
            ),
            (
                "the policy names the domain for the bound connector",
                "corp.io",
                Some("okta"),
                "okta",
                owned("okta"),
            ),
            (
                "the policy names the domain for the bound connector, another signs in",
                "corp.io",
                Some("okta"),
                "google",
                owned("okta"),
            ),
            (
                "the policy names the domain for another connector, the bound one signs in",
                "corp.io",
                Some("corp"),
                "corp",
                owned("corp"),
            ),
            (
                "the policy names the domain for another connector, that one signs in",
                "corp.io",
                Some("corp"),
                "okta",
                DomainAuthority::Disputed,
            ),
        ] {
            assert_eq!(
                domain_authority(&owners, domain, bound, connector),
                want,
                "{name}"
            );
        }
        let refresh = LoginFacts {
            email: EMAIL,
            identity: &google,
            subject_kind: SubjectKind::Upstream,
            entry: policies.get("google"),
            current: &none,
            pair: None,
            account_id: None,
            sign_up_id: None,
            sign_up_token: None,
            smtp_enabled: false,
            smtp_configured: false,
            password_row: false,
            invite_proven: false,
            domain: &DomainAuthority::Policy,
        };
        assert_eq!(
            decide_login(&refresh, 9),
            LoginAction::Refuse(SsoRefusal::AccountNotFound),
            "a refresh for a deleted account is refused and binds nothing"
        );
        let subject = DexSubject {
            user_id: "h1".into(),
            connector: "github".into(),
        };
        let (mutable, kind) =
            build_identity("i".into(), &subject, policies.get("github"), "A@corp.io");
        assert_eq!(
            (mutable.subject.as_str(), kind),
            (EMAIL, SubjectKind::Email),
            "mutable"
        );
        let (fixed, kind) = build_identity("i".into(), &subject, policies.get("okta"), EMAIL);
        assert_eq!(
            (fixed.subject.as_str(), kind),
            ("h1", SubjectKind::Upstream),
            "immutable"
        );
    }

    #[tokio::test]
    async fn refused_sign_ins_are_listed_by_reason_and_cleared_on_success() {
        use RefusedNote::*;
        use RefusedReason::*;
        use SsoRefusal::*;

        let refused = |r: SsoRefusal| Err(anyhow::Error::from(r));
        let conflict = BindingConflict {
            email: EMAIL.into(),
            refusal: BindingMismatch,
            connector_id: "github".into(),
            issuer: "dex:x#github".into(),
            bound_connectors: vec!["google".into()],
        };
        let link = LinkRequired {
            email: EMAIL.into(),
            identity: identity("google", "g2"),
            subject_kind: SubjectKind::Upstream,
            account_id: "acct".into(),
            sign_up: false,
        };
        #[rustfmt::skip]
        let cases: Vec<NoteCase<'_>> = vec![
            ("accepted or written clears the entry", Ok(()), false, Some(Forget), None),
            ("a failed clear does not refuse a good sign-in", Ok(()), true, Some(Forget), None),
            ("another identity", refused(BindingMismatch), false, Some(Record(OtherMethod)), Some(BindingMismatch)),
            ("another identity, with its audit context", Err(anyhow::Error::from(BindingMismatch).context(conflict)), false, Some(Record(OtherMethod)), Some(BindingMismatch)),
            ("a connector the domain does not use", refused(ForeignDomain), false, Some(Record(DomainMethod)), Some(ForeignDomain)),
            ("a connector the domain rule disputes", refused(DomainDisputed), false, Some(Record(DomainMethod)), Some(DomainDisputed)),
            ("a retired method", refused(BindingRetired), false, Some(Record(RetiredMethod)), Some(BindingRetired)),
            ("a failed record keeps the refusal", refused(BindingRetired), true, Some(Record(RetiredMethod)), Some(BindingRetired)),
            ("root is listed for the admin to see", refused(Root), false, Some(Record(OtherMethod)), Some(Root)),
            ("an identity bound to another email is not listed", refused(PairBoundToOtherUser), false, None, Some(PairBoundToOtherUser)),
            ("a store failure is not listed", refused(BindingStoreFailed), false, None, Some(BindingStoreFailed)),
            ("a pending emailed link is not listed", Err(link.into()), false, None, None),
        ];
        for (name, outcome, fails, want_note, want_refusal) in cases {
            let failed_before = outcome.is_err();
            let written = std::sync::Mutex::new(None);
            let got = note_refused(outcome, |note| {
                *written.lock().unwrap() = Some(note);
                async move {
                    if fails {
                        anyhow::bail!("meta store down")
                    }
                    Ok(())
                }
            })
            .await;
            assert_eq!(*written.lock().unwrap(), want_note, "{name}: note");
            assert_eq!(got.is_err(), failed_before, "{name}: outcome");
            let refusal = got
                .err()
                .and_then(|e| e.downcast_ref::<SsoRefusal>().copied());
            assert_eq!(refusal, want_refusal, "{name}: refusal");
        }
    }

    // The policy refuses before the binding check runs; its domain rule is listed all the same.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_refusal_before_the_binding_check_is_listed_like_one_after_it() {
        let _ = infra::db::create_table().await;
        let subject = DexSubject {
            user_id: "u1".into(),
            connector: "github".into(),
        };
        #[rustfmt::skip]
        let cases = [
            ("the connector policy's domain rule", SsoRefusal::ForeignDomain, Some(RefusedReason::DomainMethod)),
            ("a connector that may not create users", SsoRefusal::UserCreationNotAllowed, None),
        ];
        for (name, refusal, want) in cases {
            let now = config::utils::time::now_micros();
            let email = format!("early-{now}@corp.io");
            let got = note_early_refusal(&email, Some(&subject), None, refusal).await;
            assert_eq!(got, refusal, "{name}: refusal");
            let listed = db::sso_refused::list("corp.io", now + 1).await.unwrap();
            let reason = listed
                .records
                .iter()
                .find(|r| r.email == email)
                .map(|r| r.reason);
            assert_eq!(reason, want, "{name}: listed");
        }
    }

    // A new pair is bound only once the domain re-read passes; another connector bound
    // meanwhile retires it, and a failed re-read leaves it provisional.
    #[tokio::test]
    async fn a_new_pair_is_bound_only_after_its_domain_reread_passes() {
        use db::sso_binding::{EmailGuard, WriteOutcome};

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let bound = |c: &str| DomainAuthority::Bound(c.to_string());
        #[rustfmt::skip]
        let cases = [
            ("another connector bound meanwhile", Some(bound("google")), Some(Some(SsoRefusal::ForeignDomain)), BindingState::Retired),
            ("the domain disputed meanwhile", Some(DomainAuthority::Disputed), Some(Some(SsoRefusal::DomainDisputed)), BindingState::Retired),
            ("bound to its own connector", Some(bound("okta")), Some(None), BindingState::Bound),
            ("nothing changed", Some(DomainAuthority::Policy), Some(None), BindingState::Bound),
            ("the re-read fails", None, None, BindingState::Provisional),
        ];
        for (name, now, want, state) in cases {
            let email = format!("lost-{}@x.io", config::utils::time::now_micros());
            let id = identity("okta", &email);
            let pair = binding(&email, &id, BindingState::Provisional, BindMethod::Link);
            let written = db::sso_binding::commit(&pair, None, EmailGuard::Latest).await;
            assert_eq!(written.unwrap(), WriteOutcome::Written, "{name}");
            let reread = || async { now.clone().ok_or_else(|| anyhow::anyhow!("primary down")) };
            let got = settle_new_pair(&pair, &DomainAuthority::Policy, reread).await;
            assert_eq!(got.ok(), want, "{name}: refusal");
            let stored = db::sso_binding::get_pair(&id).await.unwrap().unwrap().0;
            assert_eq!(stored.state, state, "{name}: pair");
        }

        // A sign-in's pair is checked around its write and settled under the domain's lock when a
        // check fails; a failed step or a crash leaves it provisional or retired, never bound.
        #[cfg(feature = "enterprise")]
        {
            use std::sync::atomic::{AtomicUsize, Ordering};

            use BindMethod::{Seed, Sighting};
            use BindingState::*;
            use Step::*;

            #[derive(Clone, Copy, Debug, PartialEq)]
            enum Fault {
                Fails,
                FailsAfter,
                Hangs,
            }
            #[derive(Debug, PartialEq)]
            enum Out {
                Signed,
                Gained,
                Failed,
                Crashed,
                Refused(SsoRefusal),
            }
            let refused = |e: anyhow::Error| {
                e.downcast_ref::<SsoRefusal>()
                    .map_or(Out::Failed, |r| Out::Refused(*r))
            };
            let (t, f, google) = (Some(true), Some(false), Some(bound("google")));
            #[rustfmt::skip]
            let cases = [
                ("a domain no org verified", Sighting, true, vec![t, t, t], vec![], None, Out::Signed, Some(Bound), true),
                ("verified before the write", Sighting, true, vec![f], vec![], None, Out::Gained, None, false),
                ("verified during the write, another connector bound", Sighting, true, vec![t, f], vec![], google.clone(), Out::Refused(SsoRefusal::ForeignDomain), Some(Retired), false),
                ("verified during the write, its own connector bound", Sighting, true, vec![t, f], vec![], Some(bound("okta")), Out::Signed, Some(Bound), true),
                ("verified during the promote, another connector bound", Sighting, true, vec![t, t, f], vec![], google.clone(), Out::Refused(SsoRefusal::ForeignDomain), Some(Retired), false),
                ("a seeded pair promoted as another connector won", Seed, true, vec![], vec![], None, Out::Signed, Some(Bound), true),
                ("the re-check after the write fails", Sighting, true, vec![t, None], vec![], None, Out::Refused(SsoRefusal::BindingStoreFailed), Some(Provisional), false),
                ("an error after the put", Sighting, true, vec![t], vec![(Commit, Fault::FailsAfter)], None, Out::Failed, Some(Provisional), false),
                ("an error after the put under the domain's lock", Sighting, false, vec![], vec![(Commit, Fault::FailsAfter)], None, Out::Failed, Some(Provisional), false),
                ("an error after the promote", Sighting, true, vec![t, t], vec![(Promote, Fault::FailsAfter)], None, Out::Failed, Some(Provisional), false),
                ("the re-read under the domain's lock names another connector", Sighting, false, vec![f], vec![], google.clone(), Out::Refused(SsoRefusal::ForeignDomain), Some(Retired), false),
                ("a crash between the put and the settle", Sighting, true, vec![t, t], vec![(Promote, Fault::Hangs)], None, Out::Crashed, Some(Provisional), false),
                ("the history write and the hold-back fail", Sighting, true, vec![t, t, t], vec![(Settle, Fault::Fails), (Demote, Fault::Fails)], None, Out::Failed, Some(Bound), false),
            ];
            for (name, method, quiet, checks, faults, now, want, state, history) in cases {
                let email = format!("quiet-{}@x.io", config::utils::time::now_micros());
                let id = identity("okta", &email);
                let pair = binding(&email, &id, Bound, method);
                let write = DecidedWrite {
                    binding: pair.clone(),
                    pair_revision: None,
                    guard: EmailGuard::Latest,
                    confirms_remap: false,
                    decided: DomainAuthority::Policy,
                };
                let calls = AtomicUsize::new(0);
                let held = || {
                    let check = checks[calls.fetch_add(1, Ordering::SeqCst)];
                    async move { check.ok_or_else(|| anyhow::anyhow!("primary down")) }
                };
                let faults = &faults;
                let store = |step: Step, w: DecidedWrite| {
                    let fault = faults.iter().find(|(s, _)| *s == step).map(|(_, f)| *f);
                    async move {
                        match fault {
                            None => store_step(step, w).await,
                            Some(Fault::Fails) => Err(anyhow::anyhow!("store down")),
                            Some(Fault::FailsAfter) => {
                                store_step(step, w).await?;
                                Err(anyhow::anyhow!("announce failed"))
                            }
                            Some(Fault::Hangs) => std::future::pending().await,
                        }
                    }
                };
                let run = commit_held(write, quiet, held, store);
                let got = match tokio::time::timeout(std::time::Duration::from_secs(2), run).await {
                    Err(_) => Out::Crashed,
                    Ok(Ok(_)) => Out::Signed,
                    Ok(Err(e)) => match e.downcast::<Unsettled>() {
                        Ok(unsettled) => {
                            let waiting = db::sso_binding::get_pair(&id).await.unwrap();
                            let live = waiting.is_some_and(|s| s.0.state == Bound);
                            assert!(!live, "{name}: live while it waits for the locks");
                            let reread = || {
                                let now = now.clone();
                                async move { now.ok_or_else(|| anyhow::anyhow!("down")) }
                            };
                            match settle_written(&unsettled, "/t", reread).await {
                                Ok(()) => Out::Signed,
                                Err(e) => refused(e),
                            }
                        }
                        Err(e) if e.is::<DomainGained>() => Out::Gained,
                        Err(e) => refused(e),
                    },
                };
                assert_eq!(got, want, "{name}: outcome");
                let stored = db::sso_binding::get_pair(&id).await.unwrap();
                assert_eq!(stored.as_ref().map(|s| s.0.state), state, "{name}: pair");
                let current = db::sso_binding::load(&email).await.unwrap();
                assert_eq!(
                    current.was_bound(Some("acct")),
                    history,
                    "{name}: bound history"
                );
                if let Some((held, revision)) = stored.as_ref().filter(|s| s.0.state == Bound) {
                    let facts = LoginFacts {
                        email: &email,
                        identity: &id,
                        subject_kind: SubjectKind::Upstream,
                        entry: None,
                        current: &current,
                        pair: Some((held, *revision)),
                        account_id: Some("acct"),
                        sign_up_id: None,
                        sign_up_token: None,
                        smtp_enabled: false,
                        smtp_configured: false,
                        password_row: false,
                        invite_proven: false,
                        domain: &DomainAuthority::Policy,
                    };
                    let next = decide_login(&facts, config::utils::time::now_micros());
                    let accepted = matches!(next, LoginAction::Accept);
                    assert_eq!(accepted, history, "{name}: next sign-in accepted");
                }
                if name == "a domain no org verified" {
                    // Two listing writes (the pair, then its history) and one announce, at the end.
                    let key = format!(
                        "/sso_binding/email/{}",
                        config::utils::base64::encode_url(&email)
                    );
                    let record = infra::db::get_db().await.get(&key).await.unwrap();
                    let record: serde_json::Value = serde_json::from_slice(&record).unwrap();
                    assert_eq!(record["generation"], 2, "{name}: listing writes");
                    let cached = db::sso_binding::cached(&email).unwrap();
                    assert_eq!(cached.bindings[0].state, Bound, "{name}: announced");
                }
                if name == "a crash between the put and the settle" {
                    assert!(
                        db::sso_binding::cached(&email).is_none(),
                        "{name}: announced"
                    );
                    // The next full reload lists it, and the sweeper deletes it once stale.
                    db::sso_binding::refresh(&email).await.unwrap();
                    let max_age = db::sso_binding::PROVISIONAL_MAX_AGE;
                    let later = config::utils::time::now_micros() + 2 * max_age.as_micros() as i64;
                    db::sso_binding::delete_stale_provisional(later, max_age).await;
                    let swept = db::sso_binding::get_pair(&id).await.unwrap();
                    assert!(swept.is_none(), "{name}: swept");
                }
            }
        }
    }

    // A sign-in that would create a binding decides again after a domain's lock holder, unless no
    // org verified the domain; one that only matches its binding never waits on the domain.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_sign_in_creating_a_binding_waits_for_the_domain_lock() {
        use std::sync::{
            Mutex,
            atomic::{AtomicBool, Ordering},
        };

        use Locks::*;
        use db::sso_lock::{LockKey, serialized};

        // Quiet: `None` an org verified the domain, `Some(false)` one verified it before the write.
        let foreign = Some(SsoRefusal::ForeignDomain);
        #[rustfmt::skip]
        let cases = [
            ("domain bound racing a creating sign-in", true, true, None, 1, vec![(Email, false), (DomainAndEmail, true)], foreign),
            ("a sign-in matching its binding", true, false, None, 1, vec![(Email, false)], None),
            ("a first sign-in skips the cached pass", false, true, None, 1, vec![(DomainAndEmail, true)], foreign),
            ("two first sign-ins at a domain no org verified", false, true, Some(true), 2, vec![(Quiet, false)], None),
            ("the domain verified before a quiet write", false, true, Some(false), 1, vec![(Quiet, false), (DomainAndEmail, true)], foreign),
        ];
        for (name, cached, creates, quiet, signers, want_seen, want_refusal) in cases {
            let (bound, seen) = (&AtomicBool::new(false), &Mutex::new(Vec::new()));
            let (held, holding) = tokio::sync::watch::channel(false);
            let binder = serialized(&[LockKey::Domain("race.io")], async {
                let _ = held.send(true);
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                bound.store(true, Ordering::SeqCst);
                Ok(())
            });
            let sign_in = |n: usize| {
                let mut holding = holding.clone();
                let email = format!("race-{n}-{}@race.io", config::utils::time::now_micros());
                async move {
                    if n >= signers {
                        return None;
                    }
                    let _ = holding.wait_for(|held| *held).await;
                    let decide = |locks| async move {
                        let domain_bound = bound.load(Ordering::SeqCst);
                        seen.lock().unwrap().push((n, locks, domain_bound));
                        match locks {
                            Email if creates => Err(CreatesBinding.into()),
                            Quiet if quiet == Some(false) => Err(DomainGained.into()),
                            _ if domain_bound => Err(SsoRefusal::ForeignDomain.into()),
                            _ => Ok(()),
                        }
                    };
                    let is_quiet = || async move { quiet.is_some() };
                    Some(bind_serialized(&email, cached, is_quiet, decide).await)
                }
            };
            let (wrote, first, second) = tokio::join!(binder, sign_in(0), sign_in(1));
            wrote.unwrap();
            let seen = seen.lock().unwrap();
            for n in 0..signers {
                let by: Vec<_> = seen
                    .iter()
                    .filter(|s| s.0 == n)
                    .map(|s| (s.1, s.2))
                    .collect();
                assert_eq!(by, want_seen, "{name}: decisions of sign-in {n}");
            }
            for signed in [first, second].into_iter().flatten() {
                let refusal = signed
                    .err()
                    .and_then(|e| e.downcast_ref::<SsoRefusal>().copied());
                assert_eq!(refusal, want_refusal, "{name}: outcome");
            }
        }

        // This node caches okta as the domain's connector while the primary says google, so an
        // okta sign-in in a first-sighting conflict is refused instead of retiring google's pair.
        let (okta, google) = (identity("okta", "o"), identity("google", "g"));
        let first = |id: &Identity| Binding {
            first: true,
            ..binding(EMAIL, id, BindingState::Bound, BindMethod::SignUp)
        };
        let raced = CachedBindings {
            bindings: vec![first(&okta), first(&google)],
            account_id: Some("acct".into()),
            ..Default::default()
        };
        let held = first(&okta);
        let settled = bind_serialized(
            EMAIL,
            true,
            || async { false },
            |locks| {
                let (raced, held, okta) = (&raced, &held, &okta);
                async move {
                    let winner = if locks == Locks::Email {
                        "okta"
                    } else {
                        "google"
                    };
                    let domain = DomainAuthority::Bound(winner.into());
                    let facts = LoginFacts {
                        email: EMAIL,
                        identity: okta,
                        subject_kind: SubjectKind::Upstream,
                        entry: None,
                        current: raced,
                        pair: Some((held, 7)),
                        account_id: Some("acct"),
                        sign_up_id: None,
                        sign_up_token: None,
                        smtp_enabled: false,
                        smtp_configured: false,
                        password_row: false,
                        invite_proven: false,
                        domain: &domain,
                    };
                    match decide_under(&facts, locks, 9, true)? {
                        LoginAction::Refuse(refusal) => Err(refusal.into()),
                        _ => Ok(()),
                    }
                }
            },
        )
        .await;
        let refusal = settled
            .err()
            .and_then(|e| e.downcast_ref::<SsoRefusal>().copied());
        assert_eq!(refusal, Some(SsoRefusal::ForeignDomain), "never settled");

        let first_sighting = LoginFacts {
            email: EMAIL,
            identity: &okta,
            subject_kind: SubjectKind::Upstream,
            entry: None,
            current: &CachedBindings {
                account_id: Some("acct".into()),
                ..Default::default()
            },
            pair: None,
            account_id: Some("acct"),
            sign_up_id: None,
            sign_up_token: None,
            smtp_enabled: false,
            smtp_configured: false,
            password_row: false,
            invite_proven: false,
            domain: &DomainAuthority::Policy,
        };
        for (name, trusted, want) in [
            ("a first sighting on a trusted node binds", true, None),
            (
                "a first sighting while untrusted is refused",
                false,
                Some(SsoRefusal::BindingStoreFailed),
            ),
        ] {
            let decided = decide_under(&first_sighting, Locks::DomainAndEmail, 9, trusted);
            assert!(
                matches!(&decided, Ok(LoginAction::Write { .. })) == want.is_none(),
                "{name}"
            );
            let refusal = decided
                .err()
                .and_then(|e| e.downcast_ref::<SsoRefusal>().copied());
            assert_eq!(refusal, want, "{name}");
        }
    }

    #[test]
    fn a_password_account_binds_only_by_a_link_or_an_admin() {
        use BindMethod::*;
        use BindingState::*;

        let policies = policies();
        let (okta, google, github) = (
            identity("okta", "u1"),
            identity("google", "g1"),
            identity("github", "h1"),
        );
        let held = |state, method| CachedBindings {
            bindings: vec![binding(EMAIL, &google, state, method)],
            ..Default::default()
        };
        let none = CachedBindings::default();
        let unproven = |smtp| {
            if smtp {
                Want::Link
            } else {
                Want::Refuse(SsoRefusal::PasswordAccount)
            }
        };
        for smtp in [false, true] {
            let cases: [(&str, &Identity, CachedBindings, Option<BindingState>, Want); 7] = [
                (
                    "first sighting",
                    &github,
                    none.clone(),
                    None,
                    unproven(smtp),
                ),
                ("domain proof", &okta, none.clone(), None, unproven(smtp)),
                (
                    "email-proof connector",
                    &google,
                    none.clone(),
                    None,
                    unproven(smtp),
                ),
                (
                    "observed pair",
                    &google,
                    held(Observed, Sighting),
                    Some(Observed),
                    unproven(smtp),
                ),
                (
                    "linked pair",
                    &google,
                    held(Bound, Link),
                    Some(Bound),
                    Want::Accept,
                ),
                (
                    "admin-allowed pair",
                    &google,
                    held(Bound, Admin),
                    Some(Bound),
                    Want::Accept,
                ),
                (
                    "pair the admin seeded",
                    &google,
                    held(Seeded, Seed),
                    Some(Seeded),
                    Want::Write(Bound, Seed),
                ),
            ];
            for (name, id, current, pair, want) in cases {
                let pair = pair.map(|_: BindingState| current.bindings[0].clone());
                let facts = LoginFacts {
                    email: EMAIL,
                    identity: id,
                    subject_kind: SubjectKind::Upstream,
                    entry: policies.get(&id.connector_id),
                    current: &current,
                    pair: pair.as_ref().map(|b| (b, 7)),
                    account_id: Some("acct"),
                    sign_up_id: None,
                    sign_up_token: None,
                    smtp_enabled: smtp,
                    smtp_configured: smtp,
                    domain: &DomainAuthority::Policy,
                    password_row: true,
                    invite_proven: false,
                };
                let got = match decide_login(&facts, 9) {
                    LoginAction::Accept => Want::Accept,
                    LoginAction::Write { binding, .. } => {
                        Want::Write(binding.state, binding.bind_method)
                    }
                    LoginAction::Link => Want::Link,
                    LoginAction::Refuse(refusal) => Want::Refuse(refusal),
                    other => panic!("{name}: {other:?}"),
                };
                assert_eq!(got, want, "{name}, smtp {smtp}");
            }
        }
        let refused = Err(anyhow::Error::from(SsoRefusal::PasswordAccount));
        assert_eq!(
            refused_note(&refused),
            RefusedNote::Record(RefusedReason::OtherMethod)
        );
    }

    #[test]
    fn a_remap_is_confirmed_only_with_proof() {
        let policies = policies();
        let okta = identity("okta", "u1");
        let current = CachedBindings {
            bindings: vec![Binding {
                remap_from: Some("google".into()),
                ..binding(
                    EMAIL,
                    &identity("okta", ""),
                    BindingState::PendingRemap,
                    BindMethod::Admin,
                )
            }],
            ..Default::default()
        };
        let facts = LoginFacts {
            email: EMAIL,
            identity: &okta,
            subject_kind: SubjectKind::Upstream,
            entry: policies.get("okta"),
            current: &current,
            pair: None,
            account_id: Some("acct"),
            sign_up_id: None,
            sign_up_token: None,
            smtp_enabled: false,
            smtp_configured: false,
            password_row: false,
            invite_proven: false,
            domain: &DomainAuthority::Policy,
        };
        assert!(matches!(
            decide_login(&facts, 9),
            LoginAction::Write { ref binding, confirms_remap: true, .. }
                if binding.state == BindingState::Bound && binding.identity == okta
        ));
    }

    #[test]
    fn a_request_passes_only_on_a_live_binding() {
        let id = identity("okta", "u1");
        let with = |state| CachedBindings {
            bindings: vec![binding(EMAIL, &id, state, BindMethod::SignUp)],
            ..Default::default()
        };
        let (mismatch, retired) = (
            Err(SsoRefusal::BindingMismatch),
            Err(SsoRefusal::BindingRetired),
        );
        let unbound = CachedBindings::default;
        let locked = || CachedBindings {
            account_id: Some("acct".into()),
            retired_all_for: Some("acct".into()),
            ..with(BindingState::Bound)
        };
        let no_id = |state| CachedBindings {
            bindings: vec![Binding {
                account_id: None,
                ..binding(EMAIL, &id, state, BindMethod::SignUp)
            }],
            ..Default::default()
        };
        let elsewhere = |locked: bool| CachedBindings {
            bindings: vec![Binding {
                account_id: Some("r1-row".into()),
                account_key: Some("k".into()),
                row_region: Some("r1".into()),
                ..binding(EMAIL, &id, BindingState::Bound, BindMethod::SignUp)
            }],
            account_id: Some("acct".into()),
            account_key: Some("k".into()),
            retired_all_key: locked.then(|| "k".into()),
            ..Default::default()
        };
        let raced = CachedBindings {
            bindings: vec![
                Binding {
                    first: true,
                    ..binding(EMAIL, &id, BindingState::Bound, BindMethod::SignUp)
                },
                Binding {
                    first: true,
                    ..binding(
                        EMAIL,
                        &identity("google", "g"),
                        BindingState::Bound,
                        BindMethod::SignUp,
                    )
                },
            ],
            account_id: Some("acct".into()),
            ..Default::default()
        };
        // Revoked at 100.5 s, then restored or lifted; a whole-second `iat` of 100 may predate it.
        let revoked_at = Some(100_500_000);
        let restored = || CachedBindings {
            bindings: vec![Binding {
                retired_at: revoked_at,
                ..binding(EMAIL, &id, BindingState::Bound, BindMethod::SignUp)
            }],
            ..Default::default()
        };
        let lifted = || CachedBindings {
            retired_all_micros: revoked_at,
            ..with(BindingState::Bound)
        };
        let google = identity("google", "g");
        let other_revoked = CachedBindings {
            bindings: vec![
                binding(EMAIL, &id, BindingState::Bound, BindMethod::SignUp),
                Binding {
                    retired_at: revoked_at,
                    ..binding(EMAIL, &google, BindingState::Bound, BindMethod::SignUp)
                },
            ],
            ..Default::default()
        };
        #[rustfmt::skip]
        let cases = [
            ("bound", with(BindingState::Bound), Some(&id), true, Some(9), Ok(())),
            ("observed", with(BindingState::Observed), Some(&id), true, Some(9), mismatch),
            ("unbound", unbound(), Some(&id), true, Some(9), mismatch),
            ("retired pair", with(BindingState::Retired), Some(&id), true, Some(9), retired),
            ("undecodable sub, no policy", unbound(), None, true, Some(9), Err(SsoRefusal::NoSubject)),
            ("untrusted cache past its 300 s grace, bound pair", with(BindingState::Bound), Some(&id), false, Some(9), Err(SsoRefusal::BindingStoreFailed)),
            ("untrusted cache still refuses a retired pair", with(BindingState::Retired), Some(&id), false, Some(9), retired),
            ("bound for a deleted row", for_account(with(BindingState::Bound), "gone"), Some(&id), true, Some(9), mismatch),
            ("bound for this row", for_account(with(BindingState::Bound), "acct"), Some(&id), true, Some(9), Ok(())),
            ("bound with no row id", for_account(no_id(BindingState::Bound), "acct"), Some(&id), true, Some(9), mismatch),
            ("bound, but every method of the row retired", locked(), Some(&id), true, Some(9), retired),
            ("bound in another region for this account", for_account(elsewhere(false), "acct"), Some(&id), true, Some(9), Ok(())),
            ("bound, but the account retired in another region", for_account(elsewhere(true), "acct"), Some(&id), true, Some(9), retired),
            ("bound, but a first sighting another region raced", raced, Some(&id), true, Some(9), mismatch),
            ("restored pair, token from its revoke's second", restored(), Some(&id), true, Some(100), retired),
            ("restored pair, token from the next second", restored(), Some(&id), true, Some(101), Ok(())),
            ("lifted retire-all, token from its second", lifted(), Some(&id), true, Some(100), retired),
            ("lifted retire-all, token from the next second", lifted(), Some(&id), true, Some(101), Ok(())),
            ("another method's revoke leaves this one's token", other_revoked, Some(&id), true, Some(100), Ok(())),
        ];
        for (name, cached, identity, trusted, iat, want) in cases {
            assert_eq!(
                request_verdict(&cached, identity, trusted, 9, iat),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn a_token_minted_before_the_account_is_refused() {
        use Users::*;
        #[derive(Clone, Copy)]
        enum Users {
            Cached(Option<i64>),
            Missed(Option<i64>),
            Unread,
        }
        let created = Cached(Some(10_500_000));
        let before = Err(SsoRefusal::TokenBeforeAccount);
        let signed_up = db::sso_binding::token_sha256("creating");
        let id = identity("github", "1");
        let account = |recorded: Option<&str>, read: Option<i64>| CachedBindings {
            bindings: vec![Binding {
                sign_up_token: recorded.map(str::to_string),
                ..binding(EMAIL, &id, BindingState::Bound, BindMethod::SignUp)
            }],
            account_created_at: read,
            ..Default::default()
        };
        let (recorded, row, newer) = (Some(signed_up.as_str()), Some(10_500_000), Some(20_500_000));
        // The binding cache's row `created_at` is `read`; the users cache's, or on a miss the
        // table's, is the third column.
        #[rustfmt::skip]
        let cases = [
            ("before the row's second", Some(9), created, None, row, "other", before),
            ("in the row's second", Some(10), created, None, row, "other", Ok(())),
            ("after the row", Some(11), created, None, row, "other", Ok(())),
            ("no row", Some(9), Cached(None), None, None, "other", Ok(())),
            ("the creating token, both caches on the same row", Some(9), created, recorded, row, "creating", Ok(())),
            ("the old creating token, the users cache on a newer row", Some(9), Cached(newer), recorded, row, "creating", before),
            ("the creating token, the binding cache read no row", Some(9), created, recorded, None, "creating", before),
            ("the creating token, a users cache miss, the same row read", Some(9), Missed(row), recorded, row, "creating", Ok(())),
            ("the old creating token, a users cache miss, a newer row read", Some(9), Missed(newer), recorded, row, "creating", before),
            ("a users cache miss, no row read", Some(9), Missed(None), recorded, row, "creating", Err(SsoRefusal::AccountNotFound)),
            ("a users cache miss, the read failed", Some(9), Unread, recorded, row, "creating", Err(SsoRefusal::BindingStoreFailed)),
            ("another token with the same iat", Some(9), created, recorded, row, "other", before),
            ("a binding with no creating token, the creating token", Some(9), created, None, row, "creating", before),
            ("no iat", None, created, recorded, row, "creating", Err(SsoRefusal::NoIssuedAt)),
            ("a token issued after the insert, as a refresh mints", Some(12), created, recorded, row, "other", Ok(())),
        ];
        for (name, iat, users, recorded, read, token, want) in cases {
            let account = account(recorded, read);
            let created_at = match users {
                Cached(created_at) => Ok(created_at),
                Missed(created_at) => missed_row_created_at(Ok(created_at)),
                Unread => missed_row_created_at(Err(anyhow::anyhow!("down"))),
            };
            let got = created_at.and_then(|created_at| {
                let creating = || created_by(&account, token, created_at);
                issued_for_account(iat, created_at, creating)
            });
            assert_eq!(got, want, "{name}");
        }
    }

    #[test]
    fn linking_needs_proof_once_in_the_same_browser() {
        let policies = ConnectorPolicies::parse(
            r#"[
                {"id":"okta","domains":["corp.io"],"link":"domain_proof","immutable_subject":true},
                {"id":"google","link":"email_proof","immutable_subject":true},
                {"id":"github"},
                {"id":"ldap","link":"never","immutable_subject":true},
                {"id":"azure","immutable_subject":true}
            ]"#,
            "https://dex.x.io/dex",
            "",
        )
        .unwrap();
        for (connector, email, smtp, want) in [
            (Some("okta"), "a@corp.io", false, LinkDecision::Proven),
            (Some("okta"), "a@other.io", true, LinkDecision::Refuse),
            (Some("google"), "a@corp.io", false, LinkDecision::EmailLink),
            (Some("github"), "a@corp.io", true, LinkDecision::Refuse),
            (Some("ldap"), "a@corp.io", true, LinkDecision::Refuse),
            (Some("azure"), "a@corp.io", true, LinkDecision::EmailLink),
            (Some("azure"), "a@corp.io", false, LinkDecision::Refuse),
            (None, "a@corp.io", true, LinkDecision::EmailLink),
            (None, "a@corp.io", false, LinkDecision::Refuse),
        ] {
            assert_eq!(
                link_decision(connector.and_then(|c| policies.get(c)), email, smtp),
                want,
                "{connector:?} {email} smtp={smtp}"
            );
        }

        let request = |used_at, expires_at, tries, code: Option<&str>| LinkRequest {
            email: EMAIL.into(),
            purpose: db::sso_link::LinkPurpose::Link {
                identity: identity("google", "g1"),
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: "hc".into(),
            account_id: "acct".into(),
            account_key: None,
            created_at: 0,
            expires_at,
            used_at,
            code_hash: code.map(|code| db::sso_link::code_hash("c", code)),
            tries,
            sends: vec![0],
        };
        let code = Some("482913");
        for (name, req, want) in [
            ("open", request(None, 10, 4, code), None),
            (
                "expired",
                request(None, 5, 0, code),
                Some(CodeVerdict::Expired),
            ),
            (
                "used",
                request(Some(4), 10, 0, code),
                Some(CodeVerdict::Expired),
            ),
            (
                "five tries spent",
                request(None, 10, CODE_TRIES, code),
                Some(CodeVerdict::TooManyTries),
            ),
        ] {
            assert_eq!(code_spent(&req, 5), want, "{name}");
        }
        // `tries` already counts the try being judged.
        for (name, req, cookie, typed, want) in [
            (
                "the code",
                request(None, 10, 1, code),
                "c",
                "482913",
                CodeVerdict::Matched,
            ),
            (
                "the code on the fifth try",
                request(None, 10, CODE_TRIES, code),
                "c",
                "482913",
                CodeVerdict::Matched,
            ),
            (
                "a wrong code",
                request(None, 10, 1, code),
                "c",
                "482931",
                CodeVerdict::Wrong,
            ),
            (
                "the fifth wrong code",
                request(None, 10, CODE_TRIES, code),
                "c",
                "482931",
                CodeVerdict::TooManyTries,
            ),
            (
                "another browser's cookie",
                request(None, 10, 1, code),
                "d",
                "482913",
                CodeVerdict::Wrong,
            ),
            (
                "no code was sent",
                request(None, 10, 1, None),
                "c",
                "482913",
                CodeVerdict::Wrong,
            ),
        ] {
            assert_eq!(judge_code(&req, cookie, typed), want, "{name}");
        }
        let (okta, google) = (identity("okta", "u1"), identity("google", "g1"));
        let with = |state| CachedBindings {
            bindings: vec![binding(EMAIL, &okta, state, BindMethod::SignUp)],
            ..Default::default()
        };
        let (live, retired) = (with(BindingState::Bound), with(BindingState::Retired));
        let owned = |bound: &str| DomainAuthority::Bound(bound.to_string());
        for (name, current, domain, want) in [
            ("unverified domain", &live, DomainAuthority::Policy, Ok(())),
            (
                "the domain's bound connector",
                &live,
                owned("google"),
                Ok(()),
            ),
            (
                "issued before the domain bound another connector",
                &live,
                owned("okta"),
                Err(SsoRefusal::ForeignDomain),
            ),
            (
                "the policy names the domain for it, the org bound another",
                &live,
                DomainAuthority::Disputed,
                Err(SsoRefusal::DomainDisputed),
            ),
            (
                "every method retired",
                &retired,
                DomainAuthority::Policy,
                Err(SsoRefusal::BindingRetired),
            ),
        ] {
            let got = link_redeemable(current, "acct", &google, &domain);
            assert_eq!(got, want, "redeem: {name}");
        }
    }

    #[test]
    fn an_invite_needs_a_binding_that_proves_the_email() {
        let policies = policies();
        let (okta, google) = (identity("okta", "s"), identity("google", "s"));
        let with = |id: &Identity, method| CachedBindings {
            bindings: vec![binding(EMAIL, id, BindingState::Bound, method)],
            ..Default::default()
        };
        let no_id = CachedBindings {
            bindings: vec![Binding {
                account_id: None,
                ..with(&google, BindMethod::Link).bindings[0].clone()
            }],
            ..Default::default()
        };
        #[rustfmt::skip]
        let cases = [
            ("authoritative sign-up", with(&okta, BindMethod::SignUp), Some(&okta), true),
            ("social sign-up", with(&google, BindMethod::SignUp), Some(&google), false),
            ("emailed link", with(&google, BindMethod::Link), Some(&google), true),
            ("another connector's proven binding, unproven current sign-in", with(&okta, BindMethod::SignUp), Some(&google), false),
            ("signed in with no Dex identity", with(&okta, BindMethod::SignUp), None, false),
            ("no binding", CachedBindings::default(), Some(&google), false),
            ("binding with no row id", for_account(no_id, "acct"), Some(&google), false),
        ];
        for (name, cached, signed_in, want) in cases {
            assert_eq!(
                invite_acceptance_allowed(&cached, &policies, EMAIL, signed_in, true),
                want,
                "{name}"
            );
        }
        assert!(
            invite_acceptance_allowed(&CachedBindings::default(), &policies, EMAIL, None, false),
            "a native user accepts as before"
        );

        let asked = identity("google", "g1");
        let request = LinkRequest {
            email: EMAIL.into(),
            purpose: db::sso_link::LinkPurpose::Invite {
                org_id: "o".into(),
                invite_token: "t".into(),
                identity: asked.clone(),
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: "c".into(),
            account_id: "acct".into(),
            account_key: None,
            created_at: 0,
            expires_at: 10,
            used_at: None,
            code_hash: None,
            tries: 0,
            sends: vec![0],
        };
        let other = identity("google", "g2");
        for (name, signed_in, want) in [
            ("the identity that asked", Some(("A@Corp.io", &asked)), true),
            ("another email", Some(("b@corp.io", &asked)), false),
            (
                "another identity of the email",
                Some((EMAIL, &other)),
                false,
            ),
            ("not signed in", None, false),
        ] {
            assert_eq!(invite_redeemer_allowed(&request, signed_in), want, "{name}");
        }
    }

    #[test]
    fn a_seed_never_binds_an_identity_before_its_owner() {
        use SeedAccount::{Password, Sso};

        let policies = policies();
        let row = |connector: &str, last_used| SeedRow {
            email: EMAIL.into(),
            connector_id: connector.into(),
            subject: "g1".into(),
            last_used,
        };
        let google = identity("google", "g1");
        let other_email = binding(
            "b@corp.io",
            &google,
            BindingState::Bound,
            BindMethod::SignUp,
        );
        let other_subject = CachedBindings {
            bindings: vec![binding(
                EMAIL,
                &identity("google", "g2"),
                BindingState::Bound,
                BindMethod::SignUp,
            )],
            ..Default::default()
        };
        let this_row = binding(EMAIL, &google, BindingState::Bound, BindMethod::SignUp);
        let deleted_row = Binding {
            account_id: Some("gone".into()),
            ..this_row.clone()
        };
        let deleted_subject = CachedBindings {
            bindings: vec![Binding {
                account_id: Some("gone".into()),
                ..other_subject.bindings[0].clone()
            }],
            ..Default::default()
        };
        let none = CachedBindings::default();
        let okta = |state| CachedBindings {
            bindings: vec![binding(
                EMAIL,
                &identity("okta", "o1"),
                state,
                BindMethod::SignUp,
            )],
            ..Default::default()
        };
        let (signed_in, pending, seeded) = (
            okta(BindingState::Bound),
            okta(BindingState::Provisional),
            okta(BindingState::Seeded),
        );
        for (name, row, external, owner, current, epoch, want) in [
            (
                "ok",
                row("google", 10),
                Some(Sso),
                None,
                &none,
                100,
                SeedVerdict::Seed,
            ),
            (
                "before the cutoff",
                row("google", 4),
                Some(Sso),
                None,
                &none,
                100,
                SeedVerdict::BeforeCutoff,
            ),
            (
                "unknown connector",
                row("ldap", 10),
                Some(Sso),
                None,
                &none,
                100,
                SeedVerdict::UnknownConnector,
            ),
            (
                "a password row nobody named",
                row("google", 10),
                Some(Password),
                None,
                &none,
                100,
                SeedVerdict::NotExternalUser,
            ),
            (
                "a password row the admin named",
                row("google", 10),
                Some(SeedAccount::of(false, false, true)),
                None,
                &none,
                100,
                SeedVerdict::Seed,
            ),
            (
                "root, even named",
                row("google", 10),
                Some(SeedAccount::of(false, true, true)),
                None,
                &none,
                100,
                SeedVerdict::NotExternalUser,
            ),
            (
                "absent user",
                row("google", 10),
                None,
                None,
                &none,
                100,
                SeedVerdict::NotExternalUser,
            ),
            (
                "pair held by another email",
                row("google", 10),
                Some(Sso),
                Some(&other_email),
                &none,
                100,
                SeedVerdict::Conflict,
            ),
            (
                "email holds another subject",
                row("google", 10),
                Some(Sso),
                None,
                &other_subject,
                100,
                SeedVerdict::Conflict,
            ),
            (
                "pair already bound for this row",
                row("google", 10),
                Some(Sso),
                Some(&this_row),
                &none,
                100,
                SeedVerdict::AlreadyBound,
            ),
            (
                "pair and subject left by a deleted row of this email",
                row("google", 10),
                Some(Sso),
                Some(&deleted_row),
                &deleted_subject,
                100,
                SeedVerdict::Seed,
            ),
            (
                "a pair already bound, seen since the upgrade",
                row("google", 10),
                Some(Sso),
                Some(&this_row),
                &none,
                10,
                SeedVerdict::AlreadyBound,
            ),
            (
                "a second connector seen since the upgrade beside a Seeded method",
                row("google", 10),
                Some(Sso),
                None,
                &seeded,
                9,
                SeedVerdict::SeenSinceUpgrade,
            ),
            (
                "seen at the upgrade",
                row("google", 10),
                Some(Sso),
                None,
                &none,
                10,
                SeedVerdict::SeenSinceUpgrade,
            ),
            (
                "a new identity of an email a sign-in bound",
                row("google", 10),
                Some(Sso),
                None,
                &signed_in,
                100,
                SeedVerdict::EmailBoundSinceUpgrade,
            ),
            (
                "a new identity beside a pair a sign-in holds",
                row("google", 10),
                Some(Sso),
                None,
                &pending,
                100,
                SeedVerdict::EmailBoundSinceUpgrade,
            ),
            (
                "a second identity seen just before the upgrade",
                row("google", 10),
                Some(Sso),
                None,
                &seeded,
                11,
                SeedVerdict::Seed,
            ),
        ] {
            assert_eq!(
                seed_verdict(
                    &row,
                    5,
                    &policies,
                    external,
                    "acct",
                    &SeedHeld {
                        identity: &google,
                        pair_owner: owner,
                        email_bindings: current,
                        epoch,
                    },
                ),
                want,
                "{name}"
            );
        }
    }
}
