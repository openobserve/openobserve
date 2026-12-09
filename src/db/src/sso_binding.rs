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

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use config::utils::{
    base64::{decode_url, encode_url},
    time::now_micros,
};
use dashmap::DashMap;
use infra::db::{get_coordinator, get_db, put_into_db_coordinator};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, mpsc};

use crate::Event;

pub const BINDING_PREFIX: &str = "/sso_binding/";
/// How long a node that missed an invalidation event can keep a stale binding: one full reload
/// of the binding keys per interval.
pub const RESYNC_INTERVAL: Duration = Duration::from_secs(300);
/// How long a new pair may stay provisional before the sweeper deletes it.
pub const PROVISIONAL_MAX_AGE: Duration = Duration::from_secs(300);
pub(crate) const PAIR_PREFIX: &str = "/sso_binding/pair/";
pub(crate) const EMAIL_PREFIX: &str = "/sso_binding/email/";
// Under BINDING_PREFIX so it replicates with the bindings; the cache load and resync skip it.
const EPOCH_KEY: &str = "/sso_binding/upgrade_epoch";
// Not under BINDING_PREFIX: in local mode the coordinator is the same SQLite meta table.
const EVENT_PREFIX: &str = "/sso_binding_events/";
const CAS_ATTEMPTS: usize = 8;
const ACCOUNT_KEY_SALT: &str = "o2-sso-account";
const ACCOUNT_KEY_HEX: usize = 32;
const RETRY_DELAY: Duration = Duration::from_secs(1);
const RELOAD_STRIPES: usize = 64;
/// How long request checks keep using the last full load after the cache became untrusted.
pub const LAST_GOOD_MAX_AGE: Duration = Duration::from_secs(300);

static CACHE: LazyLock<DashMap<String, CachedBindings>> = LazyLock::new(Default::default);
// Every cache write reads the store under it, so an older read never overwrites a newer one: a
// full reload excludes all others, and one email's reloads take its stripe so others go on.
static RELOAD: LazyLock<RwLock<()>> = LazyLock::new(Default::default);
static RELOAD_EMAIL: LazyLock<Vec<Mutex<()>>> =
    LazyLock::new(|| (0..RELOAD_STRIPES).map(|_| Mutex::new(())).collect());
// False until a full reload succeeds, and again from a lost subscription, failed reload or failed
// publish, since a node may have missed a retire or a delete.
static READY: AtomicBool = AtomicBool::new(false);
// When the cache last went from trusted to untrusted, in microseconds; 0 while trusted or never
// loaded.
static UNTRUSTED_SINCE: AtomicI64 = AtomicI64::new(0);
#[cfg(test)]
static ANNOUNCED: std::sync::Mutex<Vec<(String, CachedBindings)>> =
    std::sync::Mutex::new(Vec::new());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BindingState {
    /// An unproven sighting, recorded only before binding checks were always on.
    Observed,
    /// Imported from Dex storage by an admin.
    Seeded,
    Bound,
    /// A new pair until the domain re-read after its commit passes; nothing signs in with it.
    Provisional,
    /// An admin moved the email to another connector; the confirming login fills in the subject.
    PendingRemap,
    Retired,
}

impl BindingState {
    pub fn is_live(self) -> bool {
        matches!(self, Self::Observed | Self::Seeded | Self::Bound)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SubjectKind {
    Upstream,
    /// The connector's upstream id can change, so the email stands in for it.
    Email,
    Awaiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BindMethod {
    SignUp,
    Domain,
    Link,
    Seed,
    Admin,
    Sighting,
}

/// The upstream account a Dex `sub` names: issuer, connector and subject.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Identity {
    pub issuer: String,
    pub connector_id: String,
    pub subject: String,
}

impl Identity {
    /// URL- and key-safe: each part is encoded, since an issuer holds '/', '#' and ':'.
    pub fn id(&self) -> String {
        format!(
            "{}~{}~{}",
            encode_url(&self.issuer),
            encode_url(&self.connector_id),
            encode_url(&self.subject)
        )
    }

    pub fn from_id(id: &str) -> Option<Self> {
        let mut parts = id.split('~');
        let identity = Self {
            issuer: decode_url(parts.next()?).ok()?,
            connector_id: decode_url(parts.next()?).ok()?,
            subject: decode_url(parts.next()?).ok()?,
        };
        parts.next().is_none().then_some(identity)
    }

    pub fn same_connector(&self, other: &Self) -> bool {
        self.issuer == other.issuer && self.connector_id == other.connector_id
    }

    fn key(&self) -> String {
        format!("{PAIR_PREFIX}{}", self.id().replace('~', "/"))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Binding {
    #[serde(flatten)]
    pub identity: Identity,
    pub email: String,
    pub state: BindingState,
    pub subject_kind: SubjectKind,
    pub bind_method: BindMethod,
    /// For a pending remap, the connector whose bindings the confirming login retires.
    #[serde(default)]
    pub remap_from: Option<String>,
    /// The `users.id` it was made for; `None` when written before ids were recorded, or for a
    /// sign-up code's pair, made before its row exists.
    #[serde(default)]
    pub account_id: Option<String>,
    /// sha256 of the access token whose sign-in created the row: the one token minted before the
    /// row that still counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_up_token: Option<String>,
    /// The cluster-wide account it was made for; `None` on a pair written before keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    /// The region whose users row `account_id` names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_region: Option<String>,
    /// The users row ids it was made for in each region; empty on a pair written before them.
    #[serde(default, skip_serializing_if = "RowIds::is_empty")]
    pub rows: RowIds,
    /// Decided as a first sighting: no other live pair of the account existed then.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub first: bool,
    /// The pair id a subject-form move replaced this one with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_to: Option<String>,
    /// When an admin last retired it (µs); a restore keeps it, so sessions from before stay ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retired_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Each region's users row ids a pair was made for; sign-ups racing for one identity leave
/// several. A released id is one a failed sign-up never created.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct RowIds {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub by_region: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub released: Vec<String>,
}

impl RowIds {
    pub fn is_empty(&self) -> bool {
        self.by_region.is_empty() && self.released.is_empty()
    }

    /// Whether `region` made the pair for `row`, or `None` when only other regions made it; an
    /// entry here whose every id was released names no live row.
    pub fn made_for(&self, region: &str, row: &str) -> Option<bool> {
        let mut live = self
            .by_region
            .get(region)?
            .iter()
            .filter(|id| !self.released.contains(id));
        Some(live.any(|id| id == row))
    }

    fn note(&mut self, region: &str, row: &str) {
        let ids = self.by_region.entry(region.to_string()).or_default();
        if !ids.iter().any(|id| id == row) {
            ids.push(row.to_string());
            ids.sort();
        }
    }

    fn release(&mut self, row: &str) {
        if !self.released.iter().any(|id| id == row) {
            self.released.push(row.to_string());
            self.released.sort();
        }
    }

    /// Both copies' ids: ids are only ever added, to a region or to the released set, so every
    /// region merging the same copies ends with the same ids.
    fn union(&mut self, other: &Self) {
        for (region, ids) in &other.by_region {
            for id in ids {
                self.note(region, id);
            }
        }
        for id in &other.released {
            self.release(id);
        }
    }
}

/// A write's place in one email's history: the email record's generation it was made at and the
/// region that made it, so every region orders two regions' writes the same way.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Version {
    pub generation: u64,
    #[serde(default)]
    pub region: String,
}

/// A pair key's value: the binding, when it was written and its last admin restore.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct StoredPair {
    #[serde(flatten)]
    binding: Binding,
    #[serde(default)]
    version: Version,
    /// Only a restore newer than a retirement makes another region's copy live again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    restored: Option<Version>,
}

impl StoredPair {
    /// Whether this copy stays when another region's `incoming` copy arrives.
    fn keeps(&self, incoming: &Self) -> bool {
        let retired = |pair: &Self| pair.binding.state == BindingState::Retired;
        // At one version the promotion outranks the provisional write it settles.
        let settled = |pair: &Self| pair.binding.state != BindingState::Provisional;
        match (retired(self), retired(incoming)) {
            (true, false) => incoming.restored.as_ref() <= Some(&self.version),
            (false, true) => self.restored.as_ref() > Some(&incoming.version),
            _ => (&self.version, settled(self)) >= (&incoming.version, settled(incoming)),
        }
    }
}

/// The per-email key, which every binding write for the email bumps first: the pairs it holds
/// (a superset; each pair record names its own email) and pending remaps.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct EmailRecord {
    #[serde(default)]
    pairs: Vec<String>,
    #[serde(default)]
    pending: Vec<Binding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retired_all_for: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    retired_all_by_org: bool,
    /// Pair ids an org admin retired; only those may an org admin restore.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    org_retired: Vec<String>,
    /// The last users row a pair was listed for; it stays after a remap moves the pair away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bound_for: Option<String>,
    /// Bumped on every write, since a revision is a hash of the value.
    #[serde(default)]
    generation: u64,
    /// The region whose write made this generation.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    region: String,
    /// When the retire-all was last set and lifted; a set holds until a newer lift.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retired_all_at: Option<Version>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lifted_at: Option<Version>,
    /// When the latest retire-all was set (µs); a lift keeps it, so sessions from before stay
    /// ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retired_all_micros: Option<i64>,
    /// Users rows deleted at this address: another region's writes for them never apply again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    deleted_accounts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deleted_at: Option<Version>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deleted_micros: Option<i64>,
    /// The live account's cluster-wide key; reads derive it when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_key: Option<String>,
    /// Keys of deleted accounts at this address: their pairs never count again in any region.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    deleted_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retired_all_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bound_key: Option<String>,
}

impl EmailRecord {
    /// The stored key unless deleted, else the one derived from the email and its deleted keys.
    fn live_key(&self, email: &str) -> String {
        match &self.account_key {
            Some(key) if !self.deleted_keys.contains(key) => key.clone(),
            _ => derive_account_key(email, &self.deleted_keys),
        }
    }

    fn version(&self) -> Version {
        Version {
            generation: self.generation,
            region: self.region.clone(),
        }
    }

    /// The version the next local write of this record gets.
    fn next_version(&self) -> Version {
        Version {
            generation: self.generation + 1,
            region: crate::sso_outbox::local_region(),
        }
    }

    /// Another region's pair write made for a row deleted here, or before the delete, is stale.
    fn drops(&self, pair: &StoredPair) -> bool {
        match (&pair.binding.account_key, &pair.binding.account_id) {
            (Some(key), _) => self.deleted_keys.contains(key),
            (None, Some(account)) => self.deleted_accounts.contains(account),
            (None, None) => self.deleted_at.as_ref() >= Some(&pair.version),
        }
    }

    fn into_cached(
        self,
        email: &str,
        mut bindings: Vec<Binding>,
        account: Option<infra::table::users::UserRow>,
    ) -> CachedBindings {
        let account_key = Some(self.live_key(email));
        bindings.extend(self.pending);
        CachedBindings {
            bindings,
            account_created_at: account.as_ref().map(|row| row.created_at),
            account_id: account.map(|row| row.id),
            retired_all_for: self.retired_all_for,
            retired_all_by_org: self.retired_all_by_org,
            org_retired: self.org_retired,
            bound_for: self.bound_for,
            stale: false,
            account_key,
            retired_all_key: self.retired_all_key,
            retired_all_micros: self.retired_all_micros,
            bound_key: self.bound_key,
            region: crate::sso_outbox::local_region(),
        }
    }
}

/// One email's bindings as every check sees them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CachedBindings {
    pub bindings: Vec<Binding>,
    /// The email's `users.id`, read with its bindings so both share one reload lifecycle.
    pub account_id: Option<String>,
    /// That row's `created_at` (µs) from the same read; a users cache naming another one means
    /// the two caches describe different accounts.
    pub account_created_at: Option<i64>,
    /// The users row an admin retired every method of, kept so one that held none stays out.
    pub retired_all_for: Option<String>,
    /// An org admin set that retire-all, so an org admin may lift it.
    pub retired_all_by_org: bool,
    /// Pair ids an org admin retired, the only ones an org admin may restore.
    pub org_retired: Vec<String>,
    /// The users row that once held a pair here; it never binds again as a first sighting.
    pub bound_for: Option<String>,
    /// The node failed to reload the email; enforce refuses until a reload succeeds.
    pub stale: bool,
    /// The live account's cluster-wide key, as every region derives it.
    pub account_key: Option<String>,
    /// The account key an admin retired every method of.
    pub retired_all_key: Option<String>,
    /// When an admin last retired every method of the email's account (µs), kept after a lift.
    pub retired_all_micros: Option<i64>,
    /// The account key that once held a pair here.
    pub bound_key: Option<String>,
    /// This node's region: a pair it made counts only for a row it made it for.
    pub region: String,
}

impl CachedBindings {
    /// Whether `binding` was made for the account whose users row here is `row`: by key, plus a
    /// row this region made it for; a pair made only in other regions counts by key alone.
    pub fn counts(&self, binding: &Binding, row: &str) -> bool {
        let same_row = binding.account_id.as_deref() == Some(row);
        let Some(key) = &binding.account_key else {
            return same_row;
        };
        if self.account_key.as_ref() != Some(key) {
            return false;
        }
        if binding.rows.by_region.is_empty() {
            let elsewhere = binding
                .row_region
                .as_ref()
                .is_some_and(|r| *r != self.region);
            return same_row || elsewhere;
        }
        binding.rows.made_for(&self.region, row).unwrap_or(true)
    }

    /// Whether an admin's retire-all holds for the account whose users row here is `row`.
    pub fn locked(&self, row: &str) -> bool {
        let by_key = self.retired_all_key.is_some() && self.retired_all_key == self.account_key;
        by_key || self.retired_all_for.as_deref() == Some(row)
    }

    /// Whether the account at `row` once held a pair here, so it never binds a first sighting.
    pub fn was_bound(&self, row: Option<&str>) -> bool {
        let by_key = self.bound_key.is_some() && self.bound_key == self.account_key;
        by_key || (row.is_some() && self.bound_for.as_deref() == row)
    }

    /// Whether an admin retired every sign-in method of the users row `account_id`; only an
    /// admin restores one, never a sighting or the emailed link.
    pub fn all_retired(&self, account_id: &str) -> bool {
        if self.locked(account_id) {
            return true;
        }
        let mut made = self
            .bindings
            .iter()
            .filter(|b| self.counts(b, account_id))
            .peekable();
        made.peek().is_some() && made.all(|b| b.state == BindingState::Retired)
    }

    /// The first-sighting pairs of the account at `row` when two or more identities made them, as
    /// concurrent first sign-ins in two regions leave them; empty otherwise.
    pub fn conflict(&self, row: &str, now: i64) -> Vec<&Binding> {
        let firsts: Vec<&Binding> = self
            .bindings
            .iter()
            .filter(|b| b.first && self.counts(b, row) && (b.state.is_live() || settling(b, now)))
            .collect();
        let two = firsts.iter().any(|b| b.identity != firsts[0].identity);
        if two { firsts } else { Vec::new() }
    }

    /// Whether `identity` is one of the account's conflicting first sightings, which no request or
    /// sign-in through it passes until one is proven.
    pub fn in_conflict(&self, identity: &Identity, row: &str, now: i64) -> bool {
        self.conflict(row, now)
            .iter()
            .any(|b| b.identity == *identity)
    }

    /// Whether a session through `identity` that began at `began` (µs, unknown counts as before)
    /// predates its pair's retirement or the account's retire-all, even one restored since.
    pub fn began_before_revoke(&self, identity: Option<&Identity>, began: Option<i64>) -> bool {
        let pair = identity
            .and_then(|id| self.find(id))
            .and_then(|b| b.retired_at);
        pair.max(self.retired_all_micros)
            .is_some_and(|revoked| began.is_none_or(|at| at <= revoked))
    }

    pub fn find(&self, identity: &Identity) -> Option<&Binding> {
        self.bindings
            .iter()
            .find(|b| b.state != BindingState::PendingRemap && b.identity == *identity)
    }

    pub fn pending_for(&self, identity: &Identity) -> Option<&Binding> {
        self.bindings
            .iter()
            .find(|b| b.state == BindingState::PendingRemap && b.identity.same_connector(identity))
    }
}

/// A pending tombstone [`note_deleting`] recorded: its outbox entry and the users row it names,
/// the only row the delete may remove.
#[derive(Clone, Debug)]
pub struct Deleting {
    pub entry: String,
    pub account_id: Option<String>,
}

/// Which state of the email key a binding write must still find.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmailGuard {
    /// The revision the caller's decision read; any change since refuses the write.
    Seen(Option<u64>),
    /// Whatever the key holds now, as long as the email is not retired.
    Latest,
}

/// What a retirement writes into the email record before it retires any pair.
#[derive(Clone, Copy, Debug, Default)]
pub struct Retirement<'a> {
    pub identities: &'a [Identity],
    /// An admin's retirement, noted as [`note_retired`] notes it; `None` notes nothing.
    pub by_org: Option<bool>,
    /// A retire-all of this users row: every pair listed for it when the record is written goes
    /// too.
    pub all_of: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    Written,
    /// The email key or the pair changed since the caller read them, or the email's bindings
    /// were deleted while the write ran.
    Changed,
}

pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

pub fn token_sha256(token: &str) -> String {
    sha256::digest(token)
}

/// A provisional pair its sign-in may still promote; an older one is not a method.
pub fn settling(binding: &Binding, now: i64) -> bool {
    let max_age = i64::try_from(PROVISIONAL_MAX_AGE.as_micros()).unwrap_or(i64::MAX);
    binding.state == BindingState::Provisional && now.saturating_sub(binding.updated_at) < max_age
}

/// Deterministic, so two regions minting for one email at once agree; a delete changes it.
pub fn derive_account_key(email: &str, deleted_keys: &[String]) -> String {
    let mut deleted = deleted_keys.to_vec();
    deleted.sort();
    deleted.dedup();
    let input = format!("{ACCOUNT_KEY_SALT}\n{email}\n{}", deleted.join(","));
    sha256::digest(input)[..ACCOUNT_KEY_HEX].to_string()
}

/// The node's copy; `None` means no binding was ever loaded for the email.
pub fn cached(email: &str) -> Option<CachedBindings> {
    CACHE
        .get(&normalize_email(email))
        .map(|v| v.value().clone())
}

/// Every connector id the node's cache binds through, read from memory only.
pub fn cached_connector_ids() -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for entry in CACHE.iter() {
        add_connector_ids(&mut ids, entry.value());
    }
    ids
}

/// Adds the connector ids `held` binds through, in any state, to `ids`.
pub fn add_connector_ids(ids: &mut BTreeSet<String>, held: &CachedBindings) {
    for binding in &held.bindings {
        if !ids.contains(&binding.identity.connector_id) {
            ids.insert(binding.identity.connector_id.clone());
        }
    }
}

/// Reads one email's bindings from the meta store.
pub async fn load(email: &str) -> anyhow::Result<CachedBindings> {
    Ok(load_snapshot(email).await?.0)
}

/// One email's bindings and row id with the email key's revision, for a write guarded by `Seen`.
/// Reads the primary: a reload after a write or event must not cache a lagging replica's copy.
pub async fn load_snapshot(email: &str) -> anyhow::Result<(CachedBindings, Option<u64>)> {
    let email = normalize_email(email);
    let (record, revision, listed) = read_listed(&email).await?;
    let bindings = listed.into_iter().map(|(binding, _)| binding).collect();
    let account = infra::table::users::find_row_primary(&email).await?;
    Ok((record.into_cached(&email, bindings, account), revision))
}

/// `load_snapshot` for a sign-in that already read the email's users row, with `identity`'s pair
/// and its revision; each key is read once.
pub async fn load_sign_in(
    email: &str,
    identity: &Identity,
    account: Option<infra::table::users::UserRow>,
) -> anyhow::Result<(CachedBindings, Option<u64>, Option<(Binding, u64)>)> {
    let email = normalize_email(email);
    let (record, revision, listed) = read_listed(&email).await?;
    let pair = match listed
        .iter()
        .find(|(binding, _)| binding.identity == *identity)
    {
        Some(found) => Some(found.clone()),
        None => get_pair(identity).await?,
    };
    let bindings = listed.into_iter().map(|(binding, _)| binding).collect();
    Ok((
        record.into_cached(&email, bindings, account),
        revision,
        pair,
    ))
}

/// The record a pair key holds, with its revision for `commit`.
pub async fn get_pair(identity: &Identity) -> anyhow::Result<Option<(Binding, u64)>> {
    let Some((value, revision)) = get_db()
        .await
        .get_with_revision_primary(&identity.key())
        .await?
    else {
        return Ok(None);
    };
    Ok(Some((serde_json::from_slice(&value)?, revision)))
}

/// Writes a pair record while the pair key holds `pair_revision` (`None`: only while free) and
/// the email key passes `guard`. The email key is bumped first, so a delete sees the pair.
pub async fn commit(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
) -> anyhow::Result<WriteOutcome> {
    commit_in(binding, pair_revision, guard, true).await
}

/// `commit`, or with `confirms_remap` `commit_confirming_remap`, for a sign-in that checks the
/// pair after writing it: no bound history and no announce until [`note_settled`].
pub async fn commit_unsettled(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
    confirms_remap: bool,
) -> anyhow::Result<WriteOutcome> {
    if confirms_remap {
        confirm_remap(binding, pair_revision, guard, |_| false, &[], false).await
    } else {
        commit_in(binding, pair_revision, guard, false).await
    }
}

/// Commits a binding that confirms a pending remap: the same account's bindings it replaces are
/// retired and published first, after the guard and the pair check, so `Changed` retires nothing.
pub async fn commit_confirming_remap(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
) -> anyhow::Result<WriteOutcome> {
    commit_confirming_remap_unless(binding, pair_revision, guard, |_| false, &[]).await
}

/// `commit_confirming_remap`, retiring `others` first, that writes nothing when `refused` holds
/// for the bindings re-read after the guarded listing, so an earlier retirement always wins.
pub async fn commit_confirming_remap_unless(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
    refused: impl Fn(&CachedBindings) -> bool,
    others: &[Identity],
) -> anyhow::Result<WriteOutcome> {
    confirm_remap(binding, pair_revision, guard, refused, others, true).await
}

/// Makes a provisional pair bound; false when it is no longer that pair or no longer provisional,
/// such as after the sweeper retired it.
pub async fn promote(binding: &Binding) -> anyhow::Result<bool> {
    promote_in(binding, true).await
}

/// `promote` for a sign-in that checks the pair again after it: no bound history and no announce
/// until [`note_settled`].
pub async fn promote_unsettled(binding: &Binding) -> anyhow::Result<bool> {
    promote_in(binding, false).await
}

/// Records the bound history of a pair its sign-in settled and announces it; false when the pair
/// is no longer that bound write.
pub async fn note_settled(binding: &Binding) -> anyhow::Result<bool> {
    let email = normalize_email(&binding.email);
    let Some((stored, _)) = get_pair(&binding.identity).await? else {
        return Ok(false);
    };
    if stored.state != BindingState::Bound
        || stored.email != email
        || stored.created_at != binding.created_at
    {
        return Ok(false);
    }
    note_bound(&email, &stored).await?;
    announce(&email).await?;
    Ok(true)
}

/// Makes a pair written bound provisional again while it is still that write, so requests refuse
/// it and the sweeper deletes it; false when it changed since.
pub async fn demote(binding: &Binding) -> anyhow::Result<bool> {
    let email = normalize_email(&binding.email);
    for _ in 0..CAS_ATTEMPTS {
        let Some((mut stored, revision)) = get_pair(&binding.identity).await? else {
            return Ok(false);
        };
        if stored.state != BindingState::Bound
            || stored.email != email
            || stored.account_id != binding.account_id
            || stored.created_at != binding.created_at
        {
            return Ok(false);
        }
        stored.state = BindingState::Provisional;
        stored.updated_at = now_micros();
        // At one version another region keeps the bound copy, so the demotion takes a newer one.
        bump_email_record(&email).await?;
        if put_pair(&stored, Some(revision)).await? {
            announce(&email).await?;
            return Ok(true);
        }
    }
    anyhow::bail!("binding {} kept changing", binding.identity.id())
}

/// Moves a binding to another identity of the same email: the old one is retired and published
/// before the new one is written. False when the new identity is held or the old one is gone.
pub async fn move_pair(old: &Binding, moved: &Binding) -> anyhow::Result<bool> {
    // Moving back revives the pair the move away retired; any other held target refuses.
    let target = match get_pair(&moved.identity).await? {
        None => None,
        Some((held, revision))
            if held.state == BindingState::Retired
                && held.moved_to.as_deref() == Some(old.identity.id().as_str()) =>
        {
            Some(revision)
        }
        Some(_) => return Ok(false),
    };
    let email = normalize_email(&old.email);
    if !retire_live_source(old, &email, &moved.identity).await? {
        return Ok(false);
    }
    announce(&email).await?;
    Ok(commit(moved, target, EmailGuard::Latest).await? == WriteOutcome::Written)
}

/// Removes a pair from an email's list after an admin moved it to another email.
pub async fn unlist_pair(email: &str, identity: &Identity) -> anyhow::Result<()> {
    let id = identity.id();
    let account = infra::table::users::get_id_by_email(email).await?;
    let email = normalize_email(email);
    if !update_email_record(&email, EmailGuard::Latest, |record| {
        record.pairs.retain(|p| *p != id);
        if account.is_some() {
            record.bound_for.clone_from(&account);
            record.bound_key = Some(record.live_key(&email));
        }
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    announce(&email).await
}

/// Adds or replaces the pending remap for a connector on one email.
pub async fn put_pending(pending: Binding) -> anyhow::Result<()> {
    let email = normalize_email(&pending.email);
    let local_row = infra::table::users::get_id_by_email(&email).await?;
    let stamped = pending.account_id.is_some() && pending.account_id == local_row;
    if !update_email_record(&email, EmailGuard::Latest, |record| {
        record
            .pending
            .retain(|p| !p.identity.same_connector(&pending.identity));
        let mut pending = pending.clone();
        if stamped {
            pending.account_key = Some(record.live_key(&email));
            pending.row_region = Some(crate::sso_outbox::local_region());
        }
        record.pending.push(pending);
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    announce(&email).await
}

/// Retires the email's pairs and publishes that before returning.
pub async fn retire_pairs(email: &str, identities: &[Identity]) -> anyhow::Result<()> {
    let retirement = Retirement {
        identities,
        ..Default::default()
    };
    retire(email, retirement).await
}

/// Writes the email record first, so a writer that read it before refuses, then retires each
/// pair; a listed pair not written yet gets a retired placeholder, so its late write fails.
pub async fn retire(email: &str, retirement: Retirement<'_>) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let ids: Vec<String> = retirement.identities.iter().map(Identity::id).collect();
    let mut targets: Vec<Identity> = Vec::new();
    let marked = update_email_record(&email, EmailGuard::Latest, |record| {
        for id in &ids {
            if !record.pairs.contains(id) {
                record.pairs.push(id.clone());
            }
        }
        targets = retirement.identities.to_vec();
        if let Some(account_id) = retirement.all_of {
            targets.extend(record.pairs.iter().filter_map(|id| Identity::from_id(id)));
            let by_org = retirement.by_org == Some(true);
            mark_retired_all(record, &email, Some(account_id), by_org);
        }
        if let Some(by_org) = retirement.by_org {
            note_in(record, &ids, by_org);
        }
    })
    .await?;
    targets.sort_by_key(Identity::id);
    targets.dedup();
    if !marked {
        anyhow::bail!("bindings of {email} kept changing");
    }
    for identity in &targets {
        retire_listed(identity, &email, retirement.all_of).await?;
    }
    announce(&email).await
}

/// Deletes the provisional pairs this node's cache lists that are older than `max_age`: their
/// sign-in never promoted them, so the email is as before that attempt. Returns how many.
pub async fn delete_stale_provisional(now: i64, max_age: Duration) -> usize {
    let cutoff = now.saturating_sub(i64::try_from(max_age.as_micros()).unwrap_or(i64::MAX));
    let stale: Vec<(String, Identity)> = CACHE
        .iter()
        .flat_map(|entry| {
            entry
                .value()
                .bindings
                .iter()
                .filter(|b| b.state == BindingState::Provisional && b.updated_at <= cutoff)
                .map(|b| (entry.key().clone(), b.identity.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    let mut deleted = 0;
    for (email, identity) in stale {
        let keys = [crate::sso_lock::LockKey::Email(&email)];
        let deleting = delete_if_provisional(&identity, &email, cutoff);
        match crate::sso_lock::serialized(&keys, deleting).await {
            Ok(true) => deleted += 1,
            Ok(false) => {}
            Err(e) => log::error!(
                "[SSO] deleting the unsettled binding {} failed: {e}",
                identity.id()
            ),
        }
    }
    deleted
}

/// Stamps the account key on up to `limit` emails' pairs that were written before keys and are
/// made for this region's row, so other regions count them; returns how many it stamped.
pub async fn stamp_keyless(limit: usize) -> usize {
    let emails: Vec<String> = CACHE
        .iter()
        .filter(|entry| {
            let cached = entry.value();
            cached.bindings.iter().any(|b| {
                b.account_key.is_none()
                    && b.account_id.is_some()
                    && b.account_id == cached.account_id
            })
        })
        .map(|entry| entry.key().clone())
        .take(limit)
        .collect();
    let mut stamped = 0;
    for email in emails {
        let keys = [crate::sso_lock::LockKey::Email(&email)];
        match crate::sso_lock::serialized(&keys, stamp_email(&email)).await {
            Ok(n) => stamped += n,
            Err(e) => log::error!("[SSO] stamping the account key of {email} failed: {e}"),
        }
    }
    stamped
}

/// Deletes a deleted user's bindings, pending remaps and links and publishes that, so no node
/// keeps them and a new account at the address binds afresh.
pub async fn delete_for_email(email: &str) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let cleared = clear_email_key(&email).await;
    crate::sso_link::delete_for_email(&email).await?;
    crate::sso_refused::delete_for_email(&email).await?;
    announce(&email).await?;
    cleared
}

/// Tombstones one deleted account at an address a newer row now holds: its row and key never
/// count again in any region and its pairs go, while the newer row's state stays.
pub async fn delete_for_account(
    email: &str,
    account_id: &str,
    account_key: Option<&str>,
) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let (record, _, listed) = read_listed(&email).await?;
    let key = account_key.map_or_else(|| record.live_key(&email), str::to_string);
    let gone: Vec<Identity> = listed
        .into_iter()
        .filter(|(b, _)| {
            b.account_id.as_deref() == Some(account_id)
                || (b.account_id.is_none() && b.account_key.as_deref() == Some(key.as_str()))
        })
        .map(|(b, _)| b.identity)
        .collect();
    let ids: Vec<String> = gone.iter().map(Identity::id).collect();
    if !update_email_record(&email, EmailGuard::Latest, |record| {
        mark_account_deleted(record, account_id, &key, &ids);
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    for identity in &gone {
        delete_pair(identity, &email).await?;
    }
    announce(&email).await
}

/// Records the tombstone a delete that may remove the users row of `email` owes, before it
/// runs, under the email's lock; `None` outside Enterprise, which writes no binding tombstone.
pub async fn note_deleting(email: &str) -> anyhow::Result<Option<Deleting>> {
    if !cfg!(feature = "enterprise") {
        return Ok(None);
    }
    let email = normalize_email(email);
    let account_id = infra::table::users::find_row_primary(&email)
        .await?
        .map(|row| row.id);
    let account_key = get_email_record(&email).await?.map_or_else(
        || derive_account_key(&email, &[]),
        |(record, _)| record.live_key(&email),
    );
    let entry = crate::sso_outbox::note_tombstone(&email, account_id.clone(), account_key).await?;
    Ok(Some(Deleting { entry, account_id }))
}

/// Records (`Some`) or lifts (`None`) an admin's retire-all for the users row, and publishes it.
pub async fn set_retired_all(
    email: &str,
    account_id: Option<&str>,
    by_org: bool,
) -> anyhow::Result<()> {
    let email = normalize_email(email);
    if !update_email_record(&email, EmailGuard::Latest, |record| {
        mark_retired_all(record, &email, account_id, by_org);
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    announce(&email).await
}

/// Lifts the retire-all only while the email record is still at `seen`, the revision the
/// caller's check read; false when anything changed since.
pub async fn lift_retired_all(email: &str, seen: Option<u64>) -> anyhow::Result<bool> {
    let email = normalize_email(email);
    let lifted = update_email_record(&email, EmailGuard::Seen(seen), |record| {
        mark_retired_all(record, &email, None, false);
    })
    .await?;
    if lifted {
        announce(&email).await?;
    }
    Ok(lifted)
}

/// Notes who retired the pairs: listed when an org admin did, unlisted for an instance admin or
/// a restore.
pub async fn note_retired(
    email: &str,
    identities: &[Identity],
    by_org: bool,
) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let ids: Vec<String> = identities.iter().map(Identity::id).collect();
    if !update_email_record(&email, EmailGuard::Latest, |record| {
        note_in(record, &ids, by_org);
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    announce(&email).await
}

/// Records when this build first checked bindings, in microseconds; the first write wins, and
/// an epoch the primary cannot return afterwards is an error.
pub async fn record_upgrade_epoch(now: i64) -> anyhow::Result<()> {
    let value = Bytes::from(serde_json::to_vec(&now)?);
    crate::sso_outbox::put_if_revision(EPOCH_KEY, value, None).await?;
    match upgrade_epoch().await? {
        Some(_) => Ok(()),
        None => anyhow::bail!("the upgrade epoch is missing after it was recorded"),
    }
}

/// The recorded upgrade epoch, read from the primary; `None` when no start has recorded it.
pub async fn upgrade_epoch() -> anyhow::Result<Option<i64>> {
    let stored = get_db().await.get_with_revision_primary(EPOCH_KEY).await?;
    Ok(stored
        .map(|(value, _)| serde_json::from_slice::<i64>(&value))
        .transpose()?)
}

/// Applies another region's write to a pair or an email record and refreshes every node, without
/// sending it on again: a retirement holds until a newer restore, a delete's rows stay deleted.
pub async fn apply_replica(key: &str, value: Option<Bytes>) -> anyhow::Result<()> {
    let mut emails = Vec::with_capacity(2);
    if let Some(encoded) = key.strip_prefix(EMAIL_PREFIX) {
        let email = decode_url(encoded)?;
        match value {
            Some(value) => merge_email_record(&email, serde_json::from_slice(&value)?).await?,
            None => get_db().await.delete_if_exists(key, false, false).await?,
        }
        emails.push(email);
    } else if key.starts_with(PAIR_PREFIX) {
        let stored = get_db().await.get_with_revision_primary(key).await?;
        let stored = stored.and_then(|(v, _)| serde_json::from_slice::<Binding>(&v).ok());
        if let Some(stored) = &stored {
            emails.push(stored.email.clone());
        }
        match value {
            Some(value) => {
                let incoming: StoredPair = serde_json::from_slice(&value)?;
                let email = normalize_email(&incoming.binding.email);
                let record = get_email_record(&email).await?.map(|(record, _)| record);
                if !record.is_some_and(|record| record.drops(&incoming)) {
                    apply_pair(key, value, incoming).await?;
                }
                emails.push(email);
            }
            None => apply_pair_delete(key, stored).await?,
        }
    } else if let (EPOCH_KEY, Some(value)) = (key, value) {
        get_db().await.put_if_revision(key, value, None).await?;
    }
    emails.dedup();
    for email in emails {
        announce(&email).await?;
    }
    Ok(())
}

/// Writes a replicated value unless `keeps` holds for the stored one; never sent on again.
pub(crate) async fn apply_unless<T: serde::de::DeserializeOwned>(
    key: &str,
    value: Bytes,
    keeps: impl Fn(T) -> bool,
) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let stored = get_db().await.get_with_revision_primary(key).await?;
        let kept = stored
            .as_ref()
            .and_then(|(stored, _)| serde_json::from_slice::<T>(stored).ok())
            .is_some_and(&keeps);
        if kept {
            return Ok(());
        }
        let revision = stored.map(|(_, rev)| rev);
        if get_db()
            .await
            .put_if_revision(key, value.clone(), revision)
            .await?
        {
            return Ok(());
        }
    }
    anyhow::bail!("{key} kept changing")
}

/// Announces an email again once its sign-up row exists: its first binding was committed before
/// the row, so every node read that binding with no row id.
pub async fn account_created(email: &str) -> anyhow::Result<()> {
    announce(email).await
}

/// A sign-up whose row insert failed while another row holds the email never creates `row`:
/// its pairs stop naming it here and stay unproven here until a link proves the holder.
pub async fn release_sign_up_row(email: &str, row: &str) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let keys = [crate::sso_lock::LockKey::Email(&email)];
    crate::sso_lock::serialized(&keys, async {
        let held = infra::table::users::find_row_primary(&email).await?;
        if held.is_none_or(|held| held.id == row) {
            return Ok(());
        }
        let region = crate::sso_outbox::local_region();
        let (current, _) = load_snapshot(&email).await?;
        let mut released = false;
        for listed in &current.bindings {
            if listed.rows.made_for(&region, row) == Some(true) {
                released |= release_row(&listed.identity, &email, row).await?;
            }
        }
        if released {
            announce(&email).await?;
        }
        Ok(())
    })
    .await
}

/// Reloads an email on every node after another region deleted its user: only that region's
/// tombstone, which its outbox delivers, retires the account's key.
pub async fn refresh(email: &str) -> anyhow::Result<()> {
    announce(email).await
}

/// Every email's bindings from the meta store, keyed by normalized email.
pub async fn list_by_email() -> anyhow::Result<hashbrown::HashMap<String, CachedBindings>> {
    load_all().await
}

pub async fn list_all() -> anyhow::Result<Vec<Binding>> {
    Ok(load_all()
        .await?
        .into_values()
        .flat_map(|cached| cached.bindings)
        .collect())
}

/// Replaces the node's cache with the meta store's binding keys; emails with no keys are dropped.
/// Only a successful full reload makes the cache trusted; a failed one makes it untrusted.
pub async fn cache() -> anyhow::Result<()> {
    let _reload = RELOAD.write().await;
    let by_email = match load_all().await {
        Ok(by_email) => by_email,
        Err(e) => {
            mark_not_ready();
            return Err(e);
        }
    };
    CACHE.retain(|email, _| by_email.contains_key(email));
    log::info!("[SSO] cached bindings for {} emails", by_email.len());
    for (email, bindings) in by_email {
        CACHE.insert(email, bindings);
    }
    READY.store(true, Ordering::SeqCst);
    UNTRUSTED_SINCE.store(0, Ordering::SeqCst);
    Ok(())
}

/// Whether this node's binding cache may be trusted: false before the first full reload and
/// after a lost subscription or failed reload, until a full reload succeeds.
pub fn cache_ready() -> bool {
    READY.load(Ordering::SeqCst)
}

/// Whether request checks may use this node's cache at `now`: while trusted, and for at most
/// `LAST_GOOD_MAX_AGE` after it lost trust; never before the first full reload.
pub fn cache_serves_requests(now: i64) -> bool {
    let since = UNTRUSTED_SINCE.load(Ordering::SeqCst);
    let max_age = LAST_GOOD_MAX_AGE.as_micros() as i64;
    cache_ready() || (since > 0 && now.saturating_sub(since) <= max_age)
}

/// Subscribes to binding changes; call it before `cache`, so no change made during the load is
/// missed.
pub async fn subscribe() -> anyhow::Result<Arc<mpsc::Receiver<Event>>> {
    Ok(get_coordinator().await.watch(EVENT_PREFIX).await?)
}

/// Reloads an email when any node changes its bindings; a full reload every `RESYNC_INTERVAL`
/// bounds a missed event, and an untrusted cache reloads every `RETRY_DELAY` until one succeeds.
pub async fn watch(mut events: Arc<mpsc::Receiver<Event>>) -> anyhow::Result<()> {
    let mut resync = tokio::time::interval(RESYNC_INTERVAL);
    resync.tick().await;
    log::info!("Start watching sso bindings");
    loop {
        let receiver = Arc::get_mut(&mut events)
            .ok_or_else(|| anyhow::anyhow!("the sso binding receiver is shared"))?;
        let untrusted = !cache_ready();
        let closed = tokio::select! {
            event = receiver.recv() => match event {
                Some(event) => {
                    apply_event(event).await;
                    false
                }
                None => true,
            },
            _ = resync.tick() => {
                reload_all("the periodic binding reload").await;
                false
            }
            _ = tokio::time::sleep(RETRY_DELAY), if untrusted => {
                reload_all("reloading the untrusted binding cache").await;
                false
            }
        };
        if closed {
            log::error!("watch_sso_bindings: event channel closed; resubscribing");
            mark_not_ready();
            events = resubscribe().await;
        }
    }
}

async fn apply_event(event: Event) {
    let key = match event {
        Event::Put(ev) => ev.key,
        Event::Delete(ev) => ev.key,
        Event::Empty => return,
    };
    if let Some(email) = key
        .strip_prefix(EVENT_PREFIX)
        .and_then(|e| decode_url(e).ok())
    {
        reload(&email).await;
    }
}

async fn resubscribe() -> Arc<mpsc::Receiver<Event>> {
    loop {
        tokio::time::sleep(RETRY_DELAY).await;
        match subscribe().await {
            Ok(events) => {
                reload_all("reloading bindings after resubscribing").await;
                return events;
            }
            Err(e) => {
                mark_not_ready();
                log::error!("[SSO] resubscribing to binding changes failed: {e}");
            }
        }
    }
}

async fn reload_all(what: &str) {
    if let Err(e) = cache().await {
        log::error!("[SSO] {what} failed: {e}");
    }
}

fn mark_not_ready() {
    if READY.swap(false, Ordering::SeqCst) {
        UNTRUSTED_SINCE.store(now_micros(), Ordering::SeqCst);
        log::error!(
            "[SSO] the binding cache is untrusted until a full reload succeeds; requests use the last full load for at most {}s",
            LAST_GOOD_MAX_AGE.as_secs()
        );
    }
}

async fn load_all() -> anyhow::Result<hashbrown::HashMap<String, CachedBindings>> {
    let rows = get_db().await.list_primary(BINDING_PREFIX).await?;
    let mut pairs: hashbrown::HashMap<String, Vec<Binding>> = hashbrown::HashMap::new();
    let mut records = hashbrown::HashMap::new();
    // Skipping an undecodable record would let its email bind afresh, so the email is refused.
    let mut bad_pairs = std::collections::HashSet::new();
    let mut refused = std::collections::HashSet::new();
    for (key, value) in rows {
        if let Some(id) = key.strip_prefix(PAIR_PREFIX) {
            match serde_json::from_slice::<Binding>(&value) {
                Ok(binding) => pairs
                    .entry(binding.email.clone())
                    .or_default()
                    .push(binding),
                Err(e) => {
                    log::error!(
                        "[SSO] the binding {key} does not decode; its email is refused: {e}"
                    );
                    bad_pairs.insert(id.replace('/', "~"));
                }
            }
        } else if let Some(encoded) = key.strip_prefix(EMAIL_PREFIX) {
            let email = decode_url(encoded)?;
            match serde_json::from_slice::<EmailRecord>(&value) {
                Ok(record) => _ = records.insert(email, record),
                Err(e) => {
                    log::error!("[SSO] the bindings of {email} do not decode; it is refused: {e}");
                    refused.insert(email);
                }
            }
        }
    }
    let mut rows: hashbrown::HashMap<String, infra::table::users::UserRow> =
        infra::table::users::list_rows()
            .await?
            .into_iter()
            .map(|(email, row)| (normalize_email(&email), row))
            .collect();
    let mut by_email = hashbrown::HashMap::with_capacity(records.len());
    for (email, record) in records {
        let listed: Vec<Binding> = pairs
            .remove(&email)
            .unwrap_or_default()
            .into_iter()
            .filter(|b| record.pairs.contains(&b.identity.id()))
            .collect();
        if record.pairs.iter().any(|id| bad_pairs.contains(id)) {
            refused.insert(email);
            continue;
        }
        let account = rows.remove(&email);
        let cached = record.into_cached(&email, listed, account);
        by_email.insert(email, cached);
    }
    for email in refused {
        let stale = CachedBindings {
            stale: true,
            ..Default::default()
        };
        by_email.insert(email, stale);
    }
    Ok(by_email)
}

/// Rewrites each keyless pair of this region's row on its revision; `put_pair` stamps the key.
async fn stamp_email(email: &str) -> anyhow::Result<usize> {
    let Some(row) = infra::table::users::find_row_primary(email).await? else {
        return Ok(0);
    };
    let (current, _) = load_snapshot(email).await?;
    let mut stamped = 0;
    for listed in current.bindings.iter().filter(|b| b.account_key.is_none()) {
        let Some((binding, revision)) = get_pair(&listed.identity).await? else {
            continue;
        };
        let local = binding.account_id.as_deref() == Some(row.id.as_str());
        if binding.email == email
            && binding.account_key.is_none()
            && local
            && put_pair(&binding, Some(revision)).await?
        {
            stamped += 1;
        }
    }
    if stamped > 0 {
        announce(email).await?;
    }
    Ok(stamped)
}

/// Another region's pair delete removes a keyless pair, one whose key a delete here tombstoned, or
/// an unsettled one; never the pair of an account re-created since.
async fn apply_pair_delete(key: &str, stored: Option<Binding>) -> anyhow::Result<()> {
    let Some(stored) = stored else {
        return Ok(());
    };
    let deleted = match &stored.account_key {
        None => true,
        Some(_) if stored.state == BindingState::Provisional => true,
        Some(account_key) => get_email_record(&normalize_email(&stored.email))
            .await?
            .is_some_and(|(record, _)| record.deleted_keys.contains(account_key)),
    };
    if deleted {
        get_db().await.delete_if_exists(key, false, false).await?;
    }
    Ok(())
}

/// Retires `old` only while its pair is still live for the same email and row; a user delete
/// in between leaves nothing to move.
async fn retire_live_source(
    old: &Binding,
    email: &str,
    moved_to: &Identity,
) -> anyhow::Result<bool> {
    bump_email_record(email).await?;
    for _ in 0..CAS_ATTEMPTS {
        let Some((mut binding, revision)) = get_pair(&old.identity).await? else {
            return Ok(false);
        };
        if binding.email != email
            || binding.account_id != old.account_id
            || !binding.state.is_live()
        {
            return Ok(false);
        }
        binding.state = BindingState::Retired;
        binding.moved_to = Some(moved_to.id());
        binding.updated_at = now_micros();
        if put_pair(&binding, Some(revision)).await? {
            return Ok(true);
        }
    }
    anyhow::bail!("binding {} kept changing", old.identity.id())
}

/// Writes the merge of a replicated pair and the stored one; never sent on again.
async fn apply_pair(key: &str, value: Bytes, incoming: StoredPair) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let stored = get_db().await.get_with_revision_primary(key).await?;
        let revision = stored.as_ref().map(|(_, rev)| *rev);
        let stored =
            stored.and_then(|(value, _)| serde_json::from_slice::<StoredPair>(&value).ok());
        let next = merged_pair(stored.clone(), incoming.clone());
        if stored.as_ref() == Some(&next) {
            return Ok(());
        }
        let value = if next == incoming {
            value.clone()
        } else {
            Bytes::from(serde_json::to_vec(&next)?)
        };
        if get_db().await.put_if_revision(key, value, revision).await? {
            return Ok(());
        }
    }
    anyhow::bail!("{key} kept changing")
}

async fn release_row(identity: &Identity, email: &str, row: &str) -> anyhow::Result<bool> {
    let region = crate::sso_outbox::local_region();
    for _ in 0..CAS_ATTEMPTS {
        let Some((mut binding, revision)) = get_pair(identity).await? else {
            return Ok(false);
        };
        if binding.email != email || binding.rows.made_for(&region, row) != Some(true) {
            return Ok(false);
        }
        binding.rows.release(row);
        if put_pair(&binding, Some(revision)).await? {
            return Ok(true);
        }
    }
    anyhow::bail!("binding {} kept changing", identity.id())
}

/// Runs under the email's lock, so no sign-in writes the pair between its delete and its
/// unlisting; deletes on the revision read, and leaves a pair replaced or promoted since alone.
async fn delete_if_provisional(
    identity: &Identity,
    email: &str,
    cutoff: i64,
) -> anyhow::Result<bool> {
    let Some((binding, revision)) = get_pair(identity).await? else {
        return Ok(false);
    };
    let stale = binding.state == BindingState::Provisional && binding.updated_at <= cutoff;
    if !stale || normalize_email(&binding.email) != email {
        return Ok(false);
    }
    if !cas_delete(&identity.key(), revision).await? {
        return Ok(false);
    }
    let id = identity.id();
    let unlisted = update_email_record(email, EmailGuard::Latest, |record| {
        record.pairs.retain(|p| *p != id);
    });
    if !unlisted.await? {
        anyhow::bail!("bindings of {email} kept changing");
    }
    log::warn!(
        "[SSO] {email}: a new sign-in method through {} was never settled; deleted",
        identity.connector_id
    );
    announce(email).await?;
    Ok(true)
}

/// Bumps the email key before a retirement, so a write guarded by `Seen` from before it refuses;
/// a deleted key stays deleted.
async fn bump_email_record(email: &str) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let Some((mut record, revision)) = get_email_record(email).await? else {
            return Ok(());
        };
        record.region = crate::sso_outbox::local_region();
        record.generation += 1;
        let value = Bytes::from(serde_json::to_vec(&record)?);
        if cas_put(&email_key(email), value, Some(revision)).await? {
            return Ok(());
        }
    }
    anyhow::bail!("bindings of {email} kept changing")
}

async fn commit_in(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
    settled: bool,
) -> anyhow::Result<WriteOutcome> {
    if !list_pair(binding, guard, settled).await? {
        return Ok(WriteOutcome::Changed);
    }
    write_listed_pair(binding, pair_revision, settled).await
}

async fn confirm_remap(
    binding: &Binding,
    pair_revision: Option<u64>,
    guard: EmailGuard,
    refused: impl Fn(&CachedBindings) -> bool,
    others: &[Identity],
    settled: bool,
) -> anyhow::Result<WriteOutcome> {
    let email = normalize_email(&binding.email);
    let current = load(&email).await?;
    let pending = current.pending_for(&binding.identity).cloned();
    let mut replaced: Vec<Identity> = current
        .bindings
        .iter()
        .filter(|b| {
            pending.as_ref().is_some_and(|pending| {
                b.state.is_live()
                    && b.identity != binding.identity
                    && binding
                        .account_id
                        .as_deref()
                        .map_or(b.account_id.is_none(), |row| current.counts(b, row))
                    && pending.remap_from.as_ref() == Some(&b.identity.connector_id)
            })
        })
        .map(|b| b.identity.clone())
        .collect();
    for other in others {
        if *other != binding.identity && !replaced.contains(other) {
            replaced.push(other.clone());
        }
    }
    if !list_pair(binding, guard, settled).await?
        || !pair_at(&binding.identity, pair_revision).await?
        || refused(&load(&email).await?)
    {
        return Ok(WriteOutcome::Changed);
    }
    if pending.is_none() && replaced.is_empty() {
        return write_listed_pair(binding, pair_revision, settled).await;
    }
    retire_pairs(&email, &replaced).await?;
    let outcome = write_listed_pair(binding, pair_revision, settled).await?;
    if outcome == WriteOutcome::Written && pending.is_some() {
        let dropped = update_email_record(&email, EmailGuard::Latest, |record| {
            record
                .pending
                .retain(|p| !p.identity.same_connector(&binding.identity));
        })
        .await?;
        if !dropped {
            anyhow::bail!("bindings of {email} kept changing");
        }
        if settled {
            announce(&email).await?;
        }
    }
    Ok(outcome)
}

async fn promote_in(binding: &Binding, settled: bool) -> anyhow::Result<bool> {
    let email = normalize_email(&binding.email);
    for _ in 0..CAS_ATTEMPTS {
        let Some((mut stored, revision)) = get_pair(&binding.identity).await? else {
            return Ok(false);
        };
        if stored.state != BindingState::Provisional
            || stored.email != email
            || stored.account_id != binding.account_id
        {
            return Ok(false);
        }
        stored.state = BindingState::Bound;
        stored.updated_at = now_micros();
        if put_pair(&stored, Some(revision)).await? {
            if settled {
                note_bound(&email, &stored).await?;
                announce(&email).await?;
            }
            return Ok(true);
        }
    }
    anyhow::bail!("binding {} kept changing", binding.identity.id())
}

/// Lists the pair on its email key, the first of `commit`'s two writes; an unsettled one leaves no
/// bound history, since its sign-in may still retire or hold it back.
async fn list_pair(binding: &Binding, guard: EmailGuard, settled: bool) -> anyhow::Result<bool> {
    let id = binding.identity.id();
    update_email_record(&binding.email, guard, |record| {
        if !record.pairs.contains(&id) {
            record.pairs.push(id.clone());
        }
        // A provisional pair leaves no history until promoted: the sweeper may delete it.
        if settled && binding.state != BindingState::Provisional {
            mark_bound(record, binding);
        }
    })
    .await
}

/// Records the account a promoted pair binds, as its listing does for a settled pair.
async fn note_bound(email: &str, binding: &Binding) -> anyhow::Result<()> {
    if !update_email_record(email, EmailGuard::Latest, |record| {
        mark_bound(record, binding)
    })
    .await?
    {
        anyhow::bail!("bindings of {email} kept changing");
    }
    Ok(())
}

/// Whether the pair key still holds `revision` (`None`: is still free).
async fn pair_at(identity: &Identity, revision: Option<u64>) -> anyhow::Result<bool> {
    Ok(get_pair(identity).await?.map(|(_, rev)| rev) == revision)
}

/// Writes a listed pair; a user delete since `list_pair` dropped the email key, so the pair is
/// dropped too.
async fn write_listed_pair(
    binding: &Binding,
    pair_revision: Option<u64>,
    settled: bool,
) -> anyhow::Result<WriteOutcome> {
    let (id, email) = (binding.identity.id(), normalize_email(&binding.email));
    if !put_pair(binding, pair_revision).await? {
        return Ok(WriteOutcome::Changed);
    }
    let still_listed = get_email_record(&email)
        .await?
        .is_some_and(|(record, _)| record.pairs.contains(&id));
    if !still_listed {
        delete_pair(&binding.identity, &email).await?;
    }
    // Other nodes decide from the primary; their caches get an unsettled pair once it settles.
    if settled {
        announce(&email).await?;
    }
    Ok(if still_listed {
        WriteOutcome::Written
    } else {
        WriteOutcome::Changed
    })
}

/// Deletes a pair key while it still names `email`, on the exact record read, so a pair an admin
/// moved to another email meanwhile stays.
async fn delete_pair(identity: &Identity, email: &str) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let Some((binding, revision)) = get_pair(identity).await? else {
            return Ok(());
        };
        if binding.email != email || cas_delete(&identity.key(), revision).await? {
            return Ok(());
        }
    }
    anyhow::bail!("binding {} kept changing", identity.id())
}

/// Leaves a tombstone naming the deleted rows and keys, then deletes the listed pairs, so another
/// region applies the pair deletes after the keys and its late writes for them never apply.
async fn clear_email_key(email: &str) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let Some((record, revision)) = get_email_record(email).await? else {
            return Ok(());
        };
        let mut deleted = record.deleted_accounts.clone();
        deleted.extend(record.retired_all_for.clone());
        let mut keys = record.deleted_keys.clone();
        keys.push(record.live_key(email));
        keys.extend(record.retired_all_key.clone());
        let listed: Vec<Identity> = record
            .pairs
            .iter()
            .filter_map(|id| Identity::from_id(id))
            .collect();
        for identity in &listed {
            if let Some((binding, _)) = get_pair(identity).await?
                && binding.email == email
            {
                deleted.extend(binding.account_id);
                keys.extend(binding.account_key);
            }
        }
        deleted.sort();
        deleted.dedup();
        keys.sort();
        keys.dedup();
        let tombstone = EmailRecord {
            generation: record.generation + 1,
            region: crate::sso_outbox::local_region(),
            deleted_accounts: deleted,
            deleted_keys: keys,
            deleted_at: Some(record.next_version()),
            deleted_micros: Some(now_micros()),
            lifted_at: record.lifted_at.clone(),
            ..Default::default()
        };
        let value = Bytes::from(serde_json::to_vec(&tombstone)?);
        if cas_put(&email_key(email), value, Some(revision)).await? {
            for identity in &listed {
                delete_pair(identity, email).await?;
            }
            return Ok(());
        }
    }
    anyhow::bail!("bindings of {email} kept changing")
}

async fn get_email_record(email: &str) -> anyhow::Result<Option<(EmailRecord, u64)>> {
    let Some((value, revision)) = get_db()
        .await
        .get_with_revision_primary(&email_key(email))
        .await?
    else {
        return Ok(None);
    };
    Ok(Some((serde_json::from_slice(&value)?, revision)))
}

/// The email's record and its revision, with each pair it lists for the email and that pair's
/// revision.
async fn read_listed(
    email: &str,
) -> anyhow::Result<(EmailRecord, Option<u64>, Vec<(Binding, u64)>)> {
    let (record, revision) = match get_email_record(email).await? {
        Some((record, revision)) => (record, Some(revision)),
        None => (EmailRecord::default(), None),
    };
    let mut listed = Vec::with_capacity(record.pairs.len());
    for id in &record.pairs {
        let Some(identity) = Identity::from_id(id) else {
            continue;
        };
        if let Some((binding, pair_revision)) = get_pair(&identity).await?
            && binding.email == email
        {
            listed.push((binding, pair_revision));
        }
    }
    Ok((record, revision, listed))
}

/// False when a `Seen` guard no longer matches.
async fn update_email_record(
    email: &str,
    guard: EmailGuard,
    mut change: impl FnMut(&mut EmailRecord),
) -> anyhow::Result<bool> {
    let email = normalize_email(email);
    let key = email_key(&email);
    for _ in 0..CAS_ATTEMPTS {
        let current = get_email_record(&email).await?;
        let revision = current.as_ref().map(|(_, rev)| *rev);
        if matches!(guard, EmailGuard::Seen(seen) if seen != revision) {
            return Ok(false);
        }
        let mut record = current.map(|(r, _)| r).unwrap_or_default();
        change(&mut record);
        record.account_key = Some(record.live_key(&email));
        record.region = crate::sso_outbox::local_region();
        record.generation += 1;
        let value = Bytes::from(serde_json::to_vec(&record)?);
        if cas_put(&key, value, revision).await? {
            return Ok(true);
        }
    }
    anyhow::bail!("bindings of {email} kept changing")
}

/// Retires one listed pair while it names `email`; an absent one gets a retired placeholder made
/// for `account`, so a write that expects it free fails.
async fn retire_listed(
    identity: &Identity,
    email: &str,
    account: Option<&str>,
) -> anyhow::Result<()> {
    for _ in 0..CAS_ATTEMPTS {
        let (binding, revision) = match get_pair(identity).await? {
            // A retire-all takes every listed pair, whatever row or region made it.
            Some((binding, _))
                if binding.email != email || binding.state == BindingState::Retired =>
            {
                return Ok(());
            }
            Some((binding, revision)) => (binding, Some(revision)),
            None => (placeholder(identity, email, account), None),
        };
        let now = now_micros();
        let retired = Binding {
            state: BindingState::Retired,
            retired_at: Some(now),
            updated_at: now,
            ..binding
        };
        if put_pair(&retired, revision).await? {
            return Ok(());
        }
    }
    anyhow::bail!("binding {} kept changing", identity.id())
}

fn placeholder(identity: &Identity, email: &str, account: Option<&str>) -> Binding {
    let now = now_micros();
    Binding {
        identity: identity.clone(),
        email: email.to_string(),
        state: BindingState::Retired,
        subject_kind: SubjectKind::Upstream,
        bind_method: BindMethod::Admin,
        remap_from: None,
        account_id: account.map(str::to_string),
        sign_up_token: None,
        account_key: None,
        row_region: None,
        rows: Default::default(),
        first: false,
        moved_to: None,
        retired_at: Some(now),
        created_at: now,
        updated_at: now,
    }
}

fn mark_retired_all(record: &mut EmailRecord, email: &str, account_id: Option<&str>, by_org: bool) {
    let account_id = account_id.map(str::to_string);
    let key = account_id.as_ref().map(|_| record.live_key(email));
    let same =
        record.retired_all_for == account_id || (key.is_some() && record.retired_all_key == key);
    // An org admin's retire-all never downgrades an instance admin's lock of the same account.
    let instance_lock = same && !record.retired_all_by_org;
    let set = record.retired_all_for.is_some() || record.retired_all_key.is_some();
    match (&account_id, set) {
        (Some(_), _) => {
            record.retired_all_at = Some(record.next_version());
            record.retired_all_micros = Some(now_micros());
        }
        (None, true) => record.lifted_at = Some(record.next_version()),
        (None, false) => {}
    }
    record.retired_all_for.clone_from(&account_id);
    record.retired_all_key = key;
    record.retired_all_by_org = by_org && account_id.is_some() && !instance_lock;
}

fn mark_account_deleted(record: &mut EmailRecord, row: &str, key: &str, pairs: &[String]) {
    record.pairs.retain(|p| !pairs.contains(p));
    record.deleted_accounts.push(row.to_string());
    record.deleted_accounts.sort();
    record.deleted_accounts.dedup();
    record.deleted_keys.push(key.to_string());
    record.deleted_keys.sort();
    record.deleted_keys.dedup();
    record.deleted_micros = Some(now_micros());
    if record.retired_all_for.as_deref() == Some(row)
        || record.retired_all_key.as_deref() == Some(key)
    {
        record.retired_all_for = None;
        record.retired_all_key = None;
        record.retired_all_by_org = false;
    }
    if record.bound_for.as_deref() == Some(row) {
        record.bound_for = None;
    }
    if record.bound_key.as_deref() == Some(key) {
        record.bound_key = None;
    }
    record
        .pending
        .retain(|p| p.account_id.as_deref() != Some(row) && p.account_key.as_deref() != Some(key));
}

fn mark_bound(record: &mut EmailRecord, binding: &Binding) {
    if binding.account_id.is_some() {
        record.bound_for.clone_from(&binding.account_id);
    }
    if binding.account_key.is_some() {
        record.bound_key.clone_from(&binding.account_key);
    }
}

fn note_in(record: &mut EmailRecord, ids: &[String], by_org: bool) {
    record.org_retired.retain(|id| !ids.contains(id));
    if by_org {
        record.org_retired.extend(ids.iter().cloned());
    }
}

/// A binding store write under a writer lock lands only while the lock is still held.
async fn cas_put(key: &str, value: Bytes, revision: Option<u64>) -> anyhow::Result<bool> {
    crate::sso_lock::fence().await?;
    crate::sso_outbox::put_if_revision(key, value, revision).await
}

async fn cas_delete(key: &str, revision: u64) -> anyhow::Result<bool> {
    crate::sso_lock::fence().await?;
    crate::sso_outbox::delete_if_revision(key, revision).await
}

/// Writes a pair stamped with its email's generation and this region; un-retiring it is an admin
/// restore, the only write another region lets undo a retirement.
async fn put_pair(binding: &Binding, revision: Option<u64>) -> anyhow::Result<bool> {
    let key = binding.identity.key();
    let email = normalize_email(&binding.email);
    let record = get_email_record(&email).await?.map(|(record, _)| record);
    let region = crate::sso_outbox::local_region();
    let mut binding = binding.clone();
    let local_row = infra::table::users::find_row_primary(&email)
        .await?
        .map(|row| row.id);
    // A pair made for this region's row carries the live key; another region's keeps its own.
    if binding.account_id.is_some() && binding.account_id == local_row {
        let live = record.as_ref().map_or_else(
            || derive_account_key(&email, &[]),
            |record| record.live_key(&email),
        );
        binding.account_key = Some(live);
        binding.row_region = Some(region.clone());
    } else if binding.account_key.is_some() && binding.row_region.is_none() {
        binding.row_region = Some(region.clone());
    }
    if binding.row_region.as_ref() == Some(&region)
        && let Some(row) = &binding.account_id
    {
        binding.rows.note(&region, row);
    }
    let version = record.map(|r| r.version()).unwrap_or_default();
    let version = Version { region, ..version };
    let prior = match get_db().await.get_with_revision_primary(&key).await? {
        Some((value, _)) => serde_json::from_slice::<StoredPair>(&value).ok(),
        None => None,
    };
    if let Some(prior) = &prior {
        binding.retired_at = binding.retired_at.max(prior.binding.retired_at);
    }
    // A sign-up racing another one for the same account keeps the row ids that one recorded.
    if let Some(prior) = prior
        .as_ref()
        .filter(|p| same_account(&p.binding, &binding))
    {
        binding.rows.union(&prior.binding.rows);
        // The request check exempts the token whose sign-in created the row; a relink keeps it.
        if binding.sign_up_token.is_none() {
            binding.sign_up_token = prior.binding.sign_up_token.clone();
        }
    }
    let restored = match prior {
        Some(prior) if prior.binding.state == BindingState::Retired && binding.state.is_live() => {
            Some(version.clone())
        }
        Some(prior) => prior.restored,
        None => None,
    };
    let stored = StoredPair {
        binding,
        version,
        restored,
    };
    cas_put(&key, Bytes::from(serde_json::to_vec(&stored)?), revision).await
}

fn same_account(a: &Binding, b: &Binding) -> bool {
    a.account_key.is_some() && a.account_key == b.account_key && a.email == b.email
}

/// The copy [`StoredPair::keeps`] picks, carrying both copies' row ids when both were made for
/// one account, as first sign-ins of one identity in two regions at once leave them.
fn merged_pair(stored: Option<StoredPair>, incoming: StoredPair) -> StoredPair {
    let Some(stored) = stored else {
        return incoming;
    };
    let (mut kept, other) = if stored.keeps(&incoming) {
        (stored, incoming)
    } else {
        (incoming, stored)
    };
    if same_account(&kept.binding, &other.binding) {
        kept.binding.rows.union(&other.binding.rows);
    }
    kept.binding.retired_at = kept.binding.retired_at.max(other.binding.retired_at);
    kept
}

/// The newer record by version, with every pair and the history either one lists; a retire-all
/// holds until a newer lift, and a delete's tombstone stays.
fn merged(local: EmailRecord, incoming: EmailRecord) -> EmailRecord {
    let (mut kept, other) = if incoming.version() > local.version() {
        (incoming, local)
    } else {
        (local, incoming)
    };
    for id in &other.pairs {
        if !kept.pairs.contains(id) {
            kept.pairs.push(id.clone());
        }
    }
    merge_lock(&mut kept, &other);
    kept.bound_for = kept.bound_for.take().or(other.bound_for.clone());
    kept.bound_key = kept.bound_key.take().or(other.bound_key.clone());
    kept.deleted_accounts
        .extend(other.deleted_accounts.iter().cloned());
    kept.deleted_accounts.sort();
    kept.deleted_accounts.dedup();
    kept.deleted_keys.extend(other.deleted_keys.iter().cloned());
    kept.deleted_keys.sort();
    kept.deleted_keys.dedup();
    kept.deleted_at = kept.deleted_at.clone().max(other.deleted_at.clone());
    kept.deleted_micros = kept.deleted_micros.max(other.deleted_micros);
    kept.retired_all_micros = kept.retired_all_micros.max(other.retired_all_micros);
    kept.account_key = merged_key(&kept, &other);
    let (rows, keys) = (kept.deleted_accounts.clone(), kept.deleted_keys.clone());
    let gone = |row: &Option<String>, key: &Option<String>| {
        row.as_ref().is_some_and(|r| rows.contains(r))
            || key.as_ref().is_some_and(|k| keys.contains(k))
    };
    if gone(&kept.retired_all_for, &kept.retired_all_key) {
        kept.retired_all_for = None;
        kept.retired_all_key = None;
        kept.retired_all_by_org = false;
    }
    if gone(&kept.bound_for, &None) {
        kept.bound_for = None;
    }
    if gone(&None, &kept.bound_key) {
        kept.bound_key = None;
    }
    kept.pending
        .retain(|p| !gone(&p.account_id, &p.account_key));
    kept.generation = kept.generation.max(other.generation);
    kept
}

/// The newest set retire-all of either record, unless a lift is newer; an unlifted instance
/// admin's lock of the same account keeps it an instance lock.
fn merge_lock(kept: &mut EmailRecord, other: &EmailRecord) {
    let set = |r: &EmailRecord| {
        (r.retired_all_for.is_some() || r.retired_all_key.is_some()).then(|| {
            (
                r.retired_all_at.clone().unwrap_or_default(),
                r.retired_all_for.clone(),
                r.retired_all_key.clone(),
                r.retired_all_by_org,
            )
        })
    };
    let sets: Vec<_> = set(kept).into_iter().chain(set(other)).collect();
    let newest_set = sets.iter().max_by(|a, b| a.0.cmp(&b.0)).cloned();
    let lifted = kept.lifted_at.clone().max(other.lifted_at.clone());
    let unlifted = |at: &Version| lifted.as_ref().is_none_or(|lift| lift <= at);
    match newest_set {
        Some((at, account, key, by_org)) if unlifted(&at) => {
            let instance_lock = sets.iter().any(|(set_at, for_account, for_key, org)| {
                !org && unlifted(set_at)
                    && ((account.is_some() && *for_account == account)
                        || (key.is_some() && *for_key == key))
            });
            kept.retired_all_for = account;
            kept.retired_all_key = key;
            kept.retired_all_by_org = by_org && !instance_lock;
            kept.retired_all_at = Some(at);
        }
        _ => {
            kept.retired_all_for = None;
            kept.retired_all_key = None;
            kept.retired_all_by_org = false;
        }
    }
    kept.lifted_at = lifted;
}

/// The newer record's key unless deleted, else the other's; two live keys mean the regions'
/// deletes diverged, and the newer one wins, so the loser's pairs stop counting.
fn merged_key(kept: &EmailRecord, other: &EmailRecord) -> Option<String> {
    let live = |key: &Option<String>| key.clone().filter(|k| !kept.deleted_keys.contains(k));
    match (live(&kept.account_key), live(&other.account_key)) {
        (Some(newer), Some(older)) if newer != older => {
            log::warn!("[SSO] two regions hold different live account keys; the newer one wins");
            Some(newer)
        }
        (Some(key), _) | (None, Some(key)) => Some(key),
        (None, None) => None,
    }
}

async fn merge_email_record(email: &str, incoming: EmailRecord) -> anyhow::Result<()> {
    let key = email_key(email);
    for _ in 0..CAS_ATTEMPTS {
        let stored = get_email_record(email).await?;
        let revision = stored.as_ref().map(|(_, rev)| *rev);
        let local = stored.map(|(record, _)| record);
        let next = match local.clone() {
            Some(local) => merged(local, incoming.clone()),
            None => incoming.clone(),
        };
        if local.as_ref() == Some(&next) {
            return Ok(());
        }
        let value = Bytes::from(serde_json::to_vec(&next)?);
        if get_db()
            .await
            .put_if_revision(&key, value, revision)
            .await?
        {
            return Ok(());
        }
    }
    anyhow::bail!("bindings of {email} kept changing")
}

pub(crate) fn email_key(email: &str) -> String {
    format!("{EMAIL_PREFIX}{}", encode_url(email))
}

/// Whether a stored email record names a deleted account, whose pairs never count again.
pub(crate) fn holds_tombstone(value: &[u8]) -> bool {
    serde_json::from_slice::<EmailRecord>(value)
        .is_ok_and(|r| !r.deleted_accounts.is_empty() || !r.deleted_keys.is_empty())
}

/// Refreshes this node at once and the other nodes through the coordinator.
async fn announce(email: &str) -> anyhow::Result<()> {
    let email = normalize_email(email);
    reload(&email).await;
    #[cfg(test)]
    ANNOUNCED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push((email.clone(), cached(&email).unwrap_or_default()));
    if config::get_config().common.local_mode {
        return Ok(());
    }
    let key = format!("{EVENT_PREFIX}{}", encode_url(&email));
    let sent = put_into_db_coordinator(&key, Bytes::new(), true, None).await;
    published(&email, sent.map_err(anyhow::Error::from))
}

/// A failed publish leaves the other nodes on the old bindings until their periodic reload, so
/// the caller gets the error and this node stops trusting its cache until a full reload.
fn published(email: &str, sent: anyhow::Result<()>) -> anyhow::Result<()> {
    sent.map_err(|e| {
        mark_not_ready();
        anyhow::anyhow!("announcing the bindings of {email} failed: {e}")
    })
}

fn reload_stripe(email: &str) -> &'static Mutex<()> {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::hash::DefaultHasher::new();
    email.hash(&mut hasher);
    let stripe = usize::try_from(hasher.finish() % RELOAD_STRIPES as u64).unwrap_or_default();
    &RELOAD_EMAIL[stripe]
}

/// A failed read marks the entry stale, so enforce refuses instead of trusting the old copy.
async fn reload(email: &str) {
    let _reload = RELOAD.read().await;
    let _email = reload_stripe(email).lock().await;
    match load(email).await {
        Ok(bindings) => {
            CACHE.insert(email.to_string(), bindings);
        }
        Err(e) => {
            log::error!("[SSO] reloading the bindings of {email} failed: {e}");
            CACHE.insert(
                email.to_string(),
                CachedBindings {
                    stale: true,
                    ..Default::default()
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_ids_round_trip_parts_holding_separators() {
        let identity = Identity {
            issuer: "dex:https://dex.x.io/dex#ldap".into(),
            connector_id: "ldap~1".into(),
            subject: "uid=a,ou=People".into(),
        };
        let id = identity.id();
        assert!(!id.contains('/'), "{id}");
        assert_eq!(Identity::from_id(&id), Some(identity));
        assert_eq!(Identity::from_id("a~b"), None);
        assert_eq!(Identity::from_id("a~b~c~d"), None);
    }

    fn bound(email: &str, subject: &str) -> Binding {
        Binding {
            identity: Identity {
                issuer: "dex:x#google".into(),
                connector_id: "google".into(),
                subject: format!("{email}-{subject}"),
            },
            email: email.to_string(),
            state: BindingState::Bound,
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
            account_id: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn states(cached: &CachedBindings, ids: &[&Identity]) -> Vec<Option<BindingState>> {
        ids.iter()
            .map(|id| cached.find(id).map(|b| b.state))
            .collect()
    }

    // A user delete drops every pair and link of the email, even a pair whose write raced it, so
    // a write decided before the delete fails and a new account binds afresh.
    #[tokio::test]
    async fn a_user_delete_drops_every_binding_of_the_email() {
        use crate::sso_link::{LinkPurpose, LinkRequest};

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let email = format!("del-{}@x.io", now_micros());
        let (old, raced, new) = (
            bound(&email, "old"),
            bound(&email, "raced"),
            bound(&email, "new"),
        );
        let latest = EmailGuard::Latest;
        assert_eq!(
            commit(&old, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        let (_, seen) = load_snapshot(&email).await.unwrap();
        let request = LinkRequest {
            email: email.clone(),
            purpose: LinkPurpose::Link {
                identity: new.identity.clone(),
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: "c".into(),
            account_id: "acct".into(),
            account_key: None,
            created_at: 0,
            expires_at: i64::MAX,
            used_at: None,
            code_hash: None,
            tries: 0,
            sends: vec![0],
        };
        assert!(crate::sso_link::put(&request, None).await.unwrap());
        assert!(list_pair(&raced, latest, true).await.unwrap());
        set_retired_all(&email, Some("acct"), true).await.unwrap();
        let (_, before_note) = load_snapshot(&email).await.unwrap();
        note_retired(&email, std::slice::from_ref(&old.identity), true)
            .await
            .unwrap();
        let noted = load(&email).await.unwrap();
        assert!(noted.all_retired("acct"), "a retire-all is stored");
        assert!(noted.retired_all_by_org, "an org admin set the retire-all");
        assert_eq!(
            noted.org_retired,
            [old.identity.id()],
            "who retired it is stored"
        );
        assert!(
            !lift_retired_all(&email, before_note).await.unwrap(),
            "a lift checked before a later write is refused"
        );
        assert!(load(&email).await.unwrap().all_retired("acct"));
        let (_, now) = load_snapshot(&email).await.unwrap();
        assert!(lift_retired_all(&email, now).await.unwrap());
        let lifted = load(&email).await.unwrap();
        assert!(!lifted.all_retired("acct") && !lifted.retired_all_by_org);
        assert!(
            lifted.retired_all_micros.is_some(),
            "a lift keeps the retire-all's time"
        );
        set_retired_all(&email, Some("acct"), false).await.unwrap();
        set_retired_all(&email, Some("acct"), true).await.unwrap();
        let kept = load(&email).await.unwrap();
        assert!(
            kept.all_retired("acct") && !kept.retired_all_by_org,
            "an org retire-all keeps an instance admin's lock"
        );

        delete_for_email(&email).await.unwrap();
        assert_eq!(
            write_listed_pair(&raced, None, true).await.unwrap(),
            WriteOutcome::Changed,
            "the raced write lands after the delete"
        );
        let guarded = commit(&new, None, EmailGuard::Seen(seen)).await.unwrap();
        assert_eq!(guarded, WriteOutcome::Changed, "decided before the delete");
        for id in [&old.identity, &raced.identity, &new.identity] {
            assert!(get_pair(id).await.unwrap().is_none(), "{id:?}");
        }
        assert!(crate::sso_link::get("c", &email).await.unwrap().is_none());
        let left = cached(&email).unwrap();
        let cleared = CachedBindings {
            account_key: left.account_key.clone(),
            ..Default::default()
        };
        assert_eq!(left, cleared, "bindings, links and the retire-all are gone");

        assert_eq!(
            commit(&new, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        let rebound = load(&email).await.unwrap();
        let ids = [&old.identity, &new.identity];
        assert_eq!(states(&rebound, &ids), [None, Some(BindingState::Bound)]);

        // A delete that lost its tombstone after the row went is completed by the outbox
        // sweep, so another region's pair stops counting; a user the delete kept stays bound.
        #[cfg(feature = "enterprise")]
        for (name, row_deleted) in [("tombstone lost", true), ("user kept", false)] {
            let email = format!("lost-{}@x.io", now_micros());
            let add = || async {
                let row_id = config::ider::ksuid();
                let user = config::meta::user::DBUser {
                    email: email.clone(),
                    first_name: String::new(),
                    last_name: String::new(),
                    password: String::new(),
                    salt: String::new(),
                    organizations: vec![],
                    is_external: true,
                    password_ext: None,
                };
                crate::user::add_new(&user, Some(row_id.clone()))
                    .await
                    .unwrap();
                row_id
            };
            let row_id = add().await;
            let pair = Binding {
                account_id: Some(row_id.clone()),
                ..bound(&email, "p")
            };
            assert_eq!(
                commit(&pair, None, latest).await.unwrap(),
                WriteOutcome::Written
            );
            let elsewhere = Binding {
                row_region: Some("r2".into()),
                ..get_pair(&pair.identity).await.unwrap().unwrap().0
            };
            let keys = [crate::sso_lock::LockKey::Email(&email)];
            let failed = crate::sso_lock::serialized::<()>(&keys, async {
                note_deleting(&email).await?;
                if row_deleted {
                    infra::table::users::remove(&email).await?;
                }
                anyhow::bail!("the tombstone write failed")
            });
            assert!(failed.await.is_err(), "{name}");
            let pending = crate::sso_outbox::queued_for(&email_key(&email)).await;
            assert_eq!(pending, 1, "{name}: the delete stays pending");
            let after = crate::sso_outbox::RESEND_AFTER.as_micros();
            let due = now_micros() + i64::try_from(after).unwrap();
            crate::sso_outbox::sweep_with(due, |_| std::future::ready(anyhow::Ok(()))).await;
            let pending = crate::sso_outbox::queued_for(&email_key(&email)).await;
            assert_eq!(pending, 0, "{name}: settled");
            let row_now = if row_deleted { add().await } else { row_id };
            let counted = load(&email).await.unwrap().counts(&elsewhere, &row_now);
            assert_eq!(
                counted, !row_deleted,
                "{name}: another region's pair counts"
            );
            let kept = get_pair(&pair.identity).await.unwrap().is_some();
            assert_eq!(kept, !row_deleted, "{name}: its pair");
        }
    }

    // A remap publishes the old binding's retirement before the new binding, so a node that
    // applies the published events never sees both live, and ends with the old one retired.
    #[tokio::test]
    async fn a_remap_retires_the_old_binding_before_publishing_the_new_one() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let rename = format!("mv-{}@x.io", now_micros());
        let old = bound(&rename, "s");
        let moved = Binding {
            identity: Identity {
                connector_id: "google2".into(),
                ..old.identity.clone()
            },
            ..old.clone()
        };
        let confirm = format!("cf-{}@x.io", now_micros());
        let replaced = bound(&confirm, "s");
        let pending = Binding {
            identity: Identity {
                connector_id: "okta".into(),
                subject: String::new(),
                ..replaced.identity.clone()
            },
            state: BindingState::PendingRemap,
            subject_kind: SubjectKind::Awaiting,
            remap_from: Some("google".into()),
            ..replaced.clone()
        };
        let confirmed = Binding {
            identity: Identity {
                subject: format!("{confirm}-u1"),
                ..pending.identity.clone()
            },
            state: BindingState::Bound,
            subject_kind: SubjectKind::Upstream,
            remap_from: None,
            ..replaced.clone()
        };
        let other_account = Binding {
            identity: Identity {
                subject: format!("{confirm}-other"),
                ..replaced.identity.clone()
            },
            account_id: Some("other-row".into()),
            ..replaced.clone()
        };
        let latest = EmailGuard::Latest;
        for binding in [&old, &replaced, &other_account] {
            assert_eq!(
                commit(binding, None, latest).await.unwrap(),
                WriteOutcome::Written
            );
        }
        put_pending(pending).await.unwrap();

        assert!(move_pair(&old, &moved).await.unwrap());
        let (_, seen) = load_snapshot(&confirm).await.unwrap();
        let stale = EmailGuard::Seen(seen.map(|rev| rev.wrapping_add(1)));
        let outcome = commit_confirming_remap(&confirmed, None, stale).await;
        assert_eq!(outcome.unwrap(), WriteOutcome::Changed);
        let ids = [&replaced.identity, &confirmed.identity];
        let kept = states(&load(&confirm).await.unwrap(), &ids);
        assert_eq!(
            kept,
            [Some(BindingState::Bound), None],
            "Changed retires nothing"
        );
        let outcome = commit_confirming_remap(&confirmed, None, latest).await;
        assert_eq!(outcome.unwrap(), WriteOutcome::Written);
        let other = states(&load(&confirm).await.unwrap(), &[&other_account.identity]);
        assert_eq!(
            other,
            [Some(BindingState::Bound)],
            "another account's binding"
        );
        let announced = ANNOUNCED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        for (email, from, to) in [
            (&rename, &old.identity, &moved.identity),
            (&confirm, &replaced.identity, &confirmed.identity),
        ] {
            let seen: Vec<_> = announced
                .iter()
                .filter(|(e, _)| e == email)
                .map(|(_, cached)| states(cached, &[from, to]))
                .collect();
            let (live, retired) = (Some(BindingState::Bound), Some(BindingState::Retired));
            assert!(
                seen.iter().all(|s| s[1] != live || s[0] == retired),
                "{email}: {seen:?}"
            );
            assert_eq!(seen.last().unwrap(), &[retired, live], "{email}");
        }
        assert!(
            cached(&confirm)
                .unwrap()
                .pending_for(&confirmed.identity)
                .is_none()
        );
        // A pair moved to another email leaves its account's history behind.
        unlist_pair(&confirm, &other_account.identity)
            .await
            .unwrap();
        let left = load(&confirm).await.unwrap();
        assert!(left.find(&other_account.identity).is_none(), "unlisted");
        assert_eq!(left.bound_for.as_deref(), Some("other-row"), "history kept");

        // Moving back revives the pair the move retired and notes where the other one went.
        let back = Binding {
            state: BindingState::Bound,
            ..old.clone()
        };
        assert!(move_pair(&moved, &back).await.unwrap(), "moved back");
        let ids = [&old.identity, &moved.identity];
        let (live, retired) = (Some(BindingState::Bound), Some(BindingState::Retired));
        assert_eq!(states(&load(&rename).await.unwrap(), &ids), [live, retired]);
        let left = get_pair(&moved.identity).await.unwrap().unwrap().0;
        assert_eq!(left.moved_to, Some(old.identity.id()), "moved back");

        // A source made for another row, or deleted with its user, is never moved.
        let third = Binding {
            identity: Identity {
                connector_id: "google3".into(),
                ..moved.identity.clone()
            },
            ..moved.clone()
        };
        let other_row = Binding {
            account_id: Some("other-row".into()),
            ..moved.clone()
        };
        assert!(!move_pair(&other_row, &third).await.unwrap(), "another row");
        delete_for_email(&rename).await.unwrap();
        assert!(!move_pair(&moved, &third).await.unwrap(), "deleted source");
        assert!(get_pair(&third.identity).await.unwrap().is_none());

        // A retirement between a sign-in's read and its commit bumps the email key, so the commit
        // guarded by that read refuses.
        let signin = format!("si-{}@x.io", now_micros());
        let (first, second) = (bound(&signin, "first"), bound(&signin, "second"));
        assert_eq!(
            commit(&first, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        let (_, seen) = load_snapshot(&signin).await.unwrap();
        retire_pairs(&signin, std::slice::from_ref(&first.identity))
            .await
            .unwrap();
        let outcome = commit(&second, None, EmailGuard::Seen(seen)).await;
        assert_eq!(outcome.unwrap(), WriteOutcome::Changed, "retired meanwhile");
        assert!(get_pair(&second.identity).await.unwrap().is_none());
        let (retired, revision) = get_pair(&first.identity).await.unwrap().unwrap();
        assert!(retired.retired_at.is_some(), "a retirement is timed");
        let restore = Binding {
            state: BindingState::Bound,
            retired_at: None,
            ..retired.clone()
        };
        assert_eq!(
            commit(&restore, Some(revision), latest).await.unwrap(),
            WriteOutcome::Written
        );
        let restored = get_pair(&first.identity).await.unwrap().unwrap().0;
        assert_eq!(
            restored.retired_at, retired.retired_at,
            "a restore keeps it"
        );

        // A link listed after the account's last method was retired refuses on the re-read.
        let linked = format!("rt-{}@x.io", now_micros());
        let (last, link) = (bound(&linked, "last"), bound(&linked, "link"));
        assert_eq!(
            commit(&last, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        retire_pairs(&linked, std::slice::from_ref(&last.identity))
            .await
            .unwrap();
        let all_retired = |current: &CachedBindings| {
            current
                .bindings
                .iter()
                .all(|b| b.state == BindingState::Retired)
        };
        let outcome = commit_confirming_remap_unless(&link, None, latest, all_retired, &[]).await;
        assert_eq!(
            outcome.unwrap(),
            WriteOutcome::Changed,
            "retired before the listing"
        );
        assert!(get_pair(&link.identity).await.unwrap().is_none());

        // A link through one of two raced first sightings retires the other.
        let raced_first = format!("raced-first-{}@x.io", now_micros());
        let first = |subject| Binding {
            first: true,
            account_id: Some("acct".into()),
            ..bound(&raced_first, subject)
        };
        let (mine, theirs) = (first("mine"), first("theirs"));
        for pair in [&mine, &theirs] {
            assert_eq!(
                commit(pair, None, latest).await.unwrap(),
                WriteOutcome::Written
            );
        }
        let current = load(&raced_first).await.unwrap();
        let others: Vec<Identity> = current
            .conflict("acct", now_micros())
            .iter()
            .filter(|b| b.identity != mine.identity)
            .map(|b| b.identity.clone())
            .collect();
        let linked = Binding {
            bind_method: BindMethod::Link,
            first: false,
            ..mine.clone()
        };
        let revision = get_pair(&mine.identity).await.unwrap().map(|(_, rev)| rev);
        let outcome =
            commit_confirming_remap_unless(&linked, revision, latest, |_| false, &others).await;
        assert_eq!(outcome.unwrap(), WriteOutcome::Written);
        let after = load(&raced_first).await.unwrap();
        let ids = [&mine.identity, &theirs.identity];
        let (live, retired) = (Some(BindingState::Bound), Some(BindingState::Retired));
        assert_eq!(
            states(&after, &ids),
            [live, retired],
            "the link's identity stays"
        );
        assert!(after.conflict("acct", now_micros()).is_empty());

        // A redemption waiting on a lock reads only after its holder wrote, so a retirement
        // or a domain bound meanwhile refuses it; a lock that stays taken refuses the writer.
        use crate::sso_lock::{LockKey, WritersBusy, serialized, serialized_within};
        async fn after_holder<T>(
            holder: &[LockKey<'_>],
            write: impl std::future::Future<Output = anyhow::Result<()>>,
            waiter: &[LockKey<'_>],
            work: impl std::future::Future<Output = anyhow::Result<T>>,
        ) -> anyhow::Result<T> {
            let (held, holding) = tokio::sync::oneshot::channel();
            let holder = serialized(holder, async {
                let _ = held.send(());
                tokio::time::sleep(Duration::from_millis(300)).await;
                write.await
            });
            let waiter = async {
                let _ = holding.await;
                serialized(waiter, work).await
            };
            let (wrote, waited) = tokio::join!(holder, waiter);
            wrote.unwrap();
            waited
        }
        let raced = format!("lk-{}@x.io", now_micros());
        let email_only = [LockKey::Email(&raced)];
        let (last, late, later) = (
            bound(&raced, "last"),
            bound(&raced, "late"),
            bound(&raced, "later"),
        );
        assert_eq!(
            commit(&last, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        let redemption = [LockKey::Domain("x.io"), LockKey::Email(&raced)];
        let retiring = retire_pairs(&raced, std::slice::from_ref(&last.identity));
        let link = async {
            let (_, seen) = load_snapshot(&raced).await?;
            commit_confirming_remap_unless(&late, None, EmailGuard::Seen(seen), all_retired, &[])
                .await
        };
        let outcome = after_holder(&email_only, retiring, &redemption, link).await;
        assert_eq!(
            outcome.unwrap(),
            WriteOutcome::Changed,
            "retire racing a link"
        );
        assert!(get_pair(&late.identity).await.unwrap().is_none());

        let domain_bound = AtomicBool::new(false);
        let bind_domain = async {
            domain_bound.store(true, Ordering::SeqCst);
            Ok(())
        };
        let redeem = async {
            if domain_bound.load(Ordering::SeqCst) {
                return Ok(WriteOutcome::Changed);
            }
            commit(&later, None, latest).await
        };
        let outcome = after_holder(
            &[LockKey::Domain("X.io.")],
            bind_domain,
            &redemption,
            redeem,
        );
        assert_eq!(
            outcome.await.unwrap(),
            WriteOutcome::Changed,
            "domain bound racing a redemption"
        );
        assert!(get_pair(&later.identity).await.unwrap().is_none());

        let (held, holding) = tokio::sync::oneshot::channel();
        let holder = serialized(&email_only, async {
            let _ = held.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
            Ok(())
        });
        let short = Duration::from_millis(50);
        let waiter = async {
            let _ = holding.await;
            let busy = serialized_within(&redemption, short, commit(&late, None, latest)).await;
            let freed = serialized_within(&[LockKey::Domain("x.io")], short, async { Ok(()) });
            (busy, freed.await)
        };
        let (held, (busy, freed)) = tokio::join!(holder, waiter);
        held.unwrap();
        let busy = busy.unwrap_err();
        assert!(
            busy.downcast_ref::<WritersBusy>().is_some(),
            "lock timeout: {busy}"
        );
        assert!(get_pair(&late.identity).await.unwrap().is_none());
        freed.expect("a refused writer releases the locks it took");

        // Under an expired lease, a link's late pair write fails on the retire-all's
        // placeholder, and a writer that lost its lease writes nothing.
        let late_link = format!("ph-{}@x.io", now_micros());
        let of_acct = |subject| Binding {
            account_id: Some("acct".into()),
            ..bound(&late_link, subject)
        };
        let (kept, linking) = (of_acct("kept"), of_acct("linking"));
        assert_eq!(
            commit(&kept, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        assert!(list_pair(&linking, latest, true).await.unwrap());
        let retirement = Retirement {
            identities: std::slice::from_ref(&kept.identity),
            by_org: Some(false),
            all_of: Some("acct"),
        };
        retire(&late_link, retirement).await.unwrap();
        assert_eq!(
            write_listed_pair(&linking, None, true).await.unwrap(),
            WriteOutcome::Changed,
            "a link write after the retire-all"
        );
        let after = load(&late_link).await.unwrap();
        let retired = Some(BindingState::Retired);
        let ids = [&kept.identity, &linking.identity];
        assert_eq!(states(&after, &ids), [retired, retired]);
        assert!(after.all_retired("acct"));

        let stalled = format!("ls-{}@x.io", now_micros());
        let stalled_lock = [LockKey::Email(&stalled)];
        let lost = serialized(&stalled_lock, async {
            crate::sso_lock::lose_leases();
            commit(&bound(&stalled, "s"), None, latest).await
        });
        let lost = lost.await.unwrap_err();
        assert!(lost.is::<WritersBusy>(), "lease lost before commit: {lost}");
        assert_eq!(
            load_snapshot(&stalled).await.unwrap().1,
            None,
            "nothing written"
        );
    }

    // Another region's writes apply by version, never by clock: a retirement holds until a newer
    // restore, a retire-all until a newer lift, and a delete's rows stay deleted.
    #[tokio::test]
    async fn a_replicated_write_never_brings_back_an_older_binding() {
        use BindingState::{Bound, Provisional, Retired};

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let v = |generation, region: &str| Version {
            generation,
            region: region.to_string(),
        };
        let of_acct = |email: &str, subject: &str, account: &str| Binding {
            account_id: Some(account.to_string()),
            ..bound(email, subject)
        };
        let pair = |binding: &Binding, state, version, restored| StoredPair {
            binding: Binding {
                state,
                ..binding.clone()
            },
            version,
            restored,
        };
        let raw = |stored: &StoredPair| Bytes::from(serde_json::to_vec(stored).unwrap());
        #[rustfmt::skip]
        let cases = [
            ("a later sign-in elsewhere after a retirement", (Retired, v(3, "a"), None), (Bound, v(5, "b"), None), Retired),
            ("a restore newer than the retirement", (Retired, v(3, "a"), None), (Bound, v(5, "b"), Some(v(4, "b"))), Bound),
            ("a restore of the same generation from an earlier region", (Retired, v(3, "b"), None), (Bound, v(5, "a"), Some(v(3, "a"))), Retired),
            ("a retirement racing a sign-in with a higher generation", (Bound, v(9, "b"), None), (Retired, v(4, "a"), None), Retired),
            ("a retirement older than the stored restore", (Bound, v(6, "b"), Some(v(6, "b"))), (Retired, v(5, "a"), None), Bound),
            ("the promotion of a provisional pair", (Provisional, v(3, "a"), None), (Bound, v(3, "a"), None), Bound),
            ("a provisional copy after its promotion", (Bound, v(3, "a"), None), (Provisional, v(3, "a"), None), Bound),
            ("a retirement of a provisional pair", (Provisional, v(3, "a"), None), (Retired, v(3, "a"), None), Retired),
        ];
        for (name, (from, at, restored), (to, incoming_at, incoming_restored), want) in cases {
            let email = format!("rep-{}@x.io", now_micros());
            let binding = of_acct(&email, "s", "acct");
            assert_eq!(
                commit(&binding, None, EmailGuard::Latest).await.unwrap(),
                WriteOutcome::Written
            );
            let key = binding.identity.key();
            // Each copy's retirement time is its generation, so the newest is the larger one.
            let newest = Some(i64::try_from(at.generation.max(incoming_at.generation)).unwrap());
            let mut stored = pair(&binding, from, at.clone(), restored);
            stored.binding.retired_at = Some(i64::try_from(at.generation).unwrap());
            get_db()
                .await
                .put(&key, raw(&stored), false, None)
                .await
                .unwrap();
            let mut incoming = pair(&binding, to, incoming_at.clone(), incoming_restored);
            incoming.binding.retired_at = Some(i64::try_from(incoming_at.generation).unwrap());
            apply_replica(&key, Some(raw(&incoming))).await.unwrap();
            let stamp = load(&email).await.unwrap();
            let stamp = stamp.find(&binding.identity).and_then(|b| b.retired_at);
            assert_eq!(stamp, newest, "{name}: the newest retirement time");
            let state = |c: Option<CachedBindings>| {
                c.and_then(|c| c.find(&binding.identity).map(|b| b.state))
            };
            assert_eq!(
                state(Some(load(&email).await.unwrap())),
                Some(want),
                "{name}: stored"
            );
            assert_eq!(
                state(cached(&email)),
                Some(want),
                "{name}: this node's cache"
            );
        }

        // A retire-all here holds against another region's sign-in writes of a higher generation,
        // and gives way only to a newer explicit lift.
        let email = format!("rec-{}@x.io", now_micros());
        let (local, remote) = (
            of_acct(&email, "local", "acct"),
            of_acct(&email, "remote", "acct"),
        );
        assert_eq!(
            commit(&local, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        set_retired_all(&email, Some("acct"), false).await.unwrap();
        let (record, _) = get_email_record(&email).await.unwrap().unwrap();
        let key = email_key(&email);
        let signed_in = EmailRecord {
            pairs: vec![remote.identity.id()],
            retired_all_for: None,
            retired_all_at: None,
            retired_all_micros: None,
            generation: record.generation + 5,
            region: "b".into(),
            ..record.clone()
        };
        let value = Bytes::from(serde_json::to_vec(&signed_in).unwrap());
        apply_replica(&key, Some(value)).await.unwrap();
        let (now, _) = get_email_record(&email).await.unwrap().unwrap();
        let mut listed = now.pairs.clone();
        listed.sort();
        let mut both = vec![local.identity.id(), remote.identity.id()];
        both.sort();
        assert_eq!(listed, both, "both listings kept");
        assert_eq!(
            now.retired_all_for.as_deref(),
            Some("acct"),
            "a retire-all holds"
        );
        assert_eq!(
            now.retired_all_micros, record.retired_all_micros,
            "so does its time"
        );
        let org_lock = EmailRecord {
            retired_all_for: Some("acct".into()),
            retired_all_key: now.retired_all_key.clone(),
            retired_all_at: Some(v(record.generation + 5, "b")),
            retired_all_by_org: true,
            ..signed_in.clone()
        };
        let value = Bytes::from(serde_json::to_vec(&org_lock).unwrap());
        apply_replica(&key, Some(value)).await.unwrap();
        let (merged_lock, _) = get_email_record(&email).await.unwrap().unwrap();
        assert!(
            !merged_lock.retired_all_by_org,
            "an org admin's newer lock never replaces an instance admin's"
        );
        let lift = EmailRecord {
            lifted_at: Some(v(record.generation + 6, "b")),
            generation: record.generation + 6,
            ..signed_in.clone()
        };
        let value = Bytes::from(serde_json::to_vec(&lift).unwrap());
        apply_replica(&key, Some(value)).await.unwrap();
        let (lifted, _) = get_email_record(&email).await.unwrap().unwrap();
        assert_eq!(lifted.retired_all_for, None, "a newer explicit lift");
        assert!(
            lifted.retired_all_micros.is_some(),
            "keeps the time it lifts"
        );

        // The history marker of a remapped account survives another region's newer record.
        #[rustfmt::skip]
        let histories = [
            ("a newer record without the history", (Some("acct"), 0), (None, 3), Some("acct")),
            ("a newer record's history", (Some("acct"), 0), (Some("acct2"), 3), Some("acct2")),
            ("an older record's history", (None, 5), (Some("acct"), 1), Some("acct")),
        ];
        for (name, (here, here_at), (incoming, incoming_at), want) in histories {
            let email = format!("hist-{}@x.io", now_micros());
            let binding = of_acct(&email, "h", "acct");
            assert_eq!(
                commit(&binding, None, EmailGuard::Latest).await.unwrap(),
                WriteOutcome::Written
            );
            let (base, _) = get_email_record(&email).await.unwrap().unwrap();
            let stored = EmailRecord {
                bound_for: here.map(str::to_string),
                generation: base.generation + here_at,
                ..base.clone()
            };
            let stored = Bytes::from(serde_json::to_vec(&stored).unwrap());
            get_db()
                .await
                .put(&email_key(&email), stored, false, None)
                .await
                .unwrap();
            let other = EmailRecord {
                bound_for: incoming.map(str::to_string),
                generation: base.generation + incoming_at,
                region: "b".into(),
                ..base.clone()
            };
            let value = Bytes::from(serde_json::to_vec(&other).unwrap());
            apply_replica(&email_key(&email), Some(value))
                .await
                .unwrap();
            let after = load(&email).await.unwrap();
            assert_eq!(after.bound_for.as_deref(), want, "{name}");
        }

        // Both regions derive one key, and another region's pair delete spares a live key's pair.
        let shared = format!("key-{}@x.io", now_micros());
        let live_key = derive_account_key(&shared, &[]);
        let keyed = Binding {
            account_key: Some(live_key.clone()),
            row_region: Some("b".into()),
            ..of_acct(&shared, "k", "b-row")
        };
        assert_eq!(
            commit(&keyed, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        let (here, _) = get_email_record(&shared).await.unwrap().unwrap();
        assert_eq!(here.account_key, Some(live_key), "minted here as there");
        apply_replica(&keyed.identity.key(), None).await.unwrap();
        let counted = load(&shared).await.unwrap();
        assert!(
            counted.counts(&counted.bindings[0], "a-row"),
            "a pair delete of a live key is ignored; the pair counts here"
        );

        // A delete leaves a tombstone: another region's later writes for the deleted row never
        // bring it back, while a new row's write applies.
        let gone = format!("del-{}@x.io", now_micros());
        let (old, new) = (
            of_acct(&gone, "old", "acct"),
            of_acct(&gone, "new", "acct2"),
        );
        assert_eq!(
            commit(&old, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        let (before, _) = get_email_record(&gone).await.unwrap().unwrap();
        delete_for_email(&gone).await.unwrap();
        let gone_key = before.live_key(&gone);
        let reborn = load(&gone).await.unwrap().account_key;
        assert!(
            reborn.is_some() && reborn != Some(gone_key.clone()),
            "a re-created account gets a new key"
        );
        let old_key = Binding {
            account_key: Some(gone_key.clone()),
            row_region: Some("b".into()),
            ..of_acct(&gone, "old-keyed", "b-row")
        };
        let stale_keyed = pair(&old_key, Bound, v(99, "b"), None);
        apply_replica(&old_key.identity.key(), Some(raw(&stale_keyed)))
            .await
            .unwrap();
        assert!(
            get_pair(&old_key.identity).await.unwrap().is_none(),
            "a stale write for a deleted key"
        );
        let stale = pair(&old, Bound, v(99, "b"), None);
        apply_replica(&old.identity.key(), Some(raw(&stale)))
            .await
            .unwrap();
        assert!(
            get_pair(&old.identity).await.unwrap().is_none(),
            "a stale pair write"
        );
        let stale_record = EmailRecord {
            retired_all_for: Some("acct".into()),
            retired_all_key: Some(gone_key),
            retired_all_at: Some(v(99, "b")),
            generation: 99,
            region: "b".into(),
            ..before
        };
        let value = Bytes::from(serde_json::to_vec(&stale_record).unwrap());
        apply_replica(&email_key(&gone), Some(value)).await.unwrap();
        let after = load(&gone).await.unwrap();
        assert!(
            after.bindings.is_empty()
                && after.retired_all_for.is_none()
                && after.retired_all_key.is_none()
                && after.bound_for.is_none(),
            "{after:?}"
        );
        let fresh = pair(&new, Bound, v(100, "b"), None);
        apply_replica(&new.identity.key(), Some(raw(&fresh)))
            .await
            .unwrap();
        let fresh_state = get_pair(&new.identity).await.unwrap().map(|(b, _)| b.state);
        assert_eq!(fresh_state, Some(Bound), "a new row's write");

        let pair_key = local.identity.key();
        apply_replica(&pair_key, None).await.unwrap();
        assert!(
            get_pair(&local.identity).await.unwrap().is_none(),
            "a pair delete"
        );
        apply_replica(&key, None).await.unwrap();
        assert_eq!(
            load_snapshot(&email).await.unwrap().1,
            None,
            "a record delete"
        );
        assert_eq!(cached(&email).map(|c| c.bindings.len()), Some(0));

        let browser = format!("rep-link-{}", now_micros());
        let link = crate::sso_link::LinkRequest {
            email: email.clone(),
            purpose: crate::sso_link::LinkPurpose::Link {
                identity: remote.identity.clone(),
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: browser.clone(),
            account_id: "acct".into(),
            account_key: None,
            created_at: 10,
            expires_at: i64::MAX,
            used_at: None,
            code_hash: Some("h".into()),
            tries: 0,
            sends: vec![0],
        };
        let link_key = link.key();
        let claimed = |tries| crate::sso_link::LinkRequest {
            used_at: Some(1),
            tries,
            ..link.clone()
        };
        let unused = |tries| crate::sso_link::LinkRequest {
            tries,
            ..link.clone()
        };
        let new_code = crate::sso_link::LinkRequest {
            created_at: 20,
            code_hash: Some("h2".into()),
            ..link.clone()
        };
        for (name, stored, incoming, taken) in [
            ("a used code stays used", claimed(3), unused(2), false),
            ("spent tries stay spent", claimed(3), claimed(2), false),
            (
                "a new code outlives an older claim",
                new_code.clone(),
                claimed(3),
                false,
            ),
            (
                "a new code outlives an older try",
                new_code.clone(),
                unused(2),
                false,
            ),
            (
                "a new code replaces a claim",
                claimed(3),
                new_code.clone(),
                true,
            ),
        ] {
            crate::sso_link::apply_replica(&link_key, None)
                .await
                .unwrap();
            assert!(crate::sso_link::put(&stored, None).await.unwrap(), "{name}");
            let value = Bytes::from(serde_json::to_vec(&incoming).unwrap());
            crate::sso_link::apply_replica(&link_key, Some(value))
                .await
                .unwrap();
            let kept = crate::sso_link::get(&browser, &email)
                .await
                .unwrap()
                .unwrap()
                .0;
            let want = if taken { incoming } else { stored };
            assert_eq!(kept, want, "{name}");
        }
        crate::sso_link::apply_replica(&link_key, None)
            .await
            .unwrap();
        assert!(
            crate::sso_link::get(&browser, &email)
                .await
                .unwrap()
                .is_none(),
            "a code delete"
        );

        // One identity's first sign-ins in two regions at once; whichever copy wins,
        // each region counts its own row and refuses a replacement row.
        let made_in = |region: &str| {
            let mut made = Binding {
                account_key: Some("k".into()),
                row_region: Some(region.into()),
                ..of_acct(&shared, "both", &format!("{region}-row"))
            };
            made.rows.note(region, &format!("{region}-row"));
            made
        };
        let (a, b) = (made_in("a"), made_in("b"));
        let (a, b) = (
            pair(&a, Bound, v(5, "a"), None),
            pair(&b, Bound, v(5, "b"), None),
        );
        for (stored, incoming) in [(a.clone(), b.clone()), (b, a)] {
            let merged = merged_pair(Some(stored), incoming).binding;
            for region in ["a", "b"] {
                let here = CachedBindings {
                    account_key: Some("k".into()),
                    region: region.into(),
                    ..Default::default()
                };
                let row = |r: &str| format!("{region}-{r}");
                assert!(here.counts(&merged, &row("row")), "{region}: its own row");
                assert!(
                    !here.counts(&merged, &row("other")),
                    "{region}: a replacement"
                );
            }
        }

        // A sign-up whose insert loses to another row leaves its pair unproven here: it
        // counts for neither that row nor a later replacement until the emailed link proves one.
        let raced = format!("raced-{}@x.io", now_micros());
        let user = |email: &str| config::meta::user::DBUser {
            email: email.to_string(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            organizations: vec![],
            is_external: true,
            password_ext: None,
        };
        let lost = config::ider::ksuid();
        let signed_up = Binding {
            account_key: Some(derive_account_key(&raced, &[])),
            ..of_acct(&raced, "r", &lost)
        };
        assert_eq!(
            commit(&signed_up, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        crate::user::add(&user(&raced)).await.unwrap();
        let landed = infra::table::users::get_id_by_email(&raced).await.unwrap();
        assert!(
            crate::user::add_new(&user(&raced), Some(lost))
                .await
                .is_err()
        );
        let landed = landed.unwrap();
        let now = load(&raced).await.unwrap();
        assert!(!now.counts(&now.bindings[0], &landed), "the row it lost to");
        let replaced = now.counts(&now.bindings[0], &config::ider::ksuid());
        assert!(!replaced, "a replacement row after the holder's delete");
        let (_, revision) = get_pair(&signed_up.identity).await.unwrap().unwrap();
        let linked = Binding {
            account_key: None,
            bind_method: BindMethod::Link,
            ..of_acct(&raced, "r", &landed)
        };
        let written = commit(&linked, Some(revision), EmailGuard::Latest).await;
        assert_eq!(written.unwrap(), WriteOutcome::Written);
        let now = load(&raced).await.unwrap();
        assert!(
            now.counts(&now.bindings[0], &landed),
            "the row the link proved"
        );

        // The link accepting an invite rewrites the sign-up pair and keeps the token that
        // created the row; a pair left by a deleted account keeps none for the new one.
        for (deleted, want) in [(false, Some("creating")), (true, None)] {
            let invited = format!("invited-{deleted}-{}@x.io", now_micros());
            let row = config::ider::ksuid();
            let key = derive_account_key(&invited, &[]);
            let signed_up = Binding {
                account_key: Some(if deleted { format!("gone-{key}") } else { key }),
                sign_up_token: Some("creating".into()),
                ..of_acct(&invited, "i", &row)
            };
            let written = commit(&signed_up, None, EmailGuard::Latest).await;
            assert_eq!(written.unwrap(), WriteOutcome::Written);
            crate::user::add_new(&user(&invited), Some(row.clone()))
                .await
                .unwrap();
            let (_, revision) = get_pair(&signed_up.identity).await.unwrap().unwrap();
            let linked = Binding {
                bind_method: BindMethod::Link,
                ..of_acct(&invited, "i", &row)
            };
            let written = commit(&linked, Some(revision), EmailGuard::Latest).await;
            assert_eq!(written.unwrap(), WriteOutcome::Written);
            let (stored, _) = get_pair(&linked.identity).await.unwrap().unwrap();
            assert_eq!(stored.sign_up_token.as_deref(), want, "deleted: {deleted}");
        }

        // The row it lost to is deleted, its tombstone not yet written, and a replacement lands
        // before the release runs.
        let swapped = format!("swapped-{}@x.io", now_micros());
        let lost = config::ider::ksuid();
        let signed_up = Binding {
            account_key: Some(derive_account_key(&swapped, &[])),
            ..of_acct(&swapped, "s", &lost)
        };
        assert_eq!(
            commit(&signed_up, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        crate::user::add(&user(&swapped)).await.unwrap();
        infra::table::users::remove(&swapped).await.unwrap();
        crate::user::add(&user(&swapped)).await.unwrap();
        let replacement = infra::table::users::get_id_by_email(&swapped)
            .await
            .unwrap();
        release_sign_up_row(&swapped, &lost).await.unwrap();
        let now = load(&swapped).await.unwrap();
        let counted = now.counts(&now.bindings[0], &replacement.unwrap());
        assert!(!counted, "a replacement that landed before the release");

        // The upgrade epoch is set once: a later start or another region's copy never moves it.
        record_upgrade_epoch(now_micros()).await.unwrap();
        let first = upgrade_epoch().await.unwrap();
        assert!(first.is_some());
        record_upgrade_epoch(i64::MAX).await.unwrap();
        apply_replica(EPOCH_KEY, Some(Bytes::from("1")))
            .await
            .unwrap();
        assert_eq!(upgrade_epoch().await.unwrap(), first);
        // A start that cannot read the epoch back fails, so a later start never sets a later one.
        get_db()
            .await
            .put(EPOCH_KEY, Bytes::from("x"), false, None)
            .await
            .unwrap();
        assert!(record_upgrade_epoch(now_micros()).await.is_err());
        let restored = Bytes::from(serde_json::to_vec(&first.unwrap()).unwrap());
        get_db()
            .await
            .put(EPOCH_KEY, restored, false, None)
            .await
            .unwrap();
    }

    // A provisional pair its sign-in never promoted is deleted once stale, leaving the
    // email as before that sign-in; a fresh one and a promoted one stay.
    #[tokio::test]
    async fn the_sweeper_deletes_a_stale_provisional_pair() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let now = now_micros();
        #[rustfmt::skip]
        let cases = [
            ("a stale provisional pair", BindingState::Provisional, 1, None),
            ("a provisional pair still settling", BindingState::Provisional, now, Some(BindingState::Provisional)),
            ("a stale bound pair", BindingState::Bound, 1, Some(BindingState::Bound)),
        ];
        for (name, state, updated_at, want) in cases {
            let email = format!("sweep-{}@x.io", now_micros());
            let pair = Binding {
                state,
                updated_at,
                account_id: Some("acct".into()),
                ..bound(&email, "s")
            };
            let written = commit(&pair, None, EmailGuard::Latest).await.unwrap();
            assert_eq!(written, WriteOutcome::Written, "{name}");
            delete_stale_provisional(now, PROVISIONAL_MAX_AGE).await;
            let stored = get_pair(&pair.identity)
                .await
                .unwrap()
                .map(|(b, _)| b.state);
            assert_eq!(stored, want, "{name}");
            let left = load(&email).await.unwrap();
            assert_eq!(
                (left.bindings.is_empty(), left.was_bound(Some("acct"))),
                (want.is_none(), want == Some(BindingState::Bound)),
                "{name}: the same user binds again as a first sighting"
            );
            let promoted = promote(&pair).await.unwrap();
            assert_eq!(
                promoted,
                want == Some(BindingState::Provisional),
                "{name}: promotable"
            );
        }

        // A sign-in holding the email's lock writes over a stale provisional pair it read;
        // the sweep waits for it and leaves the replacement listed and usable.
        let email = format!("sweep-raced-{}@x.io", now_micros());
        let stale = Binding {
            state: BindingState::Provisional,
            account_id: Some("acct".into()),
            ..bound(&email, "s")
        };
        let latest = EmailGuard::Latest;
        assert_eq!(
            commit(&stale, None, latest).await.unwrap(),
            WriteOutcome::Written
        );
        let replacement = Binding {
            state: BindingState::Bound,
            updated_at: now_micros(),
            ..stale.clone()
        };
        let lock = [crate::sso_lock::LockKey::Email(&email)];
        let (entered, holding) = tokio::sync::oneshot::channel();
        let sign_in = crate::sso_lock::serialized(&lock, async {
            let read = get_pair(&stale.identity).await?;
            let (_, revision) = read.ok_or_else(|| anyhow::anyhow!("no pair"))?;
            let _ = entered.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
            commit(&replacement, Some(revision), latest).await
        });
        let sweep = async {
            let _ = holding.await;
            delete_stale_provisional(now_micros(), PROVISIONAL_MAX_AGE).await
        };
        let (written, _) = tokio::join!(sign_in, sweep);
        assert_eq!(written.unwrap(), WriteOutcome::Written, "the sign-in lands");
        let left = load(&email).await.unwrap();
        assert_eq!(
            states(&left, &[&stale.identity]),
            [Some(BindingState::Bound)],
            "the replacement stays listed and usable"
        );

        // A pair written before keys for this region's row gets the account key.
        let email = format!("stamp-{}@x.io", now_micros());
        let row_id = config::ider::ksuid();
        let user = config::meta::user::DBUser {
            email: email.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            organizations: vec![],
            is_external: true,
            password_ext: None,
        };
        crate::user::add_new(&user, Some(row_id.clone()))
            .await
            .unwrap();
        let legacy = Binding {
            account_id: Some(row_id),
            ..bound(&email, "legacy")
        };
        assert_eq!(
            commit(&legacy, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        let keyless = StoredPair {
            binding: legacy.clone(),
            version: Version::default(),
            restored: None,
        };
        let raw = Bytes::from(serde_json::to_vec(&keyless).unwrap());
        let key = legacy.identity.key();
        get_db().await.put(&key, raw, false, None).await.unwrap();
        assert_eq!(stamp_email(&email).await.unwrap(), 1, "stamped once");
        let stamped = get_pair(&legacy.identity).await.unwrap().unwrap().0;
        assert_eq!(stamped.account_key, load(&email).await.unwrap().account_key);
    }

    // After a failed publish, subscription or reload, bindings and row ids are untrusted
    // until a full reload succeeds; a sign-up's row insert re-announces its email.
    #[tokio::test]
    async fn the_cache_is_trusted_only_after_a_full_reload() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let email = format!("watch-{}@x.io", now_micros());
        let binding = bound(&email, "w");
        assert_eq!(
            commit(&binding, None, EmailGuard::Latest).await.unwrap(),
            WriteOutcome::Written
        );
        cache().await.unwrap();
        assert!(cache_ready());
        assert_eq!(
            cached(&email).unwrap().account_id,
            None,
            "bound before its row"
        );
        // users.id is CHAR(27): a shorter id comes back space-padded on Postgres.
        let row_id = config::ider::ksuid();
        let user = config::meta::user::DBUser {
            email: email.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            organizations: vec![],
            is_external: true,
            password_ext: None,
        };
        crate::user::add_new(&user, Some(row_id.clone()))
            .await
            .unwrap();
        let read_id = || cached(&email).and_then(|c| c.account_id);
        assert_eq!(read_id(), Some(row_id.clone()), "the sign-up row's id");
        let row_created = infra::table::users::find_row(&email)
            .await
            .unwrap()
            .map(|row| row.created_at);
        let read_created = || cached(&email).and_then(|c| c.account_created_at);
        assert!(row_created.is_some());
        assert_eq!(read_created(), row_created, "the sign-up row's created_at");
        assert!(published(&email, Err(anyhow::anyhow!("down"))).is_err());
        assert!(!cache_ready(), "a failed publish untrusts the cache");
        let lost = now_micros();
        let max_age = LAST_GOOD_MAX_AGE.as_micros() as i64;
        assert!(
            cache_serves_requests(lost + max_age - 1_000_000),
            "requests keep the last full load for up to 300 s"
        );
        assert!(
            cached(&email).is_some_and(|c| c
                .bindings
                .iter()
                .any(|b| b.identity == binding.identity && b.state == BindingState::Bound)),
            "the old verdict stands meanwhile"
        );
        assert!(
            !cache_serves_requests(lost + max_age + 1_000_000),
            "then they fail closed"
        );
        cache().await.unwrap();
        assert!(
            cache_serves_requests(lost + 2 * max_age),
            "a reload ends the grace"
        );
        assert_eq!(read_created(), row_created, "a full reload reads it too");

        // A key naming no email fails the whole reload: no single email can be refused for it.
        let garbage = format!("{EMAIL_PREFIX}!not-base64-{}", now_micros());
        get_db()
            .await
            .put(&garbage, Bytes::from_static(b"{"), false, None)
            .await
            .unwrap();
        CACHE.insert(email.clone(), CachedBindings::default());
        let (closed, events) = mpsc::channel(1);
        drop(closed);
        let watcher = tokio::spawn(watch(Arc::new(events)));
        tokio::time::sleep(RETRY_DELAY * 3).await;
        let untrusted = !cache_ready();
        get_db()
            .await
            .delete_if_exists(&garbage, false, false)
            .await
            .unwrap();
        assert!(untrusted, "a failed reload leaves the cache untrusted");
        let reloaded = tokio::time::timeout(Duration::from_secs(20), async {
            while !cache_ready()
                || cached(&email).is_none_or(|c| c.bindings.is_empty())
                || read_id().is_none()
            {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        watcher.abort();
        assert!(
            reloaded.is_ok(),
            "a successful reload trusts the cache again and restores the row id"
        );
    }

    // An undecodable record makes only its email untrusted: the reload succeeds, so the node
    // starts, other emails keep their bindings, and that email's sign-ins are refused.
    #[tokio::test]
    async fn an_undecodable_record_refuses_only_its_email() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let (good, bad_record, bad_pair) = (
            format!("good-{run}@x.io"),
            format!("bad-record-{run}@x.io"),
            format!("bad-pair-{run}@x.io"),
        );
        let latest = EmailGuard::Latest;
        for email in [&good, &bad_record, &bad_pair] {
            commit(&bound(email, "a"), None, latest).await.unwrap();
        }
        let garbage = || Bytes::from_static(b"{not json");
        let db = get_db().await;
        let broken = [email_key(&bad_record), bound(&bad_pair, "a").identity.key()];
        for key in &broken {
            db.put(key, garbage(), false, None).await.unwrap();
        }
        let reloaded = cache().await;
        for key in &broken {
            db.delete_if_exists(key, false, false).await.unwrap();
        }
        assert!(
            reloaded.is_ok() && cache_ready(),
            "the reload stands: {reloaded:?}"
        );
        let kept = cached(&good).is_some_and(|c| !c.stale && c.bindings.len() == 1);
        assert!(kept, "another email keeps its binding");
        for email in [&bad_record, &bad_pair] {
            assert!(cached(email).is_some_and(|c| c.stale), "{email} is refused");
        }
    }
}
