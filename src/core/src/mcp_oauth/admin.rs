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

//! Connected apps and the MCP OAuth admin APIs: who may list, revoke and set policy, and the
//! audit target each action names. Lists and single revokes act on this region only.

use std::collections::{BTreeSet, HashMap, HashSet};

use ::db::sso_lock::LockKey;
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use config::{META_ORG_ID, utils::delegation::CLIENT_ID_PREFIX};
use infra::mcp_oauth::{
    grant::{self, AppClass, Grant},
    policy::{self, OrgPolicy, Switch},
    valid_user_id,
};
use serde::{Deserialize, Serialize};

use super::{
    ACCESS_READ, access_name, audit, end_generation, grant_parts, narrow_generation,
    registrable_domain,
};

pub const PAGE_SIZE: usize = 50;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct GrantRow {
    pub id: String,
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub client_name: String,
    pub client_domain: String,
    /// `unverified_local` for open registration, `domain_verified` for a metadata document.
    pub label: String,
    /// `local` or `web`.
    pub app_class: String,
    /// `read` or `role`; `read` while an admin's limit holds, whatever its owner approved.
    pub access: String,
    /// An admin limited every app of this person to read only.
    pub admin_read_only: bool,
    pub consented_at: i64,
    pub last_used_at: i64,
}

impl GrantRow {
    fn new(id: &str, user_id: &str, (email, name): (String, String), grant: Grant) -> Self {
        let label = if grant.client_id.starts_with(CLIENT_ID_PREFIX) {
            "unverified_local"
        } else {
            "domain_verified"
        };
        let app_class = match grant.app_class {
            AppClass::Local => "local",
            AppClass::Web => "web",
        };
        Self {
            id: id.to_string(),
            user_id: user_id.to_string(),
            email,
            name,
            client_name: grant.client_name,
            client_domain: grant.client_domain,
            label: label.to_string(),
            app_class: app_class.to_string(),
            access: access_name(grant.access).to_string(),
            admin_read_only: false,
            consented_at: grant.consented_at,
            last_used_at: grant.last_used_at,
        }
    }

    /// `q` is already lowercased.
    fn matches(&self, q: &str) -> bool {
        [
            &self.email,
            &self.name,
            &self.client_name,
            &self.client_domain,
        ]
        .into_iter()
        .any(|field| field.to_lowercase().contains(q))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct GrantPage {
    pub grants: Vec<GrantRow>,
    pub next_cursor: Option<String>,
    /// `null` outside a super cluster; lists here hold this region's connections only.
    pub region: Option<RegionNote>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct RegionNote {
    pub name: String,
    /// Every other region of the super cluster, sorted by name.
    pub others: Vec<OtherRegion>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct OtherRegion {
    pub name: String,
    /// That region's `{web_url}{base_uri}`, `null` when it has not published one.
    pub web_url: Option<String>,
}

/// The org switches as the policy API reads and writes them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Switches {
    pub mcp: bool,
    pub local_apps: bool,
    pub web_apps: bool,
}

impl Switches {
    fn of(policy: &OrgPolicy) -> Self {
        Self {
            mcp: policy.mcp,
            local_apps: policy.local_apps,
            web_apps: policy.web_apps,
        }
    }

    fn each(self) -> [(Switch, bool); 3] {
        [
            (Switch::Mcp, self.mcp),
            (Switch::LocalApps, self.local_apps),
            (Switch::WebApps, self.web_apps),
        ]
    }

    fn describe(self) -> String {
        self.each()
            .map(|(switch, on)| format!("{}={on}", switch.as_str()))
            .join(" ")
    }
}

/// A policy PUT body; an absent switch stays as stored, so admins editing different switches,
/// here or in another region, each keep their own change.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(default)]
pub struct SwitchChanges {
    pub mcp: Option<bool>,
    pub local_apps: Option<bool>,
    pub web_apps: Option<bool>,
}

impl SwitchChanges {
    fn applied_to(self, current: Switches) -> Switches {
        Switches {
            mcp: self.mcp.unwrap_or(current.mcp),
            local_apps: self.local_apps.unwrap_or(current.local_apps),
            web_apps: self.web_apps.unwrap_or(current.web_apps),
        }
    }
}

/// What a revoke or a narrowing did; the handler answers `NotFound` with 404 and `Refused` with
/// 403.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Revoked {
    /// The audit target that names the action.
    Done(String),
    NotFound,
    Refused,
}

/// What a page needs of one user row; `cut_off` is the user-wide one.
struct Person {
    email: String,
    name: String,
    cut_off: i64,
    signed_in_after: i64,
}

/// The org's Admin role, or root, as `ai/settings` checks; editors hold PUT on `mcp`.
pub async fn is_admin(org: &str, email: &str) -> bool {
    crate::users::is_org_admin(org, email).await
}

/// Only an admin of `_meta`, calling through `_meta`, edits the instance-wide blocked list.
pub async fn may_edit_blocked_list(org: &str, email: &str) -> bool {
    org == META_ORG_ID && crate::users::is_org_admin(META_ORG_ID, email).await
}

/// The key a cursor carries, or `None` when it is not one this API handed out.
pub fn cursor_key(cursor: &str) -> Option<String> {
    let raw = BASE64_URL_SAFE_NO_PAD.decode(cursor).ok()?;
    String::from_utf8(raw).ok()
}

/// The caller's own live grants in `org`, 50 a page.
pub async fn list_mine(
    org: &str,
    user_id: &str,
    after: Option<&str>,
    now: i64,
) -> anyhow::Result<GrantPage> {
    page(org, grant::list_user(org, user_id).await?, None, after, now).await
}

/// Every live grant in `org` whose person or app matches `q`, 50 a page.
pub async fn list_org(
    org: &str,
    q: Option<&str>,
    after: Option<&str>,
    now: i64,
) -> anyhow::Result<GrantPage> {
    page(org, grant::list_org(org).await?, q, after, now).await
}

/// Ends one grant's current generation; `reason` is `user` or `admin`.
pub async fn revoke_one(
    org: &str,
    user_id: &str,
    grant_id: &str,
    reason: &str,
    now: i64,
) -> anyhow::Result<Revoked> {
    if !valid_user_id(user_id) {
        return Ok(Revoked::Refused);
    }
    let Ok(key) = grant::grant_key(org, user_id, grant_id) else {
        return Ok(Revoked::NotFound);
    };
    let Some((grant, _)) = grant::get(&key).await? else {
        return Ok(Revoked::NotFound);
    };
    end_generation(&key, grant.created_at, now).await?;
    let detail = format!("grant={grant_id} reason={reason}");
    audit::log_only("mcp_grant_revoked", org, user_id, &detail);
    Ok(Revoked::Done(audit::grant_revoked(
        user_id, grant_id, reason,
    )))
}

/// "Make read-only" on one grant's current generation; `reason` is `user` or `admin`. The grant
/// check rereads it, so the app's next call reads only.
pub async fn narrow_one(
    org: &str,
    user_id: &str,
    grant_id: &str,
    reason: &str,
) -> anyhow::Result<Revoked> {
    if !valid_user_id(user_id) {
        return Ok(Revoked::Refused);
    }
    let Ok(key) = grant::grant_key(org, user_id, grant_id) else {
        return Ok(Revoked::NotFound);
    };
    let Some((grant, _)) = grant::get(&key).await? else {
        return Ok(Revoked::NotFound);
    };
    narrow_generation(&key, grant.created_at).await?;
    let detail = format!("grant={grant_id} access=read reason={reason}");
    audit::log_only("mcp_grant_narrowed", org, user_id, &detail);
    Ok(Revoked::Done(audit::grant_narrowed(
        user_id, grant_id, reason,
    )))
}

/// An admin's read-only limit on every app, now or later, of the person `grant_id` belongs to. No
/// grant changes, so lifting it gives each app back the access its owner approved.
pub async fn limit_person(
    org: &str,
    user_id: &str,
    grant_id: &str,
    on: bool,
    now: i64,
) -> anyhow::Result<Revoked> {
    if !valid_user_id(user_id) {
        return Ok(Revoked::Refused);
    }
    let Ok(key) = grant::grant_key(org, user_id, grant_id) else {
        return Ok(Revoked::NotFound);
    };
    let user = infra::table::users::find_by_id(user_id).await?;
    let (Some(user), Some(_)) = (user, grant::get(&key).await?) else {
        return Ok(Revoked::NotFound);
    };
    ::db::mcp_policy::put_read_only(org, &user.email, on, now).await?;
    audit::log_only("mcp_person_read_only", org, user_id, &format!("on={on}"));
    Ok(Revoked::Done(audit::person_limited(user_id, on)))
}

/// Writes the user's cut-off, which every region reads, then deletes their grants here.
pub async fn revoke_user(org: &str, user_id: &str, now: i64) -> anyhow::Result<Revoked> {
    if !valid_user_id(user_id) {
        return Ok(Revoked::Refused);
    }
    let Some(user) = infra::table::users::find_by_id(user_id).await? else {
        return Ok(Revoked::NotFound);
    };
    ::db::mcp_policy::revoke_user(org, &user.email, Some(user_id), now).await?;
    Ok(Revoked::Done(audit::grants_revoked_all(Some(user_id))))
}

/// "Revoke all connections": the org's `_all` cut-off, then this region's grants.
pub async fn revoke_org(org: &str, now: i64) -> anyhow::Result<String> {
    ::db::mcp_policy::revoke_org(org, now).await?;
    Ok(audit::grants_revoked_all(None))
}

pub async fn switches(org: &str) -> anyhow::Result<Switches> {
    Ok(Switches::of(&policy::org_policy(org).await?))
}

/// Writes only the switches `changes` sets to a new value, and answers the switches now with the
/// audit target. A failed write keeps the earlier ones; repeating the PUT completes it.
pub async fn put_switches(
    org: &str,
    changes: SwitchChanges,
    now: i64,
) -> anyhow::Result<(Switches, String)> {
    let turn = format!("{}/", policy::switch_key(org, Switch::Mcp)?);
    ::db::sso_lock::serialized(&[LockKey::Key(&turn)], async {
        let current = switches(org).await?;
        let next = changes.applied_to(current);
        for ((switch, was), (_, on)) in current.each().into_iter().zip(next.each()) {
            if was != on {
                ::db::mcp_policy::put_switch(org, switch, on, now).await?;
            }
        }
        let target = audit::policy_changed(&current.describe(), &next.describe());
        Ok((next, target))
    })
    .await
}

pub async fn blocked_domains() -> anyhow::Result<Vec<String>> {
    Ok(policy::blocked_domains().await?.to_vec())
}

/// Every entry must be its own registrable domain, the unit the check matches.
pub fn valid_blocked_list(domains: &[String]) -> bool {
    domains
        .iter()
        .all(|domain| registrable_domain(domain).as_deref() == Some(domain.as_str()))
}

/// `None` when the list is not valid; nothing is written then.
pub async fn put_blocked_domains(domains: &[String], now: i64) -> anyhow::Result<Option<String>> {
    if !valid_blocked_list(domains) {
        return Ok(None);
    }
    let before = policy::blocked_domains().await?;
    ::db::mcp_policy::put_blocked_domains(domains, now).await?;
    Ok(Some(blocked_change(&before, domains)))
}

/// The audit target of a blocked-list PUT: the domains it added and the ones it removed.
fn blocked_change(before: &[String], after: &[String]) -> String {
    let before: BTreeSet<&str> = before.iter().map(String::as_str).collect();
    let after: BTreeSet<&str> = after.iter().map(String::as_str).collect();
    let added: Vec<&str> = after.difference(&before).copied().collect();
    let removed: Vec<&str> = before.difference(&after).copied().collect();
    audit::blocked_domains_changed(&added, &removed)
}

/// The next page of `grants` after `after` that are live, by the org's cut-offs and each person's
/// user-wide one, and whose user row still exists.
async fn page(
    org: &str,
    mut grants: Vec<(String, Grant)>,
    q: Option<&str>,
    after: Option<&str>,
    now: i64,
) -> anyhow::Result<GrantPage> {
    let policy = policy::org_policy(org).await?;
    let q = q
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    grants.retain(|(key, _)| after.is_none_or(|after| key.as_str() > after));
    grants.sort_by(|a, b| a.0.cmp(&b.0));
    let mut people: HashMap<String, Person> = HashMap::new();
    let mut page = GrantPage {
        region: region_note().await,
        ..GrantPage::default()
    };
    let mut last_key = None;
    for (at, (key, grant)) in grants.iter().enumerate() {
        // One more than a page, so a page without dead or filtered grants reads people once.
        if at % (PAGE_SIZE + 1) == 0 {
            load_people(&mut people, &grants[at..], PAGE_SIZE + 1).await?;
        }
        let Some((_, user_id, id)) = grant_parts(key) else {
            continue;
        };
        let Some(person) = people.get(user_id) else {
            continue;
        };
        let cut_off = policy.cut_off(&person.email).max(person.cut_off);
        if grant.signed_in_at <= person.signed_in_after
            || grant::dead_since(grant, cut_off, now).is_some()
        {
            continue;
        }
        let account = (person.email.clone(), person.name.clone());
        let mut row = GrantRow::new(id, user_id, account, grant.clone());
        if policy.is_read_only(&person.email) {
            row.admin_read_only = true;
            row.access = access_name(ACCESS_READ).to_string();
        }
        if q.as_deref().is_some_and(|q| !row.matches(q)) {
            continue;
        }
        if page.grants.len() == PAGE_SIZE {
            page.next_cursor = last_key.map(|key: String| BASE64_URL_SAFE_NO_PAD.encode(key));
            break;
        }
        page.grants.push(row);
        last_key = Some(key.clone());
    }
    Ok(page)
}

/// Adds the people of the next `count` grants in one read of users and one of their cut-offs; a
/// user row that is gone adds nobody.
async fn load_people(
    people: &mut HashMap<String, Person>,
    grants: &[(String, Grant)],
    count: usize,
) -> anyhow::Result<()> {
    let ids: HashSet<String> = grants
        .iter()
        .take(count)
        .filter_map(|(key, _)| Some(grant_parts(key)?.1.to_string()))
        .filter(|id| !people.contains_key(id))
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = ids.into_iter().collect();
    let users = infra::table::users::find_by_ids(&ids).await?;
    let emails: Vec<String> = users.values().map(|user| user.email.clone()).collect();
    let cut_offs = policy::user_cut_offs(&emails).await?;
    people.extend(users.into_iter().map(|(id, user)| {
        let cut_off = cut_offs.get(&user.email).copied().unwrap_or_default();
        let person = Person {
            cut_off,
            signed_in_after: cut_off.max(user.password_updated_at.unwrap_or_default()),
            name: format!("{} {}", user.first_name, user.last_name)
                .trim()
                .to_string(),
            email: user.email,
        };
        (id, person)
    }));
    Ok(())
}

/// An unreadable cluster list still names this region, which stays true, and is logged. A region
/// named `default` or nothing gets no note, as its links would lead nowhere useful.
#[cfg(feature = "enterprise")]
async fn region_note() -> Option<RegionNote> {
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, super_cluster::kv::cluster,
    };

    let region = &get_o2_config().super_cluster.region;
    if !get_o2_config().super_cluster.enabled || region.is_empty() || region == "default" {
        return None;
    }
    let others = cluster::list_other_regions().await.unwrap_or_else(|e| {
        log::error!("[MCP_OAUTH] region note: cluster list unavailable: {e}");
        Vec::new()
    });
    Some(RegionNote {
        name: super::keys::region(),
        others: others
            .into_iter()
            .map(|(name, web_url)| OtherRegion { name, web_url })
            .collect(),
    })
}

#[cfg(not(feature = "enterprise"))]
async fn region_note() -> Option<RegionNote> {
    None
}

#[cfg(test)]
mod tests {
    use config::{ider::uuid, meta::user::UserRole, utils::time::now_micros};

    use super::*;
    use crate::mcp_oauth::{
        ACCESS_ROLE, check_in,
        test_support::{ISSUER, member, token},
    };

    fn sample(domain: &str, name: &str, at: i64) -> Grant {
        Grant {
            seq: 0,
            client_id: format!("https://{domain}/c.json"),
            app_class: AppClass::Web,
            client_name: name.to_string(),
            client_domain: domain.to_string(),
            redirect_host: domain.to_string(),
            redirect_hash: "h".to_string(),
            access: ACCESS_READ,
            region: "r1".to_string(),
            remote_machine: false,
            remote_machine_at: 0,
            created_at: at,
            consented_at: at,
            last_used_at: at,
            revoked_at: 0,
            signed_in_at: at,
        }
    }

    async fn seeded(org: &str, user_id: &str, domain: &str, name: &str) -> String {
        let grant = Grant {
            access: ACCESS_ROLE,
            ..sample(domain, name, now_micros())
        };
        let id = grant::grant_id(&grant.client_id);
        let key = grant::grant_key(org, user_id, &id).unwrap();
        assert!(grant::create(&key, &grant).await.unwrap());
        id
    }

    async fn live(org: &str, user_id: &str, id: &str) -> bool {
        access(org, user_id, id).await.is_some()
    }

    /// The access the grant check gives the grant's token, `None` once it is refused.
    async fn access(org: &str, user_id: &str, id: &str) -> Option<u8> {
        let key = grant::grant_key(org, user_id, id).unwrap();
        let (grant, _) = grant::get(&key).await.unwrap()?;
        let claims = token(org, user_id, id, &grant);
        let checked = check_in("r1", ISSUER, &claims, org, now_micros()).await;
        checked.unwrap().ok().map(|caller| caller.access)
    }

    fn ids(page: &GrantPage) -> Vec<&str> {
        page.grants.iter().map(|row| row.id.as_str()).collect()
    }

    #[test]
    fn a_blocked_list_change_names_the_domains_added_and_removed() {
        let list = |raw: &str| {
            raw.split_whitespace()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        for (before, after, want) in [
            ("", "b.org a.org", "added=a.org,b.org removed=none"),
            ("a.org b.org", "b.org", "added=none removed=a.org"),
            ("a.org", "c.org", "added=c.org removed=a.org"),
            ("a.org", "a.org", "added=none removed=none"),
        ] {
            let got = blocked_change(&list(before), &list(after));
            let want = format!("mcp_policy_changed blocked_domains {want}");
            assert_eq!(got, want, "{before} -> {after}");
        }
    }

    #[tokio::test]
    async fn an_admins_limit_holds_for_every_app_until_it_is_lifted() {
        let org = format!("mcp_limit_{}", uuid().to_lowercase());
        let (user_id, _) = member(&org, UserRole::Editor).await;
        let own = seeded(&org, &user_id, "own.example", "Own").await;
        narrow_one(&org, &user_id, &own, "user").await.unwrap();
        let gone = seeded(&org, &user_id, "gone.example", "Gone").await;
        let revoked = revoke_one(&org, &user_id, &gone, "admin", now_micros()).await;
        assert!(matches!(revoked.unwrap(), Revoked::Done(_)));
        let mut full: Vec<String> = Vec::new();
        for (step, limited) in [("revoked", false), ("limited", true), ("lifted", false)] {
            if let Some(id) = full.first() {
                let changed = limit_person(&org, &user_id, id, limited, now_micros()).await;
                let target = audit::person_limited(&user_id, limited);
                assert_eq!(changed.unwrap(), Revoked::Done(target), "{step}");
            }
            // As a consent that raced the limit does, it stores full access after it.
            full.push(seeded(&org, &user_id, &format!("{step}.example"), step).await);
            let want = if limited { ACCESS_READ } else { ACCESS_ROLE };
            for id in &full {
                assert_eq!(access(&org, &user_id, id).await, Some(want), "{step}");
            }
            assert_eq!(access(&org, &user_id, &own).await, Some(ACCESS_READ));
            let listed = list_org(&org, None, None, now_micros()).await.unwrap();
            assert_eq!(listed.grants.len(), full.len() + 1, "{step}");
            for row in listed.grants {
                let want = if row.id == own { ACCESS_READ } else { want };
                let shown = (row.access.as_str(), row.admin_read_only);
                assert_eq!(shown, (access_name(want), limited), "{step}");
            }
        }
    }

    #[tokio::test]
    async fn grant_admin_outcomes() {
        // A fresh org each run, so its listing and switches start empty on a kept database.
        let org = format!("mcp_admin_{}", uuid().to_lowercase());
        let (admin_id, admin) = member(&org, UserRole::Admin).await;
        let (editor_id, editor) = member(&org, UserRole::Editor).await;
        let (_, elsewhere) = member("mcp_admin_other", UserRole::Admin).await;
        let (_, meta_admin) = member(META_ORG_ID, UserRole::Admin).await;
        assert!(is_admin(&org, &admin).await);
        assert!(!is_admin(&org, &editor).await);
        assert!(!is_admin(&org, &elsewhere).await);
        assert!(may_edit_blocked_list(META_ORG_ID, &meta_admin).await);
        assert!(!may_edit_blocked_list(&org, &admin).await);
        assert!(!may_edit_blocked_list(META_ORG_ID, &admin).await);
        assert!(valid_blocked_list(&["example.com".to_string()]));
        for bad in ["sub.example.com", "Example.com", "com", ""] {
            assert!(!valid_blocked_list(&[bad.to_string()]), "{bad}");
            let put = put_blocked_domains(&[bad.to_string()], now_micros()).await;
            assert_eq!(put.unwrap(), None, "{bad}");
        }

        for i in 0..=PAGE_SIZE {
            seeded(&org, &editor_id, &format!("app{i:02}.example"), "Tool").await;
        }
        let mine = seeded(&org, &admin_id, "zed.example", "Zed Desktop").await;
        assert_eq!(
            ids(&list_mine(&org, &admin_id, None, now_micros())
                .await
                .unwrap()),
            [mine.as_str()]
        );
        let first = list_org(&org, None, None, now_micros()).await.unwrap();
        let after = cursor_key(first.next_cursor.as_deref().unwrap()).unwrap();
        let second = list_org(&org, None, Some(&after), now_micros())
            .await
            .unwrap();
        assert_eq!((first.grants.len(), second.grants.len()), (PAGE_SIZE, 2));
        assert_eq!(second.next_cursor, None);
        let body = serde_json::to_value(&first).unwrap();
        assert_eq!(body.get("region"), Some(&serde_json::Value::Null));
        let seen: HashSet<&str> = ids(&first).into_iter().chain(ids(&second)).collect();
        assert_eq!(seen.len(), PAGE_SIZE + 2);
        let upper = admin.to_uppercase();
        for (q, want) in [
            ("zed DESK", 1),
            ("ZED.example", 1),
            (upper.as_str(), 1),
            ("app07", 1),
        ] {
            let found = list_org(&org, Some(q), None, now_micros()).await.unwrap();
            assert_eq!(found.grants.len(), want, "{q}");
        }
        let named = list_org(&org, Some("lovelace"), None, now_micros())
            .await
            .unwrap();
        assert_eq!(named.grants.len(), PAGE_SIZE, "name");
        let (wide_id, wide_email) = member(&org, UserRole::Editor).await;
        seeded(&org, &wide_id, "wide.example", "Wide").await;
        policy::bump_user_cut_off(&wide_email, now_micros())
            .await
            .unwrap();
        let hidden = list_org(&org, Some("wide.example"), None, now_micros()).await;
        let own = list_mine(&org, &wide_id, None, now_micros()).await;
        assert!(hidden.unwrap().grants.is_empty() && own.unwrap().grants.is_empty());

        // "Make read-only" holds from the next call, and repeating it never widens the grant.
        let row = |page: GrantPage| page.grants[0].access.clone();
        assert_eq!(
            row(list_mine(&org, &admin_id, None, now_micros())
                .await
                .unwrap()),
            "role"
        );
        assert_eq!(access(&org, &admin_id, &mine).await, Some(ACCESS_ROLE));
        for step in ["narrowed", "again"] {
            let narrowed = narrow_one(&org, &admin_id, &mine, "user").await.unwrap();
            let target = audit::grant_narrowed(&admin_id, &mine, "user");
            assert_eq!(narrowed, Revoked::Done(target), "{step}");
            assert_eq!(
                access(&org, &admin_id, &mine).await,
                Some(ACCESS_READ),
                "{step}"
            );
        }
        assert_eq!(
            row(list_mine(&org, &admin_id, None, now_micros())
                .await
                .unwrap()),
            "read"
        );
        for (user_id, grant_id, want) in [
            ("_all", mine.as_str(), Revoked::Refused),
            (admin_id.as_str(), "missing", Revoked::NotFound),
        ] {
            let got = narrow_one(&org, user_id, grant_id, "admin").await.unwrap();
            assert_eq!(got, want, "narrow {user_id}/{grant_id}");
        }

        let target = audit::grant_revoked(&admin_id, &mine, "user");
        let revoked = revoke_one(&org, &admin_id, &mine, "user", now_micros())
            .await
            .unwrap();
        assert_eq!(revoked, Revoked::Done(target));
        assert!(!live(&org, &admin_id, &mine).await);
        assert!(
            list_mine(&org, &admin_id, None, now_micros())
                .await
                .unwrap()
                .grants
                .is_empty()
        );
        for (user_id, grant_id, want) in [
            ("_all", mine.as_str(), Revoked::Refused),
            ("me", mine.as_str(), Revoked::Refused),
            (admin_id.as_str(), "missing", Revoked::NotFound),
        ] {
            let got = revoke_one(&org, user_id, grant_id, "admin", now_micros())
                .await
                .unwrap();
            assert_eq!(got, want, "{user_id}/{grant_id}");
        }
        let foreign = revoke_one("mcp_admin_other", &admin_id, &mine, "admin", now_micros()).await;
        assert_eq!(foreign.unwrap(), Revoked::NotFound);

        let one = seeded(&org, &editor_id, "one.example", "One").await;
        assert!(live(&org, &editor_id, &one).await);
        let user_target = Revoked::Done(audit::grants_revoked_all(Some(&editor_id)));
        assert_eq!(
            revoke_user(&org, &editor_id, now_micros()).await.unwrap(),
            user_target
        );
        assert_eq!(
            revoke_user(&org, "me", now_micros()).await.unwrap(),
            Revoked::Refused
        );
        let cut = policy::user_policy(&org, &editor_id, &editor)
            .await
            .unwrap();
        assert!(cut.cut_off(&editor) > 0 && !live(&org, &editor_id, &one).await);

        let last = seeded(&org, &admin_id, "last.example", "Last").await;
        assert!(live(&org, &admin_id, &last).await);
        let all_target = audit::grants_revoked_all(None);
        assert_eq!(revoke_org(&org, now_micros()).await.unwrap(), all_target);
        assert!(policy::org_policy(&org).await.unwrap().not_before_all > 0);
        assert!(!live(&org, &admin_id, &last).await);

        let next = Switches {
            mcp: true,
            local_apps: false,
            web_apps: true,
        };
        let changes = SwitchChanges {
            mcp: Some(true),
            local_apps: Some(false),
            web_apps: None,
        };
        let (after, changed) = put_switches(&org, changes, now_micros()).await.unwrap();
        assert_eq!(
            changed,
            "mcp_policy_changed from mcp=true local_apps=true web_apps=true to mcp=true \
             local_apps=false web_apps=true"
        );
        assert_eq!((after, switches(&org).await.unwrap()), (next, next));
        let db = infra::db::get_db().await;
        for (switch, written) in [(Switch::Mcp, false), (Switch::LocalApps, true)] {
            let key = policy::switch_key(&org, switch).unwrap();
            let stored = db.get_with_revision_primary(&key).await.unwrap();
            assert_eq!(stored.is_some(), written, "{switch:?}");
        }
        // two admins changing different switches both keep their change
        let (a, b) = (
            SwitchChanges {
                mcp: Some(false),
                ..SwitchChanges::default()
            },
            SwitchChanges {
                local_apps: Some(true),
                ..SwitchChanges::default()
            },
        );
        let (put_a, put_b) = tokio::join!(
            put_switches(&org, a, now_micros()),
            put_switches(&org, b, now_micros())
        );
        put_a.unwrap();
        put_b.unwrap();
        let both = Switches {
            mcp: false,
            local_apps: true,
            web_apps: true,
        };
        assert_eq!(switches(&org).await.unwrap(), both);
    }
}
