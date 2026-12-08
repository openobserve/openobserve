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

//! SSO sign-in methods at the email domains an org admin speaks for: list, retire, restore, and
//! recent refused sign-ins. The org routes and the `_meta` binding routes share these functions.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use config::{META_ORG_ID, utils::time::now_micros};
use db::{
    sso_binding::{
        BindMethod, Binding, BindingState, CachedBindings, EmailGuard, Identity, SubjectKind,
        WriteOutcome, normalize_email,
    },
    sso_lock::{LockKey, WritersBusy},
    sso_refused::{RefusedReason, RefusedSignIn},
};
use serde::{Deserialize, Serialize};

use crate::sso_mail::AddedHow;

pub const PAGE_LIMIT: usize = 50;
const MAX_NAME: usize = 200;
const AUDIT_EMAILS: usize = 50;
const MAX_AUDIT_VALUE: usize = 320;
const MAX_PAGE_LIMIT: usize = 200;
/// Dex's own password login: it proves no domain, so it is never offered as a domain's method.
const DEX_PASSWORD_CONNECTOR: &str = "local";
const CONNECTORS_REFRESH_MICROS: i64 = 300 * 1_000_000;

static KNOWN_CONNECTORS: std::sync::Mutex<(i64, Vec<String>)> =
    std::sync::Mutex::new((0, Vec::new()));

/// The email domains a caller may see and change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    All,
    Domains(BTreeSet<String>),
}

impl Scope {
    pub fn covers_domain(&self, domain: &str) -> bool {
        match self {
            Self::All => true,
            Self::Domains(domains) => domains.contains(&domain.to_ascii_lowercase()),
        }
    }

    pub fn covers(&self, email: &str) -> bool {
        email_domain(email).is_some_and(|domain| self.covers_domain(&domain))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Caller {
    Root,
    Admin,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    Verified,
    Failed,
    Pending,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum VerifiedVia {
    Dns,
    Openobserve,
}

/// One of the org's linked domains, with the org the shared cache says verified it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkedDomain {
    pub domain: String,
    pub state: LinkState,
    pub via: VerifiedVia,
    pub verified_org: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListQuery {
    pub domain: Option<String>,
    /// A connector id: people holding it, active.
    pub method: Option<String>,
    /// active, retired, none (no active method) or only (one active method; with `method`, that
    /// one).
    pub state: Option<String>,
    /// Matches name or email.
    pub q: Option<String>,
    pub cursor: Option<usize>,
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct NamedMethod {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MethodState {
    Active,
    Retired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PersonMethod {
    pub id: String,
    pub name: String,
    pub state: MethodState,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Person {
    pub email: String,
    pub name: Option<String>,
    pub member: bool,
    /// Every method was retired by an admin; only an admin lets them in again.
    pub locked: bool,
    pub methods: Vec<PersonMethod>,
    /// A Native user: their password keeps working beside these methods.
    pub password: bool,
    /// How many other orgs the user belongs to, which a revoke also ends; their names stay out.
    pub other_orgs: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct MethodCount {
    pub id: String,
    pub name: String,
    pub people: usize,
    /// People for whom it is the only active method.
    pub only: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Counts {
    pub people: usize,
    pub by_method: Vec<MethodCount>,
    pub no_method: usize,
    pub refused: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DomainSummary {
    pub domain: String,
    pub state: LinkState,
    /// `None` where the caller speaks for every domain.
    pub verified_via: Option<VerifiedVia>,
    pub domain_method: Option<NamedMethod>,
    pub counts: Counts,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Listing {
    pub domains: Vec<DomainSummary>,
    pub people: Vec<Person>,
    /// People matching the filters, across pages.
    pub total: usize,
    pub next_cursor: Option<usize>,
    /// Methods that can add people to the org, for choosing a domain's method.
    pub methods: Vec<NamedMethod>,
    pub email_link: bool,
    /// Why the listing node cannot email links; `None` when it can.
    pub email_link_issue: Option<EmailLinkIssue>,
    /// When a link email last failed on the listing node, in microseconds.
    pub email_link_failed_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EmailLinkIssue {
    /// Email is turned off for the instance.
    Off,
    /// Email is on, but the SMTP client or the from-address is unusable.
    NotLoaded,
    /// The last link email or SMTP probe failed.
    Failing,
}

impl EmailLinkIssue {
    pub fn of(blocker: config::meta::sso::EmailLinkBlocker) -> Self {
        use config::meta::sso::EmailLinkBlocker;
        match blocker {
            EmailLinkBlocker::Off => Self::Off,
            EmailLinkBlocker::ClientNotBuilt | EmailLinkBlocker::NoFromAddress => Self::NotLoaded,
            EmailLinkBlocker::Failing => Self::Failing,
        }
    }
}

/// A users row that SSO can sign in to: an SSO account, or a Native user's.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub id: Option<String>,
    pub name: Option<String>,
    /// A Native user, who keeps their password.
    pub password: bool,
}

/// Everything a listing reads, already fetched.
pub struct Directory<'a> {
    pub accounts: &'a BTreeMap<String, Account>,
    pub bindings: &'a HashMap<String, CachedBindings>,
    pub members: &'a HashSet<String>,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct RetireRequest {
    pub domain: String,
    /// Without it, every method of the named people, and only an admin can restore one.
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub emails: Vec<String>,
    /// With `method`: that method for everyone at the domain.
    #[serde(default)]
    pub all: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct RetireOutcome {
    pub retired: usize,
    pub people: usize,
    pub left_without_method: usize,
    pub out_of_scope: usize,
    pub no_account: usize,
    /// Accounts changed or deleted while the retire ran; nothing was written for them.
    pub account_changed: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetireTarget {
    pub email: String,
    pub method: Option<String>,
    /// `None` for an account no binding record names yet.
    pub account_id: Option<String>,
    pub identities: Vec<Identity>,
    pub lock: bool,
    pub keeps_active: bool,
}

#[derive(Debug)]
pub enum ActionError {
    BadRequest(&'static str),
    /// Out of the caller's scope; the response says no more.
    Forbidden,
    NotFound,
    /// The account or its methods changed during the action.
    Conflict,
    /// Another change to the same account kept its writer lock; a retry may pass.
    Busy,
    Internal(anyhow::Error),
}

impl From<anyhow::Error> for ActionError {
    fn from(e: anyhow::Error) -> Self {
        if e.is::<WritersBusy>() {
            Self::Busy
        } else {
            Self::Internal(e)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RefusedWhy {
    OtherMethod,
    DomainMethod,
    RetiredMethod,
    AllRetired,
    /// A Native user whose password account has no SSO method yet.
    NativeUser,
    /// Root signs in with a password only.
    RootUser,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Fix {
    /// Nothing to do: the person signs in with the domain's method.
    UseDomainMethod,
    /// The person adds the method through the emailed link; an admin may still allow it.
    EmailLink,
    Restore,
    Allow,
    /// Every method was retired and none is left to restore: lift the retire-all.
    AllowAgain,
    /// Root: nothing can let this sign-in through.
    NotAllowed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct RefusedRow {
    pub key: String,
    pub email: String,
    pub name: Option<String>,
    pub member: bool,
    pub tried: NamedMethod,
    pub usual: Vec<PersonMethod>,
    pub reason: RefusedWhy,
    pub fix: Fix,
    pub first_at: i64,
    pub last_at: i64,
    pub attempts: u32,
    /// When this sign-in's emailed link went out; "Emailed a link" is shown only from it.
    pub link_sent_at: Option<i64>,
    /// A Native user, whose password keeps working once SSO is allowed.
    pub password: bool,
}

/// What the listing, refused list and actions read for one request.
pub struct Context {
    pub org: String,
    /// The acting admin's email; they may not retire their own last method.
    pub caller: String,
    pub scope: Scope,
    pub links: Vec<LinkedDomain>,
    pub bound: HashMap<String, String>,
    /// Connector ids the binding cache holds, offered when no connector policy is set.
    pub known: Vec<String>,
    pub accounts: BTreeMap<String, Account>,
    pub bindings: HashMap<String, CachedBindings>,
    pub members: HashSet<String>,
}

impl Context {
    pub async fn load(
        org: &str,
        caller: &str,
        scope: Scope,
        links: Vec<LinkedDomain>,
    ) -> anyhow::Result<Self> {
        // Any admin can make an org on Cloud; one that verified no domain reads no account.
        if matches!(&scope, Scope::Domains(domains) if domains.is_empty()) {
            return Ok(Self {
                org: org.to_string(),
                caller: normalize_email(caller),
                bound: HashMap::new(),
                known: Vec::new(),
                accounts: BTreeMap::new(),
                bindings: HashMap::new(),
                members: HashSet::new(),
                scope,
                links,
            });
        }
        let bindings: HashMap<String, CachedBindings> = db::sso_binding::list_by_email()
            .await?
            .into_iter()
            .collect();
        let mut ctx = Self {
            org: org.to_string(),
            caller: normalize_email(caller),
            bound: HashMap::new(),
            known: known_connectors(),
            accounts: sso_accounts(&bindings).await?,
            members: org_members(org).await?,
            scope,
            links,
            bindings,
        };
        // An instance admin links no domain; each listed one takes its verifying org's binding.
        let owners = if ctx.scope == Scope::All {
            let people = people_in(&ctx.directory(), &ctx.scope);
            instance_owners(ctx.domains(&people).into_iter().map(|(domain, ..)| domain)).await
        } else {
            link_owners(&ctx.links)
        };
        ctx.bound = bound_methods(&owners).await?;
        Ok(ctx)
    }

    pub fn directory(&self) -> Directory<'_> {
        Directory {
            accounts: &self.accounts,
            bindings: &self.bindings,
            members: &self.members,
        }
    }

    /// The covered domains the card lists, then failed ones the org lost authority over.
    pub fn domains(&self, people: &[Person]) -> Vec<(String, LinkState, Option<VerifiedVia>)> {
        if self.scope == Scope::All {
            let root = &config::get_config().auth.root_user_email;
            return instance_domains(people, root)
                .into_iter()
                .map(|d| (d, LinkState::Verified, None))
                .collect();
        }
        self.links
            .iter()
            .filter(|l| self.scope.covers_domain(&l.domain) || l.state == LinkState::Failed)
            .map(|l| (l.domain.clone(), l.state, Some(l.via)))
            .collect()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct RefusedRows {
    pub rows: Vec<RefusedRow>,
    /// Attempts the 1,000-per-domain cap pushed out in the last 30 days.
    pub dropped_attempts: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateOutcome {
    /// Names the account D3 tells, decided from the pair read under the email lock.
    Updated(Option<String>),
    NotFound,
    /// The target email has no users row, so the binding could name no account.
    NoAccount,
    /// The target email's users row changed while the update ran.
    AccountChanged,
}

/// Exact domain of an email, lowercased; `None` without a local part or a domain.
pub fn email_domain(email: &str) -> Option<String> {
    let email = normalize_email(email);
    let (local, domain) = email.rsplit_once('@')?;
    let domain = domain.trim_end_matches('.');
    (!local.is_empty() && !domain.is_empty()).then(|| domain.to_string())
}

/// The domains an instance admin sees: the users', plus root's, which lists no user but can hold
/// root's failed SSO sign-ins.
pub fn instance_domains(people: &[Person], root_email: &str) -> BTreeSet<String> {
    people
        .iter()
        .map(|p| p.email.as_str())
        .chain([root_email])
        .filter_map(email_domain)
        .collect()
}

/// Admins only; in `_meta` root, or an admin on Cloud, speaks for every domain, as
/// `sso_bindings` allows; others for the domains their org verified and the cache names it for.
pub fn scope_for(org: &str, caller: Caller, links: &[LinkedDomain]) -> Option<Scope> {
    match caller {
        Caller::Other => None,
        Caller::Root if org == META_ORG_ID => Some(Scope::All),
        _ if org == META_ORG_ID => cfg!(feature = "cloud").then_some(Scope::All),
        _ => Some(Scope::Domains(
            links
                .iter()
                .filter(|l| {
                    l.state == LinkState::Verified && l.verified_org.as_deref() == Some(org)
                })
                .map(|l| l.domain.to_ascii_lowercase())
                .collect(),
        )),
    }
}

/// What fixes a refused sign-in; the UI never decides it. `link_sent` is the record's own
/// send, never SMTP's state now, so a refusal made while email was off never reads as emailed.
pub fn fix_for(
    why: RefusedWhy,
    domain_method: Option<&str>,
    tried: &str,
    link_sent: bool,
    restorable: bool,
) -> Fix {
    match why {
        RefusedWhy::RootUser => Fix::NotAllowed,
        RefusedWhy::AllRetired if !restorable => Fix::AllowAgain,
        RefusedWhy::RetiredMethod | RefusedWhy::AllRetired => Fix::Restore,
        _ if allow_offered(domain_method, tried, link_sent) => Fix::Allow,
        _ if domain_method.is_some_and(|bound| bound != tried) => Fix::UseDomainMethod,
        _ => Fix::EmailLink,
    }
}

/// Allow is only for someone who cannot self-serve: no emailed link, and the domain binds no
/// other connector than the one they tried.
pub fn allow_offered(domain_method: Option<&str>, tried: &str, link_sent: bool) -> bool {
    !link_sent && domain_allows(domain_method, tried)
}

/// The domain binds no other connector than the one tried, so an admin may add it.
pub fn domain_allows(domain_method: Option<&str>, tried: &str) -> bool {
    domain_method.is_none_or(|bound| bound == tried)
}

/// One person's methods by connector: active when any identity through it is live.
pub fn person_methods(
    cached: Option<&CachedBindings>,
    account_id: Option<&str>,
) -> Vec<PersonMethod> {
    let mut by_connector: BTreeMap<&str, (bool, i64)> = BTreeMap::new();
    let none = CachedBindings::default();
    let held = cached.unwrap_or(&none);
    for binding in held
        .bindings
        .iter()
        .filter(|b| made_for(held, b, account_id))
    {
        let live = binding.state.is_live();
        if !live && binding.state != BindingState::Retired {
            continue;
        }
        let entry = by_connector
            .entry(binding.identity.connector_id.as_str())
            .or_insert((false, binding.created_at));
        entry.0 |= live;
        entry.1 = entry.1.min(binding.created_at);
    }
    by_connector
        .into_iter()
        .map(|(id, (live, since))| PersonMethod {
            id: id.to_string(),
            name: id.to_string(),
            state: if live {
                MethodState::Active
            } else {
                MethodState::Retired
            },
            since,
        })
        .collect()
}

/// Everyone SSO can sign in as at a covered domain, Native users too, sorted by name then email.
pub fn people_in(dir: &Directory<'_>, scope: &Scope) -> Vec<Person> {
    let mut people: Vec<Person> = dir
        .accounts
        .iter()
        .filter(|(email, _)| scope.covers(email))
        .map(|(email, account)| {
            let cached = dir.bindings.get(email);
            Person {
                email: email.clone(),
                name: account.name.clone(),
                member: dir.members.contains(email),
                locked: account
                    .id
                    .as_deref()
                    .is_some_and(|id| cached.is_some_and(|c| c.all_retired(id))),
                methods: person_methods(cached, account.id.as_deref()),
                password: account.password,
                other_orgs: 0,
            }
        })
        .collect();
    people.sort_by(|a, b| {
        let key = |p: &Person| p.name.clone().unwrap_or_default().to_lowercase();
        key(a).cmp(&key(b)).then_with(|| a.email.cmp(&b.email))
    });
    people
}

/// The users the list and its counts show: a Native user only once SSO was added for them.
pub fn with_sso(people: &[Person]) -> Vec<Person> {
    people
        .iter()
        .filter(|p| !p.password || !p.methods.is_empty())
        .cloned()
        .collect()
}

/// The domain card's numbers; methods sorted by holders, most first.
pub fn domain_counts(people: &[Person], domain: &str, refused: usize) -> Counts {
    let mut by_method: BTreeMap<&str, MethodCount> = BTreeMap::new();
    let mut counts = Counts {
        refused,
        ..Default::default()
    };
    for person in people
        .iter()
        .filter(|p| email_domain(&p.email).as_deref() == Some(domain))
    {
        counts.people += 1;
        let active: Vec<&PersonMethod> = person
            .methods
            .iter()
            .filter(|m| m.state == MethodState::Active)
            .collect();
        if active.is_empty() {
            counts.no_method += 1;
        }
        for method in &active {
            let entry = by_method
                .entry(method.id.as_str())
                .or_insert_with(|| MethodCount {
                    id: method.id.clone(),
                    name: method.name.clone(),
                    ..Default::default()
                });
            entry.people += 1;
            entry.only += usize::from(active.len() == 1);
        }
    }
    counts.by_method = by_method.into_values().collect();
    counts
        .by_method
        .sort_by(|a, b| b.people.cmp(&a.people).then_with(|| a.name.cmp(&b.name)));
    counts
}

/// Applies the table's filters and one page of `query`.
pub fn filter_page(people: Vec<Person>, query: &ListQuery) -> (Vec<Person>, usize, Option<usize>) {
    let domain = query.domain.as_deref().map(str::to_ascii_lowercase);
    let q = query.q.as_deref().map(|q| q.trim().to_lowercase());
    let active = |p: &Person, id: Option<&str>| {
        p.methods
            .iter()
            .any(|m| m.state == MethodState::Active && id.is_none_or(|id| m.id == id))
    };
    let matching: Vec<Person> = people
        .into_iter()
        .filter(|p| domain.is_none() || email_domain(&p.email) == domain)
        .filter(|p| query.method.as_deref().is_none_or(|id| active(p, Some(id))))
        .filter(|p| match query.state.as_deref() {
            Some("active") => active(p, None),
            Some("retired") => p.methods.iter().any(|m| m.state == MethodState::Retired),
            Some("none") => !active(p, None),
            Some("only") => {
                p.methods
                    .iter()
                    .filter(|m| m.state == MethodState::Active)
                    .count()
                    == 1
            }
            _ => true,
        })
        .filter(|p| {
            q.as_deref().is_none_or(|q| {
                q.is_empty()
                    || p.email.contains(q)
                    || p.name
                        .as_deref()
                        .is_some_and(|n| n.to_lowercase().contains(q))
            })
        })
        .collect();
    let total = matching.len();
    let start = query.cursor.unwrap_or(0).min(total);
    let limit = query.limit.unwrap_or(PAGE_LIMIT).clamp(1, MAX_PAGE_LIMIT);
    let page: Vec<Person> = matching.into_iter().skip(start).take(limit).collect();
    let next = (start + page.len() < total).then_some(start + page.len());
    (page, total, next)
}

/// Who a retire touches and what it does to each; out-of-scope and unknown emails are counted,
/// never written.
pub fn plan_retire(
    request: &RetireRequest,
    scope: &Scope,
    caller: &str,
    dir: &Directory<'_>,
) -> Result<(Vec<RetireTarget>, RetireOutcome), ActionError> {
    let domain = request.domain.trim().to_ascii_lowercase();
    if !scope.covers_domain(&domain) {
        return Err(ActionError::Forbidden);
    }
    if request.all && request.method.is_none() {
        return Err(ActionError::BadRequest(
            "name the method to revoke for the whole domain",
        ));
    }
    if !request.all && request.emails.is_empty() {
        return Err(ActionError::BadRequest("name users or set all"));
    }
    let mut outcome = RetireOutcome::default();
    let emails: BTreeSet<String> = if request.all {
        dir.accounts
            .keys()
            .filter(|email| email_domain(email).as_deref() == Some(domain.as_str()))
            .cloned()
            .collect()
    } else {
        request.emails.iter().map(|e| normalize_email(e)).collect()
    };
    let mut targets = Vec::new();
    for email in emails {
        if email_domain(&email).as_deref() != Some(domain.as_str()) || !scope.covers(&email) {
            outcome.out_of_scope += 1;
            continue;
        }
        let Some(account) = dir.accounts.get(&email) else {
            outcome.no_account += 1;
            continue;
        };
        let account_id = account.id.clone();
        let none = CachedBindings::default();
        let held = dir.bindings.get(&email).unwrap_or(&none);
        let method = request.method.as_deref();
        let Some(target) = retire_target(method, email, account_id, held) else {
            continue;
        };
        if target.email == normalize_email(caller) && !target.keeps_active {
            return Err(ActionError::BadRequest(
                "You can't revoke your own last sign-in method",
            ));
        }
        targets.push(target);
    }
    Ok((targets, outcome))
}

/// Names come from IdP claims: control characters go and the length is capped.
pub fn clean_text(text: &str, max_chars: usize) -> String {
    let cleaned: String = text
        .chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect();
    cleaned.trim().to_string()
}

/// A write goes ahead only while the caller still speaks for the target's domain, re-read just
/// before it.
pub fn write_allowed(scope: &Scope, email: &str, verified_now: bool) -> bool {
    scope.covers(email) && (*scope == Scope::All || verified_now)
}

/// Org admins restore only what an org admin retired; an instance admin restores any.
pub fn restorable(binding: &Binding, scope: &Scope, org_retired: &[String]) -> bool {
    binding.state == BindingState::Retired
        && (*scope == Scope::All || org_retired.contains(&binding.identity.id()))
}

/// Lifting a retire-all is for someone with no retired method to restore; an org admin lifts
/// only one an org admin set.
pub fn may_allow_again(
    held: &CachedBindings,
    account_id: &str,
    scope: &Scope,
) -> Result<(), ActionError> {
    if !held.locked(account_id) {
        return Err(ActionError::NotFound);
    }
    let retired = held
        .bindings
        .iter()
        .any(|b| held.counts(b, account_id) && b.state == BindingState::Retired);
    if retired {
        return Err(ActionError::BadRequest("restore a revoked method instead"));
    }
    if !lifts_lock(held, account_id, scope) {
        return Err(ActionError::Forbidden);
    }
    Ok(())
}

/// Whether the caller may lift the account's retire-all: an org admin only one an org admin set.
pub fn lifts_lock(held: &CachedBindings, account_id: &str, scope: &Scope) -> bool {
    *scope == Scope::All || !held.locked(account_id) || held.retired_all_by_org
}

/// Allow is for a refusal the domain's method does not fix: the only way in without an emailed
/// link, a second one for a link that does not arrive; never one the domain rule refused.
pub fn allowable(reason: RefusedReason, fix: Fix) -> bool {
    matches!(fix, Fix::Allow | Fix::EmailLink) && reason != RefusedReason::DomainMethod
}

/// The audit target: the method, then the people, the first 50 named.
pub fn audit_target(method: Option<&str>, emails: &[String]) -> String {
    let mut named = emails
        .iter()
        .take(AUDIT_EMAILS)
        .map(|email| audit_value(email))
        .collect::<Vec<_>>()
        .join(", ");
    if emails.len() > AUDIT_EMAILS {
        named.push_str(&format!(" and {} more", emails.len() - AUDIT_EMAILS));
    }
    let method = method.map_or_else(|| "all methods".to_string(), audit_value);
    format!("{method}: {named}")
}

/// A request string as an audit record keeps it: no control characters, capped.
pub fn audit_value(text: &str) -> String {
    clean_text(text, MAX_AUDIT_VALUE)
}

/// The tab's data: domain cards, one page of people, and the methods a domain can use.
pub async fn list(ctx: &Context, query: &ListQuery) -> anyhow::Result<Listing> {
    let everyone = people_in(&ctx.directory(), &ctx.scope);
    let people = with_sso(&everyone);
    let now = now_micros();
    let mut domains = Vec::new();
    // Native users' domains are listed too, so their failed sign-ins can be allowed.
    for (domain, state, via) in ctx.domains(&everyone) {
        let covered = ctx.scope.covers_domain(&domain) && state == LinkState::Verified;
        let refused = if covered {
            db::sso_refused::list(&domain, now).await?.records.len()
        } else {
            0
        };
        let counts = if covered {
            domain_counts(&people, &domain, refused)
        } else {
            Counts::default()
        };
        if ctx.scope == Scope::All && counts.people == 0 && counts.refused == 0 {
            continue;
        }
        domains.push(DomainSummary {
            counts,
            domain_method: ctx.bound.get(&domain).map(|id| NamedMethod {
                id: id.clone(),
                name: id.clone(),
            }),
            domain,
            state,
            verified_via: via,
        });
    }
    let (people, total, next_cursor) = filter_page(people, query);
    let people = with_other_orgs(&ctx.org, people).await?;
    Ok(Listing {
        domains,
        people,
        total,
        next_cursor,
        methods: available_methods(&ctx.org, &ctx.known),
        email_link: config::meta::sso::email_links_unavailable().is_none(),
        email_link_issue: config::meta::sso::email_links_unavailable().map(EmailLinkIssue::of),
        email_link_failed_at: config::meta::sso::email_links_failed_at(),
    })
}

/// Counts each listed user's other orgs, for the page only: one read per user shown.
pub async fn with_other_orgs(org: &str, mut people: Vec<Person>) -> anyhow::Result<Vec<Person>> {
    for person in &mut people {
        let orgs = infra::table::org_users::list_org_ids_by_user_on_writer(&person.email).await?;
        person.other_orgs = orgs.iter().filter(|id| id.as_str() != org).count();
    }
    Ok(people)
}

/// Refused sign-ins at the covered domains, or one of them, newest first.
pub async fn refused(ctx: &Context, domain: Option<&str>) -> anyhow::Result<RefusedRows> {
    let people = people_in(&ctx.directory(), &ctx.scope);
    let now = now_micros();
    let mut records = Vec::new();
    let mut dropped_attempts = 0;
    for (name, state, _) in ctx.domains(&people) {
        let wanted = domain.is_none_or(|d| d.eq_ignore_ascii_case(&name));
        if wanted && state == LinkState::Verified && ctx.scope.covers_domain(&name) {
            let listed = db::sso_refused::list(&name, now).await?;
            records.extend(listed.records);
            dropped_attempts += listed.dropped_attempts;
        }
    }
    records.sort_by_key(|r| std::cmp::Reverse(r.last_at));
    Ok(RefusedRows {
        rows: refused_rows(records, &people, &ctx.bound, is_root),
        dropped_attempts,
    })
}

/// The refused record behind `key` at a covered domain, with the fix the list shows for it.
pub async fn refused_by_key(
    ctx: &Context,
    key: &str,
) -> anyhow::Result<Option<(RefusedSignIn, Fix)>> {
    let people = people_in(&ctx.directory(), &ctx.scope);
    for (domain, state, _) in ctx.domains(&people) {
        if state != LinkState::Verified || !ctx.scope.covers_domain(&domain) {
            continue;
        }
        let Some(record) = db::sso_refused::get(&domain, key).await? else {
            continue;
        };
        let row = refused_rows(vec![record.clone()], &people, &ctx.bound, is_root);
        return Ok(row.first().map(|row| (record, row.fix)));
    }
    Ok(None)
}

/// Connector ids the node's binding cache holds, rebuilt from memory at most every five minutes,
/// so no request walks every binding; a connector shows once someone signed in through it.
pub fn known_connectors() -> Vec<String> {
    let now = now_micros();
    let mut known = KNOWN_CONNECTORS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if now - known.0 >= CONNECTORS_REFRESH_MICROS {
        let ids = db::sso_binding::cached_connector_ids();
        *known = (now, ids.into_iter().collect());
    }
    known.1.clone()
}

/// Connectors that may add people to `org`, by id: the policy's, or with no policy every known one.
pub fn available_methods(org: &str, known: &[String]) -> Vec<NamedMethod> {
    #[cfg(feature = "enterprise")]
    let ids: Vec<String> = {
        let policies = o2_dex::config::connector_policy();
        let dex = o2_dex::config::get_config();
        let exchange = dex.token_exchange_connector_id.as_str();
        if policies.is_empty() {
            known.iter().filter(|id| *id != exchange).cloned().collect()
        } else {
            policies
                .iter()
                .filter(|p| p.id != exchange && p.allows_org(org, &dex.default_org))
                .map(|p| p.id.clone())
                .collect()
        }
    };
    #[cfg(not(feature = "enterprise"))]
    let ids: Vec<String> = {
        let _ = org;
        known.to_vec()
    };
    let mut methods: Vec<NamedMethod> = ids
        .into_iter()
        .filter(|id| id != DEX_PASSWORD_CONNECTOR)
        .map(|id| NamedMethod {
            name: id.clone(),
            id,
        })
        .collect();
    methods.sort_by(|a, b| a.id.cmp(&b.id));
    methods
}

/// Retires the planned identities; an account that changed since the plan is skipped.
pub async fn retire(
    ctx: &Context,
    targets: Vec<RetireTarget>,
    mut outcome: RetireOutcome,
) -> anyhow::Result<RetireOutcome> {
    for target in targets {
        let keys = [LockKey::Email(&target.email)];
        db::sso_lock::serialized(&keys, retire_one(ctx, &target, &mut outcome)).await?;
    }
    Ok(outcome)
}

/// Binds the email's retired identities through `method` again and lifts an admin's retire-all.
pub async fn restore(ctx: &Context, email: &str, method: &str) -> Result<(), ActionError> {
    let email = normalize_email(email);
    under_email_lock(&email, restore_held(ctx, &email, method)).await
}

/// Lifts an admin's retire-all of someone who has no retired method to restore.
pub async fn allow_again(ctx: &Context, email: &str) -> Result<(), ActionError> {
    let email = normalize_email(email);
    under_email_lock(&email, allow_again_held(ctx, &email)).await
}

/// A rename moves the pair to another email; a reinstate binds a retired pair again and lifts
/// an admin's retire-all.
pub async fn update_binding(
    identity: &Identity,
    email: Option<&str>,
    reinstate: bool,
) -> anyhow::Result<UpdateOutcome> {
    let Some((mut binding, revision)) = db::sso_binding::get_pair(identity).await? else {
        return Ok(UpdateOutcome::NotFound);
    };
    let from = binding.email.clone();
    let notify = admin_update_recipient(&from, binding.state, email, reinstate);
    binding = admin_updated(binding, email, reinstate);
    // Made for the email's current row, not a deleted one.
    let Some(account_id) = infra::table::users::get_id_by_email(&binding.email).await? else {
        return Ok(UpdateOutcome::NoAccount);
    };
    binding.account_id = Some(account_id);
    binding.updated_at = now_micros();
    if !same_account(&binding).await? {
        return Ok(UpdateOutcome::AccountChanged);
    }
    let written = db::sso_binding::commit(&binding, Some(revision), EmailGuard::Latest).await?
        == WriteOutcome::Written;
    if written && binding.email != from {
        db::sso_binding::unlist_pair(&from, identity).await?;
    }
    if written && reinstate {
        db::sso_binding::set_retired_all(&binding.email, None, false).await?;
    }
    Ok(if written {
        UpdateOutcome::Updated(notify)
    } else {
        UpdateOutcome::NotFound
    })
}

/// Whether the binding's email still has the users row it names, re-read just before its write.
pub async fn same_account(binding: &Binding) -> anyhow::Result<bool> {
    Ok(infra::table::users::get_id_by_email(&binding.email).await? == binding.account_id)
}

/// The refused list of the covered domains, newest first.
pub fn refused_rows(
    records: Vec<RefusedSignIn>,
    people: &[Person],
    bound: &HashMap<String, String>,
    is_root: impl Fn(&str) -> bool,
) -> Vec<RefusedRow> {
    let by_email: HashMap<&str, &Person> = people.iter().map(|p| (p.email.as_str(), p)).collect();
    records
        .into_iter()
        .map(|record| {
            let person = by_email.get(record.email.as_str());
            let tried = record.identity.connector_id.clone();
            let password = person.is_some_and(|p| p.password);
            let why = match record.reason {
                _ if is_root(&record.email) => RefusedWhy::RootUser,
                _ if person.is_some_and(|p| p.locked) => RefusedWhy::AllRetired,
                RefusedReason::OtherMethod
                    if password && person.is_some_and(|p| p.methods.is_empty()) =>
                {
                    RefusedWhy::NativeUser
                }
                RefusedReason::OtherMethod => RefusedWhy::OtherMethod,
                RefusedReason::DomainMethod => RefusedWhy::DomainMethod,
                RefusedReason::RetiredMethod => RefusedWhy::RetiredMethod,
            };
            let domain_method = bound.get(&record.domain).map(String::as_str);
            let restorable =
                person.is_some_and(|p| p.methods.iter().any(|m| m.state == MethodState::Retired));
            RefusedRow {
                key: record.key(),
                name: person.and_then(|p| p.name.clone()),
                member: person.is_some_and(|p| p.member),
                tried: NamedMethod {
                    name: tried.clone(),
                    id: tried.clone(),
                },
                usual: person.map(|p| p.methods.clone()).unwrap_or_default(),
                reason: why,
                fix: fix_for(
                    why,
                    domain_method,
                    &tried,
                    record.link_sent_at.is_some(),
                    restorable,
                ),
                first_at: record.first_at,
                last_at: record.last_at,
                attempts: record.attempts,
                link_sent_at: record.link_sent_at,
                password,
                email: record.email,
            }
        })
        .collect()
}

/// Root by the root cache or the configured root email.
pub fn is_root(email: &str) -> bool {
    db::user::is_root_user(email)
        || email.eq_ignore_ascii_case(&config::get_config().auth.root_user_email)
}

/// Lets one refused identity in where the domain's method does not fix it; never root.
pub async fn allow(ctx: &Context, record: &RefusedSignIn, fix: Fix) -> Result<(), ActionError> {
    let keys = [
        LockKey::Domain(&record.domain),
        LockKey::Email(&record.email),
    ];
    db::sso_lock::serialized(&keys, async { Ok(allow_held(ctx, record, fix).await) }).await?
}

/// Binds an identity an instance admin names to its email's row, for a sign-in no emailed link
/// can fix, such as a password account without SMTP; never to root.
pub async fn allow_identity(
    email: &str,
    identity: &Identity,
    subject_kind: SubjectKind,
) -> Result<(), ActionError> {
    let email = normalize_email(email);
    let Some(domain) = email_domain(&email) else {
        return Err(ActionError::BadRequest("the email has no domain"));
    };
    let keys = [LockKey::Domain(&domain), LockKey::Email(&email)];
    let held = allow_identity_held(&email, &domain, identity, subject_kind);
    db::sso_lock::serialized(&keys, async { Ok(held.await) }).await?
}

/// Records a refused sign-in at a domain an org verified, or any domain on self-hosted.
pub async fn record_refused_sign_in(
    email: &str,
    identity: &Identity,
    subject_kind: SubjectKind,
    reason: RefusedReason,
    link_sent: bool,
) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let Some(domain) = email_domain(&email) else {
        return Ok(());
    };
    if !domain_is_verified(&domain).await? {
        return Ok(());
    }
    let now = now_micros();
    let attempt = RefusedSignIn {
        email,
        domain,
        identity: identity.clone(),
        subject_kind,
        reason,
        first_at: now,
        last_at: now,
        attempts: 1,
        link_sent_at: link_sent.then_some(now),
    };
    db::sso_refused::record(attempt, now).await
}

/// A sign-in that went through drops its refusal.
pub async fn forget_refused_sign_in(email: &str, identity: &Identity) -> anyhow::Result<()> {
    db::sso_refused::forget(email, identity).await
}

pub async fn caller_role(org: &str, email: &str) -> Caller {
    if db::user::is_root_user(email) {
        return Caller::Root;
    }
    match crate::users::get_user(Some(org), email).await {
        Some(user)
            if matches!(
                user.role,
                config::meta::user::UserRole::Admin | config::meta::user::UserRole::Root
            ) =>
        {
            Caller::Admin
        }
        _ => Caller::Other,
    }
}

/// The org's linked domains with the org the shared cache names for each; none on self-hosted.
pub async fn linked_domains(org: &str) -> anyhow::Result<Vec<LinkedDomain>> {
    #[cfg(feature = "cloud")]
    {
        use infra::table::org_domain_ownership::OwnershipState;

        let mut links = Vec::new();
        for record in crate::org_domain_ownership::get_domains_for_org(org).await? {
            let domain = record.domain.to_ascii_lowercase();
            let state = match record.verification_state {
                s if s == OwnershipState::Verified as i32 => LinkState::Verified,
                s if s == OwnershipState::Failed as i32 => LinkState::Failed,
                _ => LinkState::Pending,
            };
            let verified_org =
                crate::org_domain_ownership::get_verified_org_for_domain(&domain).await?;
            links.push(LinkedDomain {
                domain,
                state,
                via: if record.meta_mapped {
                    VerifiedVia::Openobserve
                } else {
                    VerifiedVia::Dns
                },
                verified_org,
            });
        }
        Ok(links)
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = org;
        Ok(Vec::new())
    }
}

/// The connector each `(domain, verifying org)` is bound to, from that org's settings.
pub async fn bound_methods(owners: &[(String, String)]) -> anyhow::Result<HashMap<String, String>> {
    #[cfg(feature = "cloud")]
    {
        let mut bound = HashMap::new();
        for (domain, org) in owners {
            let settings = db::organization::get_org_setting(org).await?;
            if let Some(found) = settings
                .sso_domain_connectors
                .into_iter()
                .find(|b| b.domain.eq_ignore_ascii_case(domain))
            {
                bound.insert(domain.clone(), found.connector_id);
            }
        }
        Ok(bound)
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = owners;
        Ok(HashMap::new())
    }
}

/// The verified links of the caller's org, each with the org that verified it.
pub fn link_owners(links: &[LinkedDomain]) -> Vec<(String, String)> {
    links
        .iter()
        .filter(|l| l.state == LinkState::Verified)
        .filter_map(|l| Some((l.domain.clone(), l.verified_org.clone()?)))
        .collect()
}

/// The org that verified each domain, from the node's ownership cache alone, so a domain nobody
/// verified, such as a mail provider's, costs no query.
pub async fn instance_owners(domains: impl IntoIterator<Item = String>) -> Vec<(String, String)> {
    #[cfg(feature = "cloud")]
    {
        let mut owners = Vec::new();
        for domain in domains {
            if let Some(org) = crate::org_domain_ownership::get_cached_org_for_domain(&domain).await
            {
                owners.push((domain, org));
            }
        }
        owners
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = domains;
        Vec::new()
    }
}

/// Every account but root by normalized email, with its users row id where the binding store
/// read one; Native users are marked.
pub async fn sso_accounts(
    bindings: &HashMap<String, CachedBindings>,
) -> anyhow::Result<BTreeMap<String, Account>> {
    let mut accounts = BTreeMap::new();
    for user in db::user::list_users(None).await? {
        if user.is_root {
            continue;
        }
        let email = normalize_email(&user.email);
        let name = clean_text(&format!("{} {}", user.first_name, user.last_name), MAX_NAME);
        let id = bindings.get(&email).and_then(|c| c.account_id.clone());
        accounts.insert(
            email,
            Account {
                id,
                name: (!name.is_empty()).then_some(name),
                password: !user.user_type.is_external(),
            },
        );
    }
    Ok(accounts)
}

pub async fn org_members(org: &str) -> anyhow::Result<HashSet<String>> {
    Ok(db::org_users::list_users_by_org(org)
        .await?
        .into_iter()
        .map(|member| normalize_email(&member.email))
        .collect())
}

fn retire_target(
    method: Option<&str>,
    email: String,
    account_id: Option<String>,
    held: &CachedBindings,
) -> Option<RetireTarget> {
    let live: Vec<&Binding> = held
        .bindings
        .iter()
        .filter(|b| made_for(held, b, account_id.as_deref()) && b.state.is_live())
        .collect();
    let identities: Vec<Identity> = live
        .iter()
        .filter(|b| method.is_none_or(|m| b.identity.connector_id == m))
        .map(|b| b.identity.clone())
        .collect();
    let lock = method.is_none();
    let takes_one = lock || !identities.is_empty();
    // A method already retired is planned too: a retry may still owe the cut-off that follows it.
    if !takes_one && retired_at(held, method, account_id.as_deref()).is_none() {
        return None;
    }
    let keeps_active = !takes_one || live.len() > identities.len();
    Some(RetireTarget {
        email,
        method: method.map(str::to_string),
        account_id,
        identities,
        lock,
        keeps_active,
    })
}

/// When the account's retired identities through `method` were last retired.
fn retired_at(
    held: &CachedBindings,
    method: Option<&str>,
    account_id: Option<&str>,
) -> Option<i64> {
    held.bindings
        .iter()
        .filter(|b| made_for(held, b, account_id) && b.state == BindingState::Retired)
        .filter(|b| method == Some(b.identity.connector_id.as_str()))
        .filter_map(|b| b.retired_at)
        .max()
}

/// A binding counts for the account by its key, or by the row when it has none.
fn made_for(held: &CachedBindings, binding: &Binding, account_id: Option<&str>) -> bool {
    account_id.is_none_or(|id| held.counts(binding, id))
}

/// The pair an admin's update writes: moved to `email`, or reinstated. An admin placed it, so it
/// is never a first sighting that conflicts with the receiver's own.
fn admin_updated(mut binding: Binding, email: Option<&str>, reinstate: bool) -> Binding {
    if let Some(email) = email {
        binding.email = normalize_email(email);
    }
    if reinstate {
        binding.state = BindingState::Bound;
        binding.bind_method = BindMethod::Admin;
        binding.moved_to = None;
    }
    binding.first = false;
    binding
}

/// The account an admin's rename or reinstate newly binds an identity to; none when the
/// identity ends unusable or stays live with the account that already held it.
fn admin_update_recipient(
    from: &str,
    state: BindingState,
    to: Option<&str>,
    reinstate: bool,
) -> Option<String> {
    let to = to.map_or_else(|| from.to_string(), normalize_email);
    let live = state.is_live();
    ((reinstate || live) && (to != from || !live)).then_some(to)
}

/// One retire target, under its email's writer lock so no sign-in or link commits in between.
async fn retire_one(
    ctx: &Context,
    target: &RetireTarget,
    outcome: &mut RetireOutcome,
) -> anyhow::Result<()> {
    if !still_covers(&ctx.org, &ctx.scope, &target.email).await? {
        outcome.out_of_scope += 1;
        return Ok(());
    }
    let current = infra::table::users::get_id_by_email(&target.email).await?;
    if current.is_none() || target.account_id.is_some() && current != target.account_id {
        outcome.account_changed += 1;
        return Ok(());
    }
    // Re-planned under the lock: a link that committed after the listing loaded is retired too.
    let held = db::sso_binding::load(&target.email).await?;
    let replanned = retire_target(
        target.method.as_deref(),
        target.email.clone(),
        target.account_id.clone(),
        &held,
    );
    let Some(target) = replanned else {
        return Ok(());
    };
    let target = &target;
    if target.email == ctx.caller && !target.keeps_active {
        outcome.account_changed += 1;
        return Ok(());
    }
    // An earlier call retired the method, so only its owed cut-off or eviction is repaired here.
    if target.identities.is_empty() && !target.lock {
        if cut_off_owed(&held, target).await? {
            db::mcp_policy::revoke_sign_ins(&target.email, now_micros()).await?;
        } else {
            // The last cut-off may have landed and only its eviction failed.
            let cut_off = infra::mcp_oauth::policy::user_cut_off_key(&target.email)?;
            infra::mcp_oauth::cache::forget_everywhere(&[cut_off]).await?;
        }
        return Ok(());
    }
    let retirement = db::sso_binding::Retirement {
        identities: &target.identities,
        by_org: Some(ctx.scope != Scope::All),
        all_of: current.as_deref().filter(|_| target.lock),
    };
    // Before the retire, so a failure in between leaves no app connected. A restore leaves it, so
    // the apps connected under the revoked sign-in stay ended.
    db::mcp_policy::revoke_sign_ins(&target.email, now_micros()).await?;
    db::sso_binding::retire(&target.email, retirement).await?;
    // Again once retired: the method still signed people in, and connected apps, until then.
    db::mcp_policy::revoke_sign_ins(&target.email, now_micros()).await?;
    outcome.retired += target.identities.len();
    outcome.people += 1;
    outcome.left_without_method += usize::from(!target.keeps_active);
    Ok(())
}

/// Whether a revoke failed between the retirement and its last cut-off. With no cut-off at all, an
/// older build or a method move retired it, and the person's apps stay.
async fn cut_off_owed(held: &CachedBindings, target: &RetireTarget) -> anyhow::Result<bool> {
    let (method, account_id) = (target.method.as_deref(), target.account_id.as_deref());
    let retired = retired_at(held, method, account_id);
    let email = &target.email;
    let cut_offs = infra::mcp_oauth::policy::user_cut_offs(std::slice::from_ref(email)).await?;
    Ok(cut_offs.get(email).is_some_and(|at| Some(*at) <= retired))
}

async fn restore_held(ctx: &Context, email: &str, method: &str) -> Result<(), ActionError> {
    let email = normalize_email(email);
    if !still_covers(&ctx.org, &ctx.scope, &email).await? {
        return Err(ActionError::Forbidden);
    }
    let Some(account_id) = infra::table::users::get_id_by_email(&email)
        .await
        .map_err(anyhow::Error::from)?
    else {
        return Err(ActionError::NotFound);
    };
    let held = db::sso_binding::load(&email).await?;
    let through: Vec<&Binding> = held
        .bindings
        .iter()
        .filter(|b| held.counts(b, &account_id))
        .filter(|b| b.state == BindingState::Retired && b.identity.connector_id == method)
        .collect();
    if through.is_empty() {
        return Err(ActionError::NotFound);
    }
    let retired: Vec<Identity> = through
        .into_iter()
        .filter(|b| restorable(b, &ctx.scope, &held.org_retired))
        .map(|b| b.identity.clone())
        .collect();
    // A restore lifts the retire-all too, so an org admin never restores past an instance admin's.
    if retired.is_empty() || !lifts_lock(&held, &account_id, &ctx.scope) {
        return Err(ActionError::Forbidden);
    }
    for identity in &retired {
        match update_binding(identity, None, true).await? {
            UpdateOutcome::Updated(_) => {}
            UpdateOutcome::NotFound => return Err(ActionError::NotFound),
            UpdateOutcome::NoAccount | UpdateOutcome::AccountChanged => {
                return Err(ActionError::Conflict);
            }
        }
        db::sso_refused::forget(&email, identity).await?;
    }
    db::sso_binding::note_retired(&email, &retired, false).await?;
    crate::sso_mail::notify_method_added(&email, method, AddedHow::Admin, None);
    Ok(())
}

async fn allow_again_held(ctx: &Context, email: &str) -> Result<(), ActionError> {
    let email = normalize_email(email);
    if !still_covers(&ctx.org, &ctx.scope, &email).await? {
        return Err(ActionError::Forbidden);
    }
    let Some(account_id) = infra::table::users::get_id_by_email(&email)
        .await
        .map_err(anyhow::Error::from)?
    else {
        return Err(ActionError::NotFound);
    };
    let (held, seen) = db::sso_binding::load_snapshot(&email).await?;
    may_allow_again(&held, &account_id, &ctx.scope)?;
    if !db::sso_binding::lift_retired_all(&email, seen).await? {
        return Err(ActionError::Conflict);
    }
    Ok(())
}

async fn allow_held(ctx: &Context, record: &RefusedSignIn, fix: Fix) -> Result<(), ActionError> {
    if !still_covers(&ctx.org, &ctx.scope, &record.email).await? {
        return Err(ActionError::Forbidden);
    }
    if is_root(&record.email) {
        return Err(ActionError::Forbidden);
    }
    if !allowable(record.reason, fix) {
        return Err(ActionError::BadRequest("this sign-in is fixed another way"));
    }
    // Under the domain lock, from the primary: a connector bound since the list loaded wins.
    let (verified_org, bound) = domain_authority_primary(&record.domain).await?;
    if ctx.scope != Scope::All && verified_org.as_deref() != Some(ctx.org.as_str()) {
        return Err(ActionError::Forbidden);
    }
    if !domain_allows(bound.as_deref(), &record.identity.connector_id) {
        return Err(ActionError::BadRequest("this sign-in is fixed another way"));
    }
    let Some(account_id) = infra::table::users::get_id_by_email(&record.email)
        .await
        .map_err(anyhow::Error::from)?
    else {
        return Err(ActionError::NotFound);
    };
    let now = now_micros();
    let binding = Binding {
        identity: record.identity.clone(),
        email: record.email.clone(),
        state: BindingState::Bound,
        subject_kind: record.subject_kind,
        bind_method: BindMethod::Admin,
        remap_from: None,
        sign_up_token: None,
        account_key: None,
        row_region: None,
        rows: Default::default(),
        first: false,
        moved_to: None,
        retired_at: None,
        account_id: Some(account_id),
        created_at: now,
        updated_at: now,
    };
    if !same_account(&binding).await? {
        return Err(ActionError::Conflict);
    }
    match db::sso_binding::commit(&binding, None, EmailGuard::Latest).await? {
        WriteOutcome::Written => {
            db::sso_refused::forget(&record.email, &record.identity).await?;
            let connector = &record.identity.connector_id;
            crate::sso_mail::notify_method_added(&record.email, connector, AddedHow::Allowed, None);
            Ok(())
        }
        WriteOutcome::Changed => Err(ActionError::Conflict),
    }
}

async fn allow_identity_held(
    email: &str,
    domain: &str,
    identity: &Identity,
    subject_kind: SubjectKind,
) -> Result<(), ActionError> {
    let root_email = &config::get_config().auth.root_user_email;
    let user = infra::table::users::find_by_email(email)
        .await
        .map_err(anyhow::Error::from)?;
    let Some(user) = user else {
        return Err(ActionError::NotFound);
    };
    if user.is_root || db::user::is_root_user(email) || email.eq_ignore_ascii_case(root_email) {
        return Err(ActionError::Forbidden);
    }
    // Under the domain lock, from the primary: only the domain's bound connector adds identities.
    let (_, bound) = domain_authority_primary(domain).await?;
    if bound.is_some_and(|bound| bound != identity.connector_id) {
        return Err(ActionError::BadRequest("this sign-in is fixed another way"));
    }
    let Some(account_id) = infra::table::users::get_id_by_email(email)
        .await
        .map_err(anyhow::Error::from)?
    else {
        return Err(ActionError::NotFound);
    };
    let (held, _) = db::sso_binding::load_snapshot(email).await?;
    if held.locked(&account_id) {
        return Err(ActionError::Conflict);
    }
    let pair = db::sso_binding::get_pair(identity).await?;
    if pair
        .as_ref()
        .is_some_and(|(b, _)| b.state.is_live() && b.email != email)
    {
        return Err(ActionError::Conflict);
    }
    let now = now_micros();
    let binding = Binding {
        identity: identity.clone(),
        email: email.to_string(),
        state: BindingState::Bound,
        subject_kind,
        bind_method: BindMethod::Admin,
        remap_from: None,
        sign_up_token: None,
        account_key: None,
        row_region: None,
        rows: Default::default(),
        first: false,
        moved_to: None,
        retired_at: None,
        account_id: Some(account_id),
        created_at: now,
        updated_at: now,
    };
    if !same_account(&binding).await? {
        return Err(ActionError::Conflict);
    }
    let revision = pair.map(|(_, revision)| revision);
    match db::sso_binding::commit(&binding, revision, EmailGuard::Latest).await? {
        WriteOutcome::Written => {
            db::sso_refused::forget(email, identity).await?;
            let connector = &identity.connector_id;
            crate::sso_mail::notify_method_added(email, connector, AddedHow::Admin, None);
            Ok(())
        }
        WriteOutcome::Changed => Err(ActionError::Conflict),
    }
}

/// Runs an admin action under the email's writer lock; a lock that stays taken is `Busy`.
async fn under_email_lock<T>(
    email: &str,
    action: impl std::future::Future<Output = Result<T, ActionError>>,
) -> Result<T, ActionError> {
    db::sso_lock::serialized(&[LockKey::Email(email)], async { Ok(action.await) }).await?
}

async fn still_covers(org: &str, scope: &Scope, email: &str) -> anyhow::Result<bool> {
    if *scope == Scope::All || !scope.covers(email) {
        return Ok(write_allowed(scope, email, false));
    }
    let Some(domain) = email_domain(email) else {
        return Ok(false);
    };
    Ok(write_allowed(
        scope,
        email,
        domain_verified_by(org, &domain).await?,
    ))
}

/// Reads the link record and the shared cache again, not the copy the request started with.
async fn domain_verified_by(org: &str, domain: &str) -> anyhow::Result<bool> {
    #[cfg(feature = "cloud")]
    {
        use infra::table::org_domain_ownership::OwnershipState;

        let verified = crate::org_domain_ownership::get_domain_org_record(org, domain)
            .await?
            .is_some_and(|r| r.verification_state == OwnershipState::Verified as i32);
        Ok(verified
            && crate::org_domain_ownership::get_verified_org_for_domain(domain)
                .await?
                .as_deref()
                == Some(org))
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = (org, domain);
        Ok(false)
    }
}

/// The org that verified the domain and the connector it binds there, read from the primary.
async fn domain_authority_primary(
    domain: &str,
) -> anyhow::Result<(Option<String>, Option<String>)> {
    #[cfg(feature = "cloud")]
    {
        use infra::table::org_domain_ownership::get_verified_org_for_domain_primary;

        let Some(org) = get_verified_org_for_domain_primary(domain).await? else {
            return Ok((None, None));
        };
        let bound = db::organization::read_org_setting_primary(&org)
            .await?
            .sso_domain_connectors
            .into_iter()
            .find(|b| b.domain.eq_ignore_ascii_case(domain))
            .map(|b| b.connector_id);
        Ok((Some(org), bound))
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = domain;
        Ok((None, None))
    }
}

async fn domain_is_verified(domain: &str) -> anyhow::Result<bool> {
    #[cfg(feature = "cloud")]
    {
        Ok(
            crate::org_domain_ownership::get_verified_org_for_domain(domain)
                .await?
                .is_some(),
        )
    }
    #[cfg(not(feature = "cloud"))]
    {
        let _ = domain;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADMIN: &str = "admin@corp.example";

    /// `(email, member, [(connector, live)])`.
    type Seed<'a> = (&'a str, bool, &'a [(&'a str, bool)]);
    type Shown<'a> = (&'a str, bool, bool, Vec<(&'a str, MethodState)>);

    fn link(domain: &str, state: LinkState, via: VerifiedVia, org: Option<&str>) -> LinkedDomain {
        LinkedDomain {
            domain: domain.into(),
            state,
            via,
            verified_org: org.map(String::from),
        }
    }

    fn binding(email: &str, connector: &str, state: BindingState) -> Binding {
        Binding {
            identity: Identity {
                issuer: format!("dex:x#{connector}"),
                connector_id: connector.into(),
                subject: email.into(),
            },
            email: email.into(),
            state,
            subject_kind: SubjectKind::Upstream,
            bind_method: BindMethod::SignUp,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: Some(format!("id-{email}")),
            created_at: 10,
            updated_at: 10,
        }
    }

    struct World {
        accounts: BTreeMap<String, Account>,
        bindings: HashMap<String, CachedBindings>,
        members: HashSet<String>,
    }

    impl World {
        /// An email with no methods has no binding record; one starting `native` is a Native user.
        fn new(people: &[Seed<'_>]) -> Self {
            let mut world = Self {
                accounts: BTreeMap::new(),
                bindings: HashMap::new(),
                members: HashSet::new(),
            };
            for (email, member, methods) in people {
                let id = (!methods.is_empty()).then(|| format!("id-{email}"));
                let name = email.split('@').next().map(str::to_string);
                world.accounts.insert(
                    email.to_string(),
                    Account {
                        id,
                        name,
                        password: email.starts_with("native"),
                    },
                );
                if *member {
                    world.members.insert(email.to_string());
                }
                let state = |live| {
                    if live {
                        BindingState::Bound
                    } else {
                        BindingState::Retired
                    }
                };
                let bindings = methods
                    .iter()
                    .map(|(c, live)| binding(email, c, state(*live)))
                    .collect::<Vec<_>>();
                if !bindings.is_empty() {
                    world.bindings.insert(
                        email.to_string(),
                        CachedBindings {
                            bindings,
                            account_id: Some(format!("id-{email}")),
                            ..Default::default()
                        },
                    );
                }
            }
            world
        }

        fn dir(&self) -> Directory<'_> {
            Directory {
                accounts: &self.accounts,
                bindings: &self.bindings,
                members: &self.members,
            }
        }
    }

    fn acme() -> Scope {
        Scope::Domains(["acme.io".to_string()].into())
    }

    #[test]
    fn an_admin_speaks_only_for_domains_their_org_still_verifies() {
        use LinkState::*;
        use VerifiedVia::*;
        let links = [
            link("acme.io", Verified, Dns, Some("acme")),
            link("ACME.dev", Verified, Openobserve, Some("acme")),
            link("lost.io", Failed, Dns, None),
            link("pending.io", Pending, Dns, None),
            link("taken.io", Verified, Dns, Some("other")),
        ];
        let acme_domains = Scope::Domains(["acme.io", "acme.dev"].map(String::from).into());
        #[rustfmt::skip]
        let cases = [
            ("org admin: DNS and staff-mapped, not failed, pending or another org's", "acme", Caller::Admin, Some(acme_domains.clone())),
            ("root in a customer org", "acme", Caller::Root, Some(acme_domains)),
            ("member", "acme", Caller::Other, None),
            ("_meta root", META_ORG_ID, Caller::Root, Some(Scope::All)),
            ("_meta admin: every domain on Cloud only", META_ORG_ID, Caller::Admin, cfg!(feature = "cloud").then_some(Scope::All)),
            ("_meta member", META_ORG_ID, Caller::Other, None),
            ("an org with no verified domain", "other", Caller::Admin, Some(Scope::Domains(["taken.io".to_string()].into()))),
        ];
        for (name, org, caller, want) in cases {
            let links = if org == "other" {
                &links[4..]
            } else {
                &links[..]
            };
            assert_eq!(scope_for(org, caller, links), want, "{name}");
        }
        let scope = acme();
        #[rustfmt::skip]
        let emails = [
            ("exact", "a@acme.io", true),
            ("case and spaces", " A@ACME.IO ", true),
            ("subdomain", "a@eu.acme.io", false),
            ("parent", "a@io", false),
            ("no @", "acme.io", false),
            ("no local part", "@acme.io", false),
        ];
        for (name, email, want) in emails {
            assert_eq!(scope.covers(email), want, "{name}");
        }
        assert!(Scope::All.covers("a@any.where"));
    }

    #[test]
    fn a_retire_plans_only_in_scope_people_and_what_each_keeps() {
        let world = World::new(&[
            ("ana@acme.io", true, &[("okta", true), ("google", true)]),
            ("ben@acme.io", true, &[("google", true)]),
            ("cy@acme.io", false, &[("google", false)]),
            ("dee@acme.io", true, &[]),
            ("eve@other.io", true, &[("google", true)]),
        ]);
        let request = |method: Option<&str>, emails: &[&str], all| RetireRequest {
            domain: "acme.io".into(),
            method: method.map(String::from),
            emails: emails.iter().map(|e| e.to_string()).collect(),
            all,
        };
        let plan = |r: RetireRequest| {
            let (targets, outcome) = plan_retire(&r, &acme(), ADMIN, &world.dir()).unwrap();
            let shown: Vec<(String, usize, bool, bool)> = targets
                .into_iter()
                .map(|t| (t.email, t.identities.len(), t.lock, t.keeps_active))
                .collect();
            (shown, outcome.out_of_scope, outcome.no_account)
        };
        let t = |e: &str, n, lock, keeps| (e.to_string(), n, lock, keeps);
        #[rustfmt::skip]
        let cases = [
            ("one method of one person", request(Some("google"), &["ANA@acme.io"], false),
                (vec![t("ana@acme.io", 1, false, true)], 0, 0)),
            ("every method of one person locks them", request(None, &["ana@acme.io"], false),
                (vec![t("ana@acme.io", 2, true, false)], 0, 0)),
            ("retire all of someone with only retired methods still locks", request(None, &["cy@acme.io"], false),
                (vec![t("cy@acme.io", 0, true, false)], 0, 0)),
            ("google for the whole domain: live holders only", request(Some("google"), &[], true),
                (vec![t("ana@acme.io", 1, false, true), t("ben@acme.io", 1, false, false)], 0, 0)),
            ("retire all of someone who never held a method still locks", request(None, &["dee@acme.io"], false),
                (vec![t("dee@acme.io", 0, true, false)], 0, 0)),
            ("other domains and unknown people are counted, not written", request(Some("google"), &["eve@other.io", "zed@acme.io", "dee@acme.io"], false),
                (vec![], 1, 1)),
        ];
        for (name, r, want) in cases {
            assert_eq!(plan(r), want, "{name}");
        }
        // A retire-all plans the pair another region made for its own row of the account.
        let mut keyed = World::new(&[("fay@acme.io", true, &[("google", true)])]);
        if let Some(held) = keyed.bindings.get_mut("fay@acme.io") {
            held.account_key = Some("k".into());
            held.bindings[0].account_key = Some("k".into());
            held.bindings[0].row_region = Some("r1".into());
            held.bindings[0].account_id = Some("r1-row".into());
        }
        let fay = request(None, &["fay@acme.io"], false);
        let (targets, _) = plan_retire(&fay, &acme(), ADMIN, &keyed.dir()).unwrap();
        let shown: Vec<_> = targets
            .iter()
            .map(|t| (t.identities.len(), t.lock))
            .collect();
        assert_eq!(shown, [(1, true)], "another region's pair of the account");
        let refused =
            |r: RetireRequest, scope: Scope| plan_retire(&r, &scope, ADMIN, &world.dir()).err();
        let other = Scope::Domains(["other.io".to_string()].into());
        assert!(matches!(
            refused(request(Some("google"), &["ana@acme.io"], false), other),
            Some(ActionError::Forbidden)
        ));
        assert!(matches!(
            refused(request(None, &[], true), acme()),
            Some(ActionError::BadRequest(_))
        ));
        assert!(matches!(
            refused(request(Some("google"), &[], false), acme()),
            Some(ActionError::BadRequest(_))
        ));

        // An admin may not lock themselves out; another method of their own is fine.
        let as_caller =
            |r: RetireRequest, caller: &str| plan_retire(&r, &acme(), caller, &world.dir()).is_ok();
        #[rustfmt::skip]
        let own = [
            ("one of two methods", request(Some("google"), &["ana@acme.io"], false), "ana@acme.io", true),
            ("their only method", request(Some("google"), &["ben@acme.io"], false), "ben@acme.io", false),
            ("all of their methods", request(None, &["ana@acme.io"], false), "ANA@acme.io", false),
            ("a domain-wide retire that takes their only method", request(Some("google"), &[], true), "ben@acme.io", false),
            ("someone else's only method", request(Some("google"), &["ben@acme.io"], false), "ana@acme.io", true),
        ];
        for (name, r, caller, ok) in own {
            assert_eq!(as_caller(r, caller), ok, "{name}");
        }
    }

    #[test]
    fn writes_recheck_the_domain_and_never_reach_what_an_org_admin_may_not_touch() {
        #[rustfmt::skip]
        let writes = [
            ("verified at write time", acme(), "a@acme.io", true, true),
            ("failed re-verification since the list", acme(), "a@acme.io", false, false),
            ("target at a domain the org never verified", acme(), "a@other.io", true, false),
            ("instance admin, any domain", Scope::All, "a@other.io", false, true),
        ];
        for (name, scope, email, verified_now, want) in writes {
            assert_eq!(write_allowed(&scope, email, verified_now), want, "{name}");
        }

        let retired = binding("a@acme.io", "google", BindingState::Retired);
        let by_org = [retired.identity.id()];
        #[rustfmt::skip]
        let restores: [(&str, &Binding, Scope, &[String], bool); 4] = [
            ("org admin restores what an org admin retired", &retired, acme(), &by_org, true),
            ("org admin, retired by an instance admin or a remap", &retired, acme(), &[], false),
            ("instance admin restores any retired method", &retired, Scope::All, &[], true),
            ("a live method is not restored", &binding("a@acme.io", "okta", BindingState::Bound), Scope::All, &[], false),
        ];
        for (name, b, scope, org_retired, want) in restores {
            assert_eq!(restorable(b, &scope, org_retired), want, "{name}");
        }

        // The receiver of a moved first-sighting pair already holds its own.
        let receiver = "id-b@acme.io";
        let first = |email: &str, connector| Binding {
            first: true,
            account_id: Some(receiver.into()),
            ..binding(email, connector, BindingState::Bound)
        };
        let moved = admin_updated(first("a@acme.io", "google"), Some("B@acme.io"), false);
        let held = CachedBindings {
            bindings: vec![first("b@acme.io", "okta"), moved],
            ..Default::default()
        };
        assert!(
            held.conflict(receiver, 10).is_empty(),
            "a method an admin moved to another user is no first sighting"
        );

        let locked = |by_org: bool, bindings: Vec<Binding>| CachedBindings {
            bindings,
            retired_all_for: Some("id-a@acme.io".into()),
            retired_all_by_org: by_org,
            ..Default::default()
        };
        let for_old_row = Binding {
            account_id: Some("id-old".into()),
            ..retired.clone()
        };
        #[rustfmt::skip]
        let lifts: [(&str, CachedBindings, Scope, Option<&str>); 6] = [
            ("org admin lifts what an org admin set", locked(true, vec![]), acme(), None),
            ("org admin, set by an instance admin", locked(false, vec![]), acme(), Some("forbidden")),
            ("instance admin lifts any", locked(false, vec![]), Scope::All, None),
            ("a retired method to restore instead", locked(true, vec![retired.clone()]), acme(), Some("bad request")),
            ("a retired method of a deleted row is no restore", locked(true, vec![for_old_row]), acme(), None),
            ("no retire-all to lift", CachedBindings::default(), Scope::All, Some("not found")),
        ];
        for (name, held, scope, want) in lifts {
            let got = may_allow_again(&held, "id-a@acme.io", &scope)
                .err()
                .map(|e| match e {
                    ActionError::Forbidden => "forbidden",
                    ActionError::BadRequest(_) => "bad request",
                    ActionError::NotFound => "not found",
                    _ => "other",
                });
            assert_eq!(got, want, "{name}");
        }
        #[rustfmt::skip]
        let lock_lifts = [
            ("org admin, no retire-all", CachedBindings::default(), acme(), true),
            ("org admin restores past an org admin's retire-all", locked(true, vec![]), acme(), true),
            ("org admin restores past an instance admin's retire-all", locked(false, vec![]), acme(), false),
            ("instance admin, any", locked(false, vec![]), Scope::All, true),
        ];
        for (name, held, scope, want) in lock_lifts {
            assert_eq!(lifts_lock(&held, "id-a@acme.io", &scope), want, "{name}");
        }

        use RefusedReason::*;
        #[rustfmt::skip]
        let allows = [
            ("other method, no email link", OtherMethod, Fix::Allow, true),
            ("refused by the domain rule, whatever the fix says", DomainMethod, Fix::Allow, false),
            ("retired: restore, not allow", RetiredMethod, Fix::Restore, false),
            ("the emailed link went out: allow stays a second way in", OtherMethod, Fix::EmailLink, true),
            ("root is never allowed", OtherMethod, Fix::NotAllowed, false),
        ];
        for (name, reason, fix, want) in allows {
            assert_eq!(allowable(reason, fix), want, "{name}");
        }
    }

    #[test]
    fn claim_text_and_audit_targets_stay_bounded() {
        assert_eq!(clean_text(" Ana\u{1b}[31m Ruiz\n ", 200), "Ana[31m Ruiz");
        assert_eq!(clean_text(&"x".repeat(500), 200).len(), 200);
        let emails: Vec<String> = (0..52).map(|i| format!("u{i}@acme.io")).collect();
        let target = audit_target(Some("google"), &emails);
        assert!(
            target.starts_with("google: u0@acme.io, u1@acme.io"),
            "{target}"
        );
        assert!(target.ends_with("u49@acme.io and 2 more"), "{target}");
        assert_eq!(audit_target(None, &emails[..1]), "all methods: u0@acme.io");
        let forged = [format!("a\n{}@acme.io", "x".repeat(500))];
        let target = audit_target(Some("google\r\nfake: entry"), &forged);
        assert!(!target.chars().any(char::is_control), "{target}");
        assert!(target.len() <= 2 * MAX_AUDIT_VALUE + 2, "{}", target.len());
    }

    #[test]
    fn the_list_shows_methods_members_and_counts_per_domain() {
        let world = World::new(&[
            ("ana@acme.io", true, &[("okta", true), ("google", true)]),
            ("ben@acme.io", true, &[("google", true)]),
            ("cy@acme.io", false, &[("google", false)]),
            ("dee@acme.io", true, &[]),
            ("eve@other.io", true, &[("google", true)]),
        ]);
        let people = people_in(&world.dir(), &acme());
        let shown: Vec<Shown<'_>> = people
            .iter()
            .map(|p| {
                let methods = p
                    .methods
                    .iter()
                    .map(|m| (m.name.as_str(), m.state))
                    .collect();
                (p.email.as_str(), p.member, p.locked, methods)
            })
            .collect();
        use MethodState::*;
        assert_eq!(
            shown,
            vec![
                (
                    "ana@acme.io",
                    true,
                    false,
                    vec![("google", Active), ("okta", Active)]
                ),
                ("ben@acme.io", true, false, vec![("google", Active)]),
                ("cy@acme.io", false, true, vec![("google", Retired)]),
                ("dee@acme.io", true, false, vec![]),
            ]
        );
        let counts = domain_counts(&people, "acme.io", 3);
        let by_method: Vec<(&str, usize, usize)> = counts
            .by_method
            .iter()
            .map(|m| (m.name.as_str(), m.people, m.only))
            .collect();
        assert_eq!(by_method, [("google", 2, 1), ("okta", 1, 0)]);
        assert_eq!((counts.people, counts.no_method, counts.refused), (4, 2, 3));
        assert_eq!(
            domain_counts(&[], "acme.io", 0),
            Counts::default(),
            "nobody yet"
        );

        let page = |q: ListQuery| {
            let (rows, total, next) = filter_page(people.clone(), &q);
            (
                rows.into_iter().map(|p| p.email).collect::<Vec<_>>(),
                total,
                next,
            )
        };
        let q = |method: Option<&str>, state: Option<&str>, text: Option<&str>, cursor, limit| {
            ListQuery {
                method: method.map(String::from),
                state: state.map(String::from),
                q: text.map(String::from),
                cursor,
                limit,
                ..Default::default()
            }
        };
        let e = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        #[rustfmt::skip]
        let cases = [
            ("method", q(Some("okta"), None, None, None, None), (e(&["ana@acme.io"]), 1, None)),
            ("no active method", q(None, Some("none"), None, None, None), (e(&["cy@acme.io", "dee@acme.io"]), 2, None)),
            ("retired", q(None, Some("retired"), None, None, None), (e(&["cy@acme.io"]), 1, None)),
            ("google is their only method", q(Some("google"), Some("only"), None, None, None), (e(&["ben@acme.io"]), 1, None)),
            ("search", q(None, None, Some(" BEN "), None, None), (e(&["ben@acme.io"]), 1, None)),
            ("first page", q(None, None, None, None, Some(3)), (e(&["ana@acme.io", "ben@acme.io", "cy@acme.io"]), 4, Some(3))),
            ("last page", q(None, None, None, Some(3), Some(3)), (e(&["dee@acme.io"]), 4, None)),
        ];
        for (name, query, want) in cases {
            assert_eq!(page(query), want, "{name}");
        }

        let natives = World::new(&[
            ("native-fay@acme.io", true, &[("okta", true)]),
            ("native-gus@acme.io", true, &[]),
        ]);
        let listed: Vec<(String, bool)> = with_sso(&people_in(&natives.dir(), &acme()))
            .into_iter()
            .map(|p| (p.email, p.password))
            .collect();
        assert_eq!(
            listed,
            [("native-fay@acme.io".to_string(), true)],
            "a Native user is listed once SSO was added for them"
        );

        let everyone = people_in(&world.dir(), &Scope::All);
        for (root, want) in [
            ("root@solo.io", vec!["acme.io", "other.io", "solo.io"]),
            ("", vec!["acme.io", "other.io"]),
        ] {
            let found: Vec<String> = instance_domains(&everyone, root).into_iter().collect();
            assert_eq!(
                found, want,
                "root's own domain holds its failed sign-ins: {root:?}"
            );
        }
    }

    #[test]
    fn a_refused_sign_in_says_what_fixes_it() {
        use RefusedWhy::*;
        #[rustfmt::skip]
        let cases = [
            ("tried another connector where the domain has one", OtherMethod, Some("okta"), "github", true, false, Fix::UseDomainMethod),
            ("domain rule", DomainMethod, Some("okta"), "github", false, false, Fix::UseDomainMethod),
            ("retired, even where the domain has another method", RetiredMethod, Some("okta"), "google", true, true, Fix::Restore),
            ("every method retired", AllRetired, Some("okta"), "okta", true, true, Fix::Restore),
            ("every method retired, none left to restore", AllRetired, Some("okta"), "okta", true, false, Fix::AllowAgain),
            ("no domain method, the emailed link went out", OtherMethod, None, "github", true, false, Fix::EmailLink),
            ("no domain method, no link sent", OtherMethod, None, "github", false, false, Fix::Allow),
            ("the domain's own method, no link sent", OtherMethod, Some("okta"), "okta", false, false, Fix::Allow),
            ("the domain's own method, the emailed link went out", OtherMethod, Some("okta"), "okta", true, false, Fix::EmailLink),
            ("root, whatever else holds", RootUser, None, "okta", false, false, Fix::NotAllowed),
            ("a Native user, no link sent", NativeUser, None, "okta", false, false, Fix::Allow),
        ];
        for (name, why, bound, tried, link_sent, restorable, want) in cases {
            assert_eq!(
                fix_for(why, bound, tried, link_sent, restorable),
                want,
                "{name}"
            );
        }

        let record = |email: &str, link_sent_at| RefusedSignIn {
            email: email.into(),
            domain: "acme.io".into(),
            identity: Identity {
                issuer: "dex:x#github".into(),
                connector_id: "github".into(),
                subject: "g".into(),
            },
            subject_kind: SubjectKind::Upstream,
            reason: RefusedReason::OtherMethod,
            first_at: 1,
            last_at: 1,
            attempts: 1,
            link_sent_at,
        };
        // The previous build's settle path wrote `link_unsent: false` and no send time.
        let old = |email: &str| {
            let mut value = serde_json::to_value(record(email, None)).unwrap();
            value["link_unsent"] = false.into();
            serde_json::from_value::<RefusedSignIn>(value).unwrap()
        };
        let none = HashMap::new();
        let world = World::new(&[
            ("native-pat@acme.io", true, &[]),
            ("native-sso@acme.io", true, &[("okta", true)]),
        ]);
        let people = people_in(&world.dir(), &acme());
        let root = |email: &str| email == "root@acme.io";
        #[rustfmt::skip]
        let rows = [
            ("the link went out", record("a@acme.io", Some(7)), OtherMethod, Fix::EmailLink, false),
            ("no link went out: email off, or the send failed", record("a@acme.io", None), OtherMethod, Fix::Allow, false),
            ("a Native user's emailed link", record("native-pat@acme.io", Some(7)), NativeUser, Fix::EmailLink, true),
            ("a Native user refused while email was off, whatever SMTP is now", record("native-pat@acme.io", None), NativeUser, Fix::Allow, true),
            ("a Native user's record from the previous build", old("native-pat@acme.io"), NativeUser, Fix::Allow, true),
            ("a Native user who has SSO tried another", record("native-sso@acme.io", Some(7)), OtherMethod, Fix::EmailLink, true),
            ("root is listed, never allowed", record("root@acme.io", None), RootUser, Fix::NotAllowed, false),
        ];
        for (name, record, why, fix, password) in rows {
            let sent_at = record.link_sent_at;
            let got = refused_rows(vec![record], &people, &none, root);
            assert_eq!(
                (got[0].reason, got[0].fix, got[0].password),
                (why, fix, password),
                "{name}"
            );
            assert_eq!(got[0].link_sent_at, sent_at, "{name}");
        }
    }

    #[test]
    fn the_offered_methods_are_the_connectors_people_are_bound_through() {
        let mut world = World::new(&[
            ("ana@acme.io", true, &[("okta", true), ("google", false)]),
            ("ben@acme.io", true, &[("okta", true)]),
        ]);
        world.bindings.insert(
            "pat@acme.io".into(),
            CachedBindings {
                bindings: vec![binding(
                    "pat@acme.io",
                    DEX_PASSWORD_CONNECTOR,
                    BindingState::Bound,
                )],
                ..Default::default()
            },
        );
        let mut ids = BTreeSet::new();
        for held in world.bindings.values() {
            db::sso_binding::add_connector_ids(&mut ids, held);
        }
        let known: Vec<String> = ids.into_iter().collect();
        let offered: Vec<(String, String)> = available_methods("acme", &known)
            .into_iter()
            .map(|m| (m.id, m.name))
            .collect();
        assert_eq!(
            offered,
            [
                ("google".to_string(), "google".to_string()),
                ("okta".to_string(), "okta".to_string())
            ],
            "each connector once, by its id, and never Dex's password login"
        );
    }

    // An admin of an org that verified no domain gets an empty listing without reading accounts.
    #[tokio::test]
    async fn an_org_without_a_verified_domain_reads_no_account() {
        use config::meta::user::UserType;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let email = format!("sso-{}@elsewhere.io", config::utils::time::now_micros());
        infra::table::users::add(infra::table::users::UserRecord {
            email: email.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: None,
            user_type: UserType::External,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        })
        .await
        .unwrap();
        let scope = Scope::Domains(BTreeSet::new());
        let ctx = Context::load("no-domain-org", ADMIN, scope, Vec::new())
            .await
            .unwrap();
        assert!(
            ctx.accounts.is_empty(),
            "accounts read: {:?}",
            ctx.accounts.keys()
        );
        assert!(ctx.bindings.is_empty() && ctx.members.is_empty());
        let _ = infra::table::users::remove_with_memberships(&email).await;
    }

    #[tokio::test]
    async fn a_listed_user_counts_only_their_other_orgs() {
        use config::meta::{organization::OrganizationType, user::UserType};
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = config::utils::time::now_micros();
        let org = format!("here{run}");
        let others: Vec<String> = (0..8).map(|i| format!("other{i}-{run}")).collect();
        for id in std::iter::once(&org).chain(&others) {
            infra::table::organizations::add(id, id, OrganizationType::Custom)
                .await
                .unwrap();
        }
        let mut people = Vec::new();
        for (who, other_count) in [("none", 0), ("one", 1), ("many", 8)] {
            let email = format!("{who}{run}@corp.example");
            infra::table::users::add(infra::table::users::UserRecord {
                email: email.clone(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: false,
                password_ext: None,
                user_type: UserType::External,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            })
            .await
            .unwrap();
            for id in std::iter::once(&org).chain(others.iter().take(other_count)) {
                let token = config::utils::rand::generate_random_string(16);
                db::org_users::add(
                    id,
                    &email,
                    config::meta::user::UserRole::Viewer,
                    &token,
                    None,
                )
                .await
                .unwrap();
            }
            people.push(Person {
                email,
                name: None,
                member: true,
                locked: false,
                methods: Vec::new(),
                password: false,
                other_orgs: usize::MAX,
            });
        }
        let counted: Vec<usize> = with_other_orgs(&org, people)
            .await
            .unwrap()
            .iter()
            .map(|p| p.other_orgs)
            .collect();
        assert_eq!(counted, [0, 1, 8]);
    }

    // D3: whom an admin's update tells comes from the pair read under the email lock.
    #[tokio::test]
    async fn an_admin_update_tells_the_account_it_newly_binds() {
        use config::meta::user::UserType;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let (a, b) = (format!("a{run}@d3.example"), format!("b{run}@d3.example"));
        for email in [&a, &b] {
            infra::table::users::add(infra::table::users::UserRecord {
                email: email.clone(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: false,
                password_ext: None,
                user_type: UserType::External,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            })
            .await
            .unwrap();
        }
        let account_id = infra::table::users::get_id_by_email(&a).await.unwrap();
        let upper_b = b.to_uppercase();
        use BindingState::{Bound, Retired};
        #[rustfmt::skip]
        let rows = [
            ("an admin moves a bound identity", Bound, false, Some(upper_b.as_str()), false, Some(&b)),
            ("an admin reinstates a retired identity", Retired, false, None, true, Some(&a)),
            ("a move that leaves the identity retired", Retired, false, Some(b.as_str()), false, None),
            ("a reinstate of a bound identity", Bound, false, None, true, None),
            ("retirement racing reinstatement: retired after the handler read it", Bound, true, None, true, Some(&a)),
        ];
        for (i, (name, state, retired_first, to, reinstate, want)) in rows.into_iter().enumerate() {
            let seeded = Binding {
                account_id: account_id.clone(),
                ..binding(&a, &format!("d3c{i}"), state)
            };
            db::sso_binding::commit(&seeded, None, EmailGuard::Latest)
                .await
                .unwrap();
            if retired_first {
                let (held, revision) = db::sso_binding::get_pair(&seeded.identity)
                    .await
                    .unwrap()
                    .unwrap();
                let retired = Binding {
                    state: Retired,
                    ..held
                };
                db::sso_binding::commit(&retired, Some(revision), EmailGuard::Latest)
                    .await
                    .unwrap();
            }
            let got = update_binding(&seeded.identity, to, reinstate)
                .await
                .unwrap();
            assert_eq!(got, UpdateOutcome::Updated(want.cloned()), "{name}");
        }
        for email in [&a, &b] {
            let _ = infra::table::users::remove_with_memberships(email).await;
        }
    }
}
