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

//! The per-request check of an MCP access token: its claims, then the grant it names, read from
//! this node's event-evicted caches; the only write is a detached `last_used_at` bump, once per
//! interval.

use config::{meta::user::UserRole, utils::delegation::McpClaims};
use infra::mcp_oauth::{Reads, grant};
use tokio::sync::Semaphore;

use super::{
    ACCESS_READ, ACCESS_ROLE, Refusal, Usable, known_scope, resource, scope_access, usable_by,
};

/// Detached `last_used_at` bumps in flight per node; a due check that finds none free skips its
/// bump, and the stored time stays due for the next call.
const TOUCH_SLOTS: usize = 8;

static TOUCHES: Semaphore = Semaphore::const_new(TOUCH_SLOTS);

/// Set only by the validator; a request extension, so a client can never supply it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpCaller {
    pub org: String,
    pub user_id: String,
    pub email: String,
    pub grant_key: String,
    pub client_id: String,
    /// The lowest of the grant's access, an admin's limit on the person and the token's scope.
    pub access: u8,
    /// From the membership cache, confirmed on the primary at most 60 s before.
    pub role: UserRole,
    pub is_external: bool,
}

/// Set only by the auth middleware for a service account or the SRE agent, never by a client.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceAccountCaller {
    pub email: String,
}

/// `check_in` for this region and the configured issuer; `now` is microseconds.
#[cfg(feature = "enterprise")]
pub async fn check(
    claims: &McpClaims,
    routed_org: &str,
    now: i64,
) -> anyhow::Result<Result<McpCaller, Refusal>> {
    let issuer = super::keys::o2_issuer()
        .ok_or_else(|| anyhow::anyhow!("[MCP_OAUTH] ZO_WEB_URL is not a valid URL"))?;
    check_in(&super::keys::region(), &issuer, claims, routed_org, now).await
}

/// The claims must name this region, this org's resource and the routed org; the grant must be
/// usable and still the generation and client the token was issued for.
pub async fn check_in(
    region: &str,
    issuer: &str,
    claims: &McpClaims,
    routed_org: &str,
    now: i64,
) -> anyhow::Result<Result<McpCaller, Refusal>> {
    let mismatch = [
        (claims.region != region, "region"),
        (claims.org != routed_org, "org"),
        (claims.aud != resource(issuer, &claims.org), "aud"),
        (!known_scope(&claims.scope), "scope"),
    ]
    .into_iter()
    .find_map(|(differs, claim)| differs.then_some(claim));
    if let Some(claim) = mismatch {
        log::debug!("[MCP_OAUTH] token refused: {claim} differs");
        return Ok(Err(Refusal::GrantGone));
    }
    let Ok(key) = grant::grant_key(&claims.org, &claims.sub, &claims.grant) else {
        return Ok(Err(Refusal::GrantGone));
    };
    // Absence is cached too, so a refusal is read again on the primary before it stands.
    match check_grant(claims, key.clone(), now, Reads::Cached).await? {
        Ok(caller) => Ok(Ok(caller)),
        Err(_) => check_grant(claims, key, now, Reads::Primary).await,
    }
}

async fn check_grant(
    claims: &McpClaims,
    key: String,
    now: i64,
    reads: Reads,
) -> anyhow::Result<Result<McpCaller, Refusal>> {
    let (grant, access, email, role, is_external) =
        match usable_by(&claims.org, &claims.sub, &key, "", now, reads).await? {
            Usable::Live {
                grant,
                access,
                email,
                role,
                is_external,
                ..
            } => (grant, access, email, role, is_external),
            Usable::Refused(refusal) => return Ok(Err(refusal)),
        };
    if grant.created_at != claims.grant_at
        || grant.client_id != claims.client
        || !(ACCESS_READ..=ACCESS_ROLE).contains(&grant.access)
    {
        log::debug!("[MCP_OAUTH] token refused: grant generation or client differs");
        return Ok(Err(Refusal::GrantGone));
    }
    if now - grant.last_used_at > grant::TOUCH_AFTER_MICROS
        && let Ok(permit) = TOUCHES.try_acquire()
    {
        let (key, generation) = (key.clone(), grant.created_at);
        tokio::spawn(async move {
            if let Err(e) = grant::touch(&key, generation, now).await {
                log::warn!("[MCP_OAUTH] last-used bump skipped: {e}");
            }
            drop(permit);
        });
    }
    Ok(Ok(McpCaller {
        org: claims.org.clone(),
        user_id: claims.sub.clone(),
        email,
        grant_key: key,
        access: access.min(scope_access(&claims.scope)),
        client_id: grant.client_id,
        role,
        is_external,
    }))
}

#[cfg(test)]
mod tests {
    use ::db::sso_binding::{self, Binding, EmailGuard, Retirement};
    use common::infra::config::ORG_USERS;
    use config::{
        META_ORG_ID,
        meta::user::UserRole,
        utils::{delegation::SCOPE_MCP_READ, time::now_micros},
    };
    use infra::mcp_oauth::{
        ALL_USERS, cache,
        grant::{ABSOLUTE_CAP_MICROS, Grant, IDLE_CAP_MICROS},
        policy::{self, Switch},
    };

    use super::*;
    use crate::{
        mcp_oauth::{
            AppReason,
            consent::{Allowed, GrantSeen, Mode, RequestClaims, allow},
            test_support::{ISSUER, claims, ctx, keys, member, token, user},
        },
        sign_in_methods::{
            Context, RetireRequest, RetireTarget, Scope, allow_again, plan_retire, retire,
        },
    };

    const ORG: &str = "mcp_check";
    const DOMAIN: &str = "mcp-check.example";
    const HOUR: i64 = 3_600_000_000;

    /// A member consented through `allow`, with the token claims `/oauth/token` would sign.
    async fn consented() -> (McpClaims, String) {
        let (user_id, email) = member(ORG, UserRole::Editor).await;
        let request = RequestClaims {
            client_domain: DOMAIN.to_string(),
            ..claims(ORG, &user_id, Mode::Full)
        };
        let keys = keys();
        let allowed = allow(ctx(&keys), &request, ACCESS_ROLE, false, None).await;
        let Allowed::Redirect { .. } = allowed.unwrap() else {
            panic!("consent refused");
        };
        let grant_id = grant::grant_id(&request.client_id);
        let grant = stored(ORG, &user_id, &grant_id).await.0;
        let token = token(ORG, &user_id, &grant_id, &grant);
        (token, email)
    }

    /// A later consent for the same app, approved by a session that signed in at `signed_in_at`.
    async fn consent_again(old: &McpClaims, signed_in_at: i64) -> Allowed {
        let (dead, _) = stored(ORG, &old.sub, &old.grant).await;
        let request = RequestClaims {
            client_domain: DOMAIN.to_string(),
            grant_seen: Some(GrantSeen::of(&dead)),
            signed_in_at,
            ..claims(ORG, &old.sub, Mode::Full)
        };
        allow(ctx(&keys()), &request, ACCESS_ROLE, false, None)
            .await
            .unwrap()
    }

    async fn stored(org: &str, user_id: &str, grant_id: &str) -> (Grant, u64) {
        let key = grant::grant_key(org, user_id, grant_id).unwrap();
        grant::get(&key).await.unwrap().unwrap()
    }

    /// The claims moved onto a copy of their grant under `org` and `user_id`.
    async fn copied(claims: &McpClaims, org: &str, user_id: &str) -> McpClaims {
        let (grant, _) = stored(ORG, &claims.sub, &claims.grant).await;
        let key = grant::grant_key(org, user_id, &claims.grant).unwrap();
        grant::create(&key, &grant).await.unwrap();
        McpClaims {
            org: org.to_string(),
            sub: user_id.to_string(),
            aud: resource(ISSUER, org),
            ..claims.clone()
        }
    }

    async fn rewrite(claims: &McpClaims, change: impl Fn(&mut Grant)) {
        let (mut grant, revision) = stored(ORG, &claims.sub, &claims.grant).await;
        change(&mut grant);
        let key = grant::grant_key(ORG, &claims.sub, &claims.grant).unwrap();
        assert!(grant::update(&key, &grant, revision).await.unwrap());
    }

    async fn outcome(claims: &McpClaims, now: i64) -> Result<(), Refusal> {
        let routed = claims.org.clone();
        check_in("r1", ISSUER, claims, &routed, now)
            .await
            .unwrap()
            .map(|_| ())
    }

    #[tokio::test]
    async fn grant_check_outcomes() {
        let gone = Err(Refusal::GrantGone);
        let (live, email) = consented().await;
        let now = now_micros();
        let caller = check_in("r1", ISSUER, &live, ORG, now)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (caller.email.as_str(), caller.role),
            (email.as_str(), UserRole::Editor)
        );
        // The cached role stands while the primary confirmed it under 60 s ago, so a role change
        // whose event never arrived is read by the first call after that.
        let (users, org_users) = (&common::infra::config::USERS, &ORG_USERS);
        let cached = infra::table::org_users::get_optional_primary(ORG, &email)
            .await
            .unwrap()
            .unwrap();
        let record = infra::table::users::get(&email).await.unwrap();
        users.insert(email.to_lowercase(), record);
        org_users.insert(format!("{ORG}/{}", email.to_lowercase()), cached);
        let role_at = |at: i64| {
            let live = live.clone();
            async move {
                let caller = check_in("r1", ISSUER, &live, ORG, at).await.unwrap();
                caller.unwrap().role
            }
        };
        assert_eq!(role_at(now).await, UserRole::Editor);
        infra::table::org_users::update(ORG, &email, UserRole::Admin, "", None)
            .await
            .unwrap();
        let second = 1_000_000;
        assert_eq!(role_at(now + 30 * second).await, UserRole::Editor, "fresh");
        assert_eq!(role_at(now + 61 * second).await, UserRole::Admin, "re-read");
        users.remove(&email.to_lowercase());
        org_users.remove(&format!("{ORG}/{}", email.to_lowercase()));
        let other = |change: fn(&mut McpClaims)| {
            let mut claims = live.clone();
            change(&mut claims);
            claims
        };
        for (case, claims) in [
            ("re-consented", other(|c| c.grant_at += 1)),
            (
                "other client",
                other(|c| c.client = "https://evil.example/c.json".to_string()),
            ),
            ("other region", other(|c| c.region = "r2".to_string())),
            (
                "other aud",
                other(|c| c.aud = resource(ISSUER, "elsewhere")),
            ),
            ("other scope", other(|c| c.scope = "mcp_write".to_string())),
            ("_all as user", other(|c| c.sub = ALL_USERS.to_string())),
        ] {
            assert_eq!(outcome(&claims, now).await, gone, "{case}");
        }
        let access = |claims: McpClaims| async move {
            let caller = check_in("r1", ISSUER, &claims, ORG, now).await.unwrap();
            caller.map(|caller| caller.access)
        };
        let read_scope = other(|c| c.scope = SCOPE_MCP_READ.to_string());
        assert_eq!(access(read_scope).await, Ok(ACCESS_READ), "read-only token");
        let (read_grant, _) = consented().await;
        rewrite(&read_grant, |g| g.access = ACCESS_READ).await;
        assert_eq!(access(read_grant).await, Ok(ACCESS_READ), "read-only grant");
        let routed_elsewhere = check_in("r1", ISSUER, &live, "elsewhere", now)
            .await
            .unwrap();
        assert_eq!(routed_elsewhere.map(|_| ()), gone, "other routed org");
        assert_eq!(
            outcome(&live, now + IDLE_CAP_MICROS + HOUR).await,
            gone,
            "idle cap"
        );
        let (capped, _) = consented().await;
        rewrite(&capped, |g| g.last_used_at = now + ABSOLUTE_CAP_MICROS).await;
        assert_eq!(
            outcome(&capped, now + ABSOLUTE_CAP_MICROS - HOUR).await,
            Ok(())
        );
        assert_eq!(
            outcome(&capped, now + ABSOLUTE_CAP_MICROS + HOUR).await,
            gone,
            "absolute cap"
        );

        // Switches keep grants, so turning one back on restores them.
        for (switch, refusal) in [
            (Switch::Mcp, Refusal::McpDisabled),
            (Switch::LocalApps, Refusal::AppNotAllowed(AppReason::Local)),
        ] {
            policy::put_switch(ORG, switch, false, now_micros())
                .await
                .unwrap();
            assert_eq!(
                outcome(&live, now_micros()).await,
                Err(refusal),
                "{switch:?} off"
            );
            policy::put_switch(ORG, switch, true, now_micros())
                .await
                .unwrap();
            assert_eq!(
                outcome(&live, now_micros()).await,
                Ok(()),
                "{switch:?} on again"
            );
        }
        policy::put_blocked_domains(&[DOMAIN.to_string()], now_micros())
            .await
            .unwrap();
        let blocked = outcome(&live, now_micros()).await;
        policy::put_blocked_domains(&[], now_micros())
            .await
            .unwrap();
        assert_eq!(blocked, Err(Refusal::AppNotAllowed(AppReason::Blocked)));

        // A revoke or a cut-off for this email takes effect on the very next call.
        let (revoked, _) = consented().await;
        rewrite(&revoked, |g| g.revoked_at = now_micros()).await;
        assert_eq!(outcome(&revoked, now_micros()).await, gone, "revoked");
        let (cut, cut_email) = consented().await;
        policy::bump_not_before(ORG, &cut_email, now_micros())
            .await
            .unwrap();
        assert_eq!(outcome(&cut, now_micros()).await, gone, "user cut-off");
        let (wide, wide_email) = consented().await;
        policy::bump_user_cut_off(&wide_email, now_micros())
            .await
            .unwrap();
        assert_eq!(
            outcome(&wide, now_micros()).await,
            gone,
            "user-wide cut-off"
        );

        let (revoked, revoked_email) = consented().await;
        let signed_in = now_micros();
        let admin = Context::load(ORG, "admin@example.com", Scope::All, Vec::new())
            .await
            .unwrap();
        let target = RetireTarget {
            email: revoked_email.clone(),
            method: None,
            account_id: None,
            identities: Vec::new(),
            lock: true,
            keeps_active: false,
        };
        retire(&admin, vec![target], Default::default())
            .await
            .unwrap();
        assert_eq!(outcome(&revoked, now_micros()).await, gone, "SSO revoked");
        allow_again(&admin, &revoked_email).await.unwrap();
        assert_eq!(outcome(&revoked, now_micros()).await, gone, "SSO restored");
        let held = sso_binding::load(&revoked_email).await.unwrap();
        for (case, signed_in) in [
            // Its handler read the session just before the revoke and takes its own time after it.
            ("a consent the revoke overtook", signed_in),
            (
                "a sign-in up to the retirement",
                held.retired_all_micros.unwrap(),
            ),
        ] {
            let consent = consent_again(&revoked, signed_in).await;
            assert_eq!(consent, Allowed::Expired, "{case}");
        }
        rewrite(&revoked, |g| g.consented_at = now_micros()).await;
        assert_eq!(
            outcome(&revoked, now_micros()).await,
            gone,
            "its grant, stored anyway"
        );
        let back = consent_again(&revoked, now_micros()).await;
        assert!(matches!(back, Allowed::Redirect { .. }), "signed in again");

        let (changed, changed_email) = consented().await;
        infra::table::users::update(&changed_email, "Ada", "L", "new", None, true)
            .await
            .unwrap();
        assert_eq!(
            outcome(&changed, now_micros()).await,
            gone,
            "signed in before the password change"
        );
        let back = consent_again(&changed, now_micros()).await;
        assert!(matches!(back, Allowed::Redirect { .. }));
        let (grant, _) = stored(ORG, &changed.sub, &changed.grant).await;
        let back = token(ORG, &changed.sub, &changed.grant, &grant);
        assert_eq!(outcome(&back, now_micros()).await, Ok(()), "reconnected");
        assert_eq!(outcome(&changed, now_micros()).await, gone, "still ended");

        // Removed, then re-added under the same email: the cut-off teardown wrote still holds.
        let (moved, moved_email) = consented().await;
        infra::table::org_users::remove(ORG, &moved_email)
            .await
            .unwrap();
        assert_eq!(outcome(&moved, now_micros()).await, Err(Refusal::NotMember));
        policy::bump_not_before(ORG, &moved_email, now_micros())
            .await
            .unwrap();
        infra::table::org_users::add(ORG, &moved_email, UserRole::Editor, "", None)
            .await
            .unwrap();
        assert_eq!(outcome(&moved, now_micros()).await, gone, "re-added member");

        let (root_id, _) = user(true).await;
        let root = copied(&live, ORG, &root_id).await;
        assert_eq!(
            outcome(&root, now_micros()).await,
            Err(Refusal::AccountNotAllowed)
        );
        let meta = copied(&live, META_ORG_ID, &live.sub).await;
        assert_eq!(
            outcome(&meta, now_micros()).await,
            Err(Refusal::AccountNotAllowed)
        );

        let (unreadable, _) = consented().await;
        let key = grant::grant_key(ORG, &unreadable.sub, &unreadable.grant).unwrap();
        let db = infra::db::get_db().await;
        db.put(&key, "{".into(), false, None).await.unwrap();
        assert!(
            check_in("r1", ISSUER, &unreadable, ORG, now_micros())
                .await
                .is_err()
        );
        db.delete_if_exists(&key, false, false).await.unwrap();

        let (all, _) = consented().await;
        policy::bump_not_before(ORG, ALL_USERS, now_micros())
            .await
            .unwrap();
        assert_eq!(outcome(&all, now_micros()).await, gone, "_all cut-off");
    }

    #[tokio::test]
    async fn a_retried_sso_revoke_ends_sign_ins_up_to_the_retirement() {
        let (late, email) = consented().await;
        let bound: Binding = config::utils::json::from_value(config::utils::json::json!({
            "issuer": "dex:x#google",
            "connector_id": "google",
            "subject": email,
            "email": email,
            "state": "bound",
            "subject_kind": "upstream",
            "bind_method": "sighting",
            "account_id": late.sub,
            "created_at": 1,
            "updated_at": 1,
        }))
        .unwrap();
        sso_binding::commit(&bound, None, EmailGuard::Latest)
            .await
            .unwrap();
        // The revoke failed after the method was retired, before its last cut-off.
        ::db::mcp_policy::revoke_sign_ins(&email, now_micros())
            .await
            .unwrap();
        let retirement = Retirement {
            identities: std::slice::from_ref(&bound.identity),
            ..Default::default()
        };
        sso_binding::retire(&email, retirement).await.unwrap();
        let held = sso_binding::load(&email).await.unwrap();
        let signed_in = held.find(&bound.identity).unwrap().retired_at.unwrap();

        let admin = Context::load(ORG, "admin@example.com", Scope::All, Vec::new())
            .await
            .unwrap();
        let again = RetireRequest {
            domain: "example.com".to_string(),
            method: Some("google".to_string()),
            emails: vec![email.clone()],
            all: false,
        };
        let planned = plan_retire(&again, &admin.scope, &admin.caller, &admin.directory());
        let (targets, outcome) = planned.unwrap();
        let revoked = retire(&admin, targets.clone(), outcome.clone()).await;
        assert_eq!(consent_again(&late, signed_in).await, Allowed::Expired);
        assert_eq!(revoked.unwrap().people, 0, "an earlier call retired it");

        // As on a node the last cut-off's eviction never reached.
        let cut_off = policy::user_cut_off_key(&email).unwrap();
        cache::fill(&cut_off, None, cache::ReadStart::now());
        let again = retire(&admin, targets, outcome).await.unwrap();
        assert_eq!(again.people, 0, "a second run retires no one");
        let cached = cache::read(&cut_off).await.unwrap();
        assert!(cached.is_some(), "a retry evicts the cut-off again");
    }

    #[tokio::test]
    async fn grant_check_reads_the_caches() {
        let (live, _) = consented().await;
        let now = now_micros();
        let key = grant::grant_key(ORG, &live.sub, &live.grant).unwrap();
        let switch = policy::switch_key(ORG, Switch::Mcp).unwrap();
        assert_eq!(outcome(&live, now).await, Ok(()));
        // Writes no event announced stay unseen, as on a node the event has not reached yet.
        let (mut revoked, _) = stored(ORG, &live.sub, &live.grant).await;
        revoked.revoked_at = now;
        let db = infra::db::get_db().await;
        let revoked = config::utils::json::to_vec(&revoked).unwrap();
        db.put(&key, revoked.into(), false, None).await.unwrap();
        let off = r#"{"on":false,"at":1}"#;
        db.put(&switch, off.into(), false, None).await.unwrap();
        assert_eq!(outcome(&live, now).await, Ok(()), "served from the caches");
        cache::forget_everywhere(std::slice::from_ref(&switch))
            .await
            .unwrap();
        assert_eq!(outcome(&live, now).await, Err(Refusal::McpDisabled));
        db.delete_if_exists(&switch, false, false).await.unwrap();
        cache::forget_everywhere(std::slice::from_ref(&switch))
            .await
            .unwrap();
        cache::forget_everywhere(std::slice::from_ref(&key))
            .await
            .unwrap();
        assert_eq!(outcome(&live, now).await, Err(Refusal::GrantGone));

        // A cached refusal is read again on the primary, so a stale cache never refuses.
        let (other, _) = consented().await;
        let other_key = grant::grant_key(ORG, &other.sub, &other.grant).unwrap();
        cache::fill(&other_key, None, cache::ReadStart::now());
        assert_eq!(outcome(&other, now_micros()).await, Ok(()));
    }

    #[tokio::test]
    async fn grant_check_records_last_used() {
        let (live, _) = consented().await;
        let now = now_micros();
        let used = |at: i64| {
            let live = live.clone();
            async move {
                assert_eq!(outcome(&live, at).await, Ok(()));
                for _ in 0..500 {
                    let (grant, _) = stored(ORG, &live.sub, &live.grant).await;
                    if grant.last_used_at == at {
                        return grant.seq;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                panic!("last_used_at never reached {at}");
            }
        };
        let first = used(now).await;
        assert_eq!(
            outcome(&live, now + grant::TOUCH_AFTER_MICROS).await,
            Ok(())
        );
        let again = used(now + grant::TOUCH_AFTER_MICROS + 1).await;
        assert_eq!(
            again,
            first + 1,
            "the call inside the interval wrote nothing"
        );

        let busy = TOUCHES.acquire_many(TOUCH_SLOTS as u32).await.unwrap();
        let due = now + 2 * grant::TOUCH_AFTER_MICROS + 2;
        for at in due..due + 3 {
            assert_eq!(outcome(&live, at).await, Ok(()));
        }
        drop(busy);
        assert_eq!(
            used(due + 3).await,
            again + 1,
            "a bump ran with no free slot"
        );

        rewrite(&live, |g| g.created_at += 1).await;
        let (replaced, _) = stored(ORG, &live.sub, &live.grant).await;
        let key = grant::grant_key(ORG, &live.sub, &live.grant).unwrap();
        let late = due + 3 + 2 * grant::TOUCH_AFTER_MICROS;
        grant::touch(&key, live.grant_at, late).await.unwrap();
        let (after, _) = stored(ORG, &live.sub, &live.grant).await;
        assert_eq!(after, replaced, "the old generation's bump wrote");
    }
}
