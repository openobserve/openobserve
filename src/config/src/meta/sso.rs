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

use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};

use serde::{Deserialize, Serialize};

use crate::{
    META_ORG_ID,
    meta::user::{UserOrg, UserRole},
};

const EMAIL_RETRY_FIRST_MICROS: i64 = 5 * 60 * 1_000_000;
const EMAIL_RETRY_MAX_MICROS: i64 = 60 * 60 * 1_000_000;

// Link emails or SMTP probes failed in a row on this node, 0 once one succeeds; a node-local
// hint for offering links, never an authorization input.
static EMAIL_LINKS_FAILURES: AtomicU32 = AtomicU32::new(0);
// When a link email or the SMTP probe last failed on this node, in microseconds; 0 for never.
static EMAIL_LINKS_FAILED_AT: AtomicI64 = AtomicI64::new(0);
// While failing, when one link attempt may try SMTP again; claiming it moves it on.
static EMAIL_LINKS_RETRY_AT: AtomicI64 = AtomicI64::new(0);

/// Why SSO email links cannot go out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmailLinkBlocker {
    Off,
    ClientNotBuilt,
    NoFromAddress,
    /// The last code email or SMTP probe failed; a code attempt retries after a backoff.
    Failing,
}

impl EmailLinkBlocker {
    /// The reason by setting name only, for logs.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Off => "ZO_SMTP_ENABLED is off",
            Self::ClientNotBuilt => "the SMTP client was not built",
            Self::NoFromAddress => "ZO_SMTP_FROM_EMAIL is empty or not an address",
            Self::Failing => "the last code email or SMTP probe failed",
        }
    }
}

/// How a connector may link an account that already exists under another identity.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkMode {
    #[default]
    Never,
    EmailProof,
    DomainProof,
}

/// One Dex connector's rights, from `O2_DEX_CONNECTOR_POLICY`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectorPolicy {
    pub id: String,
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub domains: Vec<String>,
    #[serde(default = "default_true")]
    pub create_users: bool,
    /// `None` takes the default from [`effective_link`].
    #[serde(default)]
    pub link: Option<LinkMode>,
    #[serde(default)]
    pub immutable_subject: bool,
    /// `None` places users in any existing org; the default org is always allowed.
    #[serde(default)]
    pub orgs: Option<Vec<String>>,
    #[serde(default)]
    pub max_role: Option<UserRole>,
    #[serde(default)]
    pub may_grant_meta: bool,
    #[serde(default = "default_true")]
    pub auto_join: bool,
}

impl ConnectorPolicy {
    pub fn speaks_for(&self, domain: &str) -> bool {
        self.domains.iter().any(|d| d.eq_ignore_ascii_case(domain))
    }

    pub fn allows_org(&self, org: &str, default_org: &str) -> bool {
        if org == META_ORG_ID {
            return self.may_grant_meta;
        }
        org == default_org
            || self
                .orgs
                .as_ref()
                .is_none_or(|orgs| orgs.iter().any(|o| o == org))
    }

    /// Lowers a claimed role to `max_role`; a role SSO never hands out becomes the cap.
    pub fn capped_role(&self, role: UserRole) -> UserRole {
        match &self.max_role {
            Some(max) => cap_role(role, max),
            None => role,
        }
    }
}

/// Every connector policy entry; empty when `O2_DEX_CONNECTOR_POLICY` is unset.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConnectorPolicies {
    entries: Vec<ConnectorPolicy>,
}

impl ConnectorPolicies {
    /// Parses and checks the policy; the error names the bad entry and refuses startup.
    pub fn parse(raw: &str, dex_url: &str, exchange_connector: &str) -> anyhow::Result<Self> {
        if raw.trim().is_empty() {
            return Ok(Self::default());
        }
        let mut entries: Vec<ConnectorPolicy> = serde_json::from_str(raw)
            .map_err(|e| anyhow::anyhow!("O2_DEX_CONNECTOR_POLICY is not valid JSON: {e}"))?;
        let mut seen = std::collections::HashSet::new();
        for entry in &mut entries {
            if entry.id.is_empty() {
                anyhow::bail!("O2_DEX_CONNECTOR_POLICY has an entry with no id");
            }
            if !seen.insert(entry.id.clone()) {
                anyhow::bail!("O2_DEX_CONNECTOR_POLICY lists connector {} twice", entry.id);
            }
            if !exchange_connector.is_empty() && entry.id == exchange_connector {
                anyhow::bail!(
                    "O2_DEX_CONNECTOR_POLICY lists the token exchange connector {} as a login connector",
                    entry.id
                );
            }
            if !entry.immutable_subject && entry.link.is_some_and(|link| link != LinkMode::Never) {
                anyhow::bail!(
                    "connector {} has a mutable subject, so its link mode must be never",
                    entry.id
                );
            }
            if entry.max_role.as_ref().is_some_and(|r| !r.is_member_role()) {
                anyhow::bail!("connector {} has a max_role SSO cannot grant", entry.id);
            }
            if entry.issuer.is_empty() {
                entry.issuer = default_issuer(dex_url, &entry.id);
            }
            for domain in &mut entry.domains {
                *domain = domain.trim().trim_end_matches('.').to_ascii_lowercase();
            }
        }
        Ok(Self { entries })
    }

    pub fn from_entries(entries: Vec<ConnectorPolicy>) -> Self {
        Self { entries }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&ConnectorPolicy> {
        self.entries.iter().find(|entry| entry.id == id)
    }

    pub fn iter(&self) -> impl Iterator<Item = &ConnectorPolicy> {
        self.entries.iter()
    }

    /// The issuer a binding through `connector` records, with or without a policy.
    pub fn issuer_for(&self, connector: &str, dex_url: &str) -> String {
        self.get(connector).map_or_else(
            || default_issuer(dex_url, connector),
            |entry| entry.issuer.clone(),
        )
    }
}

/// A connector's link mode: its entry's own, else the emailed link while SMTP can send it; a
/// mutable subject never links.
pub fn effective_link(entry: Option<&ConnectorPolicy>, smtp_enabled: bool) -> LinkMode {
    match entry {
        Some(ConnectorPolicy {
            link: Some(link), ..
        }) => *link,
        Some(entry) if !entry.immutable_subject => LinkMode::Never,
        _ if smtp_enabled => LinkMode::EmailProof,
        _ => LinkMode::Never,
    }
}

/// A claimed role as a sign-in grants it: capped by the entry's `max_role`; with no entry, as
/// claimed.
pub fn claim_role(entry: Option<&ConnectorPolicy>, role: UserRole) -> UserRole {
    match entry {
        Some(entry) => entry.capped_role(role),
        None => role,
    }
}

/// The role a sign-in leaves in an org it already holds as `stored`: an entry's claims raise it
/// at most to the cap; with no entry, the claim replaces it.
pub fn settled_role(
    entry: Option<&ConnectorPolicy>,
    stored: Option<&UserRole>,
    claimed: UserRole,
) -> UserRole {
    let capped = claim_role(entry, claimed.clone());
    let Some(stored) = stored.filter(|role| role.is_member_role() && entry.is_some()) else {
        return capped;
    };
    if member_rank(&claimed) > member_rank(stored) {
        return higher(stored, capped);
    }
    if claimed.is_member_role() {
        claimed
    } else {
        capped
    }
}

/// Whether claims through `entry` move custom roles both ways: a connector capped below admin
/// neither adds nor removes them, since their permissions cannot be ranked.
pub fn claims_sync_custom_roles(entry: Option<&ConnectorPolicy>) -> bool {
    entry.is_none_or(|entry| {
        entry
            .max_role
            .as_ref()
            .is_none_or(|max| *max == UserRole::Admin)
    })
}

/// Why SSO email links cannot go out, or `None` when they can.
pub fn email_links_blocker(
    smtp_enabled: bool,
    client_built: bool,
    from_email: &str,
    delivering: bool,
) -> Option<EmailLinkBlocker> {
    if !smtp_enabled {
        Some(EmailLinkBlocker::Off)
    } else if !client_built {
        Some(EmailLinkBlocker::ClientNotBuilt)
    } else if from_email.parse::<lettre::message::Mailbox>().is_err() {
        Some(EmailLinkBlocker::NoFromAddress)
    } else if !delivering {
        Some(EmailLinkBlocker::Failing)
    } else {
        None
    }
}

/// Why this node cannot email links, `Failing` until a send succeeds again; for admins and logs.
pub fn email_links_unavailable() -> Option<EmailLinkBlocker> {
    let cfg = crate::get_config();
    email_links_blocker(
        cfg.smtp.smtp_enabled,
        mail_ready(
            cfg.smtp.smtp_enabled,
            crate::SMTP_CLIENT.is_some(),
            crate::MAIL_READY.load(Ordering::Relaxed),
        ),
        &cfg.smtp.smtp_from_email,
        EMAIL_LINKS_FAILURES.load(Ordering::SeqCst) == 0,
    )
}

/// Why a sign-in may not try the emailed link now: as [`email_links_unavailable`], except that a
/// failure whose backoff ran out lets the next attempt try SMTP again.
pub fn email_links_blocked() -> Option<EmailLinkBlocker> {
    email_links_unavailable()
        .filter(|b| *b != EmailLinkBlocker::Failing || !retry_due(crate::utils::time::now_micros()))
}

/// Whether SSO sign-ins may take the emailed link path on this node.
pub fn email_links_available() -> bool {
    email_links_blocked().is_none()
}

/// Takes the right to send one link email: always while delivering, and after a failure only
/// for the one attempt that claims the ended backoff, so an outage is not hammered.
pub fn claim_email_link_send() -> bool {
    claim_send_at(crate::utils::time::now_micros())
}

/// When a link email or the SMTP probe last failed on this node, in microseconds.
pub fn email_links_failed_at() -> Option<i64> {
    Some(EMAIL_LINKS_FAILED_AT.load(Ordering::SeqCst)).filter(|at| *at > 0)
}

/// Notes how the last code email or SMTP probe went: a failure holds codes off for a backoff
/// that doubles up to an hour, a success offers them again.
pub fn note_email_link_delivery(delivered: bool) {
    note_delivery_at(delivered, crate::utils::time::now_micros());
}

/// Probes SMTP once at startup and logs whether SSO email codes are available, and why not.
pub async fn probe_email_links() {
    if let Some(blocker) = email_links_unavailable() {
        log::warn!("[SSO] email codes are not available: {}", blocker.reason());
        return;
    }
    let Some(client) = crate::SMTP_CLIENT.as_ref() else {
        log::info!(
            "[SSO] email codes are available; the SMTP password secret is read at the first send"
        );
        return;
    };
    note_email_link_delivery(client.test_connection().await.unwrap_or(false));
    match email_links_unavailable() {
        None => log::info!("[SSO] email codes are available"),
        Some(blocker) => log::warn!("[SSO] email codes are not available: {}", blocker.reason()),
    }
}

/// How long links stay off after `failures` failed sends in a row: 5 minutes, doubling to 1 hour.
fn retry_backoff(failures: u32) -> i64 {
    let doublings = failures.saturating_sub(1).min(10);
    (EMAIL_RETRY_FIRST_MICROS << doublings).min(EMAIL_RETRY_MAX_MICROS)
}

/// A literal password builds the env client; a secret-ref one is ready once `core::mail` says so,
/// which may be after the startup probe runs.
fn mail_ready(smtp_enabled: bool, env_client: bool, mail_ready_flag: bool) -> bool {
    smtp_enabled && (env_client || mail_ready_flag)
}

fn retry_due(now: i64) -> bool {
    EMAIL_LINKS_RETRY_AT.load(Ordering::SeqCst) <= now
}

fn claim_send_at(now: i64) -> bool {
    let failures = EMAIL_LINKS_FAILURES.load(Ordering::SeqCst);
    if failures == 0 {
        return true;
    }
    let due = EMAIL_LINKS_RETRY_AT.load(Ordering::SeqCst);
    due <= now
        && EMAIL_LINKS_RETRY_AT
            .compare_exchange(
                due,
                now.saturating_add(retry_backoff(failures)),
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
}

fn note_delivery_at(delivered: bool, now: i64) {
    if delivered {
        if EMAIL_LINKS_FAILURES.swap(0, Ordering::SeqCst) > 0 {
            log::info!("[SSO] SMTP delivers again: SSO sign-ins get the emailed link");
        }
        EMAIL_LINKS_RETRY_AT.store(0, Ordering::SeqCst);
        return;
    }
    let failures = EMAIL_LINKS_FAILURES
        .fetch_add(1, Ordering::SeqCst)
        .saturating_add(1);
    let backoff = retry_backoff(failures);
    EMAIL_LINKS_FAILED_AT.store(now, Ordering::SeqCst);
    EMAIL_LINKS_RETRY_AT.store(now.saturating_add(backoff), Ordering::SeqCst);
    log::warn!(
        "[SSO] SMTP failed ({failures} in a row): SSO sign-ins get no emailed link for {} minutes, \
         then the next one tries again",
        backoff / 60_000_000
    );
}

/// How long an emailed SSO link works: `ZO_SSO_LINK_LIFETIME_MINUTES`, at least one minute.
pub fn link_lifetime_minutes(configured: u32) -> u32 {
    configured.max(1)
}

pub fn default_issuer(dex_url: &str, connector: &str) -> String {
    format!("dex:{}#{connector}", dex_url.trim_end_matches('/'))
}

fn default_true() -> bool {
    true
}

/// A role SSO never hands out becomes the cap.
fn cap_role(role: UserRole, max: &UserRole) -> UserRole {
    if !role.is_member_role() || member_rank(&role) > member_rank(max) {
        max.clone()
    } else {
        role
    }
}

fn higher(a: &UserRole, b: UserRole) -> UserRole {
    if member_rank(a) > member_rank(&b) {
        a.clone()
    } else {
        b
    }
}

/// One entry per claimed org, at the position it was first claimed. Claim order is arbitrary, so
/// the role must not depend on it: a member role beats a non-member one, then the higher rank wins.
pub fn dedupe_claimed_orgs(orgs: Vec<UserOrg>) -> Vec<UserOrg> {
    // The last field only orders the two non-member roles a claim can name.
    let strength = |role: &UserRole| {
        (
            role.is_member_role(),
            member_rank(role),
            *role == UserRole::ServiceAccount,
        )
    };
    let mut deduped: Vec<UserOrg> = Vec::with_capacity(orgs.len());
    for org in orgs {
        match deduped.iter_mut().find(|kept| kept.name == org.name) {
            Some(kept) if strength(&org.role) > strength(&kept.role) => *kept = org,
            Some(_) => {}
            None => deduped.push(org),
        }
    }
    deduped
}

fn member_rank(role: &UserRole) -> u8 {
    match role {
        UserRole::Admin => 4,
        UserRole::Editor => 3,
        UserRole::Viewer => 2,
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_ref_password_counts_as_built_once_mail_is_ready() {
        assert!(mail_ready(true, false, true));
        assert!(mail_ready(true, true, false));
        assert!(!mail_ready(true, false, false));
        assert!(!mail_ready(false, true, true));
    }

    #[test]
    fn connector_policy_parse_refuses_unsafe_config() {
        const DEX: &str = "https://dex.x.io/dex/";
        for (name, raw, want) in [
            ("unset", "", Ok(0)),
            ("bad json", "{", Err("not valid JSON")),
            (
                "duplicate ids",
                r#"[{"id":"ldap"},{"id":"ldap"}]"#,
                Err("twice"),
            ),
            (
                "exchange collision",
                r#"[{"id":"o2-exchange"}]"#,
                Err("token exchange"),
            ),
            (
                "mutable entry with linking",
                r#"[{"id":"github","link":"email_proof"}]"#,
                Err("mutable subject"),
            ),
            (
                "max role sso never grants",
                r#"[{"id":"ldap","max_role":"root"}]"#,
                Err("max_role"),
            ),
            (
                "unknown field",
                r#"[{"id":"ldap","domain":["x.io"]}]"#,
                Err("not valid JSON"),
            ),
            (
                "ok",
                r#"[{"id":"ldap","domains":["X.io."],"immutable_subject":true,"link":"domain_proof"}]"#,
                Ok(1),
            ),
        ] {
            let got = ConnectorPolicies::parse(raw, DEX, "o2-exchange");
            match (got, want) {
                (Ok(policies), Ok(n)) => assert_eq!(policies.iter().count(), n, "{name}"),
                (Err(e), Err(part)) => assert!(e.to_string().contains(part), "{name}: {e}"),
                (got, want) => panic!("{name}: got {got:?}, want {want:?}"),
            }
        }
        let policies = ConnectorPolicies::parse(
            r#"[{"id":"ldap","domains":["X.io."]},{"id":"okta","issuer":"https://okta.x.io"}]"#,
            DEX,
            "",
        )
        .unwrap();
        let ldap = policies.get("ldap").unwrap();
        assert_eq!(
            ldap.issuer, "dex:https://dex.x.io/dex#ldap",
            "default issuer"
        );
        assert_eq!(ldap.domains, ["x.io"], "domains are normalised");
        assert_eq!(policies.issuer_for("okta", DEX), "https://okta.x.io");
        assert_eq!(
            policies.issuer_for("gone", DEX),
            "dex:https://dex.x.io/dex#gone"
        );
        assert!(!ldap.may_grant_meta && ldap.create_users && ldap.auto_join);
    }

    #[test]
    fn email_links_need_a_working_smtp_setup() {
        const MIN: i64 = 60 * 1_000_000;

        const FROM: &str = "o2@x.io";
        for (name, flag, built, from, delivering, want) in [
            (
                "flag off: unchanged",
                false,
                false,
                FROM,
                true,
                Some("ZO_SMTP_ENABLED is off"),
            ),
            (
                "flag on, client failed to build",
                true,
                false,
                FROM,
                true,
                Some("the SMTP client was not built"),
            ),
            (
                "empty from-address",
                true,
                true,
                "",
                true,
                Some("ZO_SMTP_FROM_EMAIL is empty or not an address"),
            ),
            (
                "a send or probe failed",
                true,
                true,
                FROM,
                false,
                Some("the last code email or SMTP probe failed"),
            ),
            ("working", true, true, FROM, true, None),
        ] {
            assert_eq!(
                email_links_blocker(flag, built, from, delivering).map(EmailLinkBlocker::reason),
                want,
                "{name}"
            );
        }
        let backoffs: Vec<i64> = [1, 2, 3, 4, 5, 6, 40].map(retry_backoff).into();
        assert_eq!(backoffs, [5, 10, 20, 40, 60, 60, 60].map(|m| m * MIN));
        let t0 = 1_000 * MIN;
        note_delivery_at(false, t0);
        assert_eq!(EMAIL_LINKS_FAILURES.load(Ordering::SeqCst), 1, "failing");
        assert_eq!(email_links_failed_at(), Some(t0), "a failed send is dated");
        let t1 = t0 + 5 * MIN;
        for (name, at, want) in [
            (
                "a failure inside the backoff does not try to send",
                t0 + 4 * MIN,
                false,
            ),
            ("the first attempt after the backoff sends", t1, true),
            ("only that one", t1 + 1, false),
        ] {
            assert_eq!(retry_due(at), want, "{name}: offered");
            assert_eq!(claim_send_at(at), want, "{name}");
        }
        note_delivery_at(false, t1);
        assert!(
            !claim_send_at(t1 + 9 * MIN),
            "a second failure doubles the backoff"
        );
        assert!(claim_send_at(t1 + 10 * MIN));
        note_delivery_at(true, t1 + 10 * MIN);
        assert_eq!(
            EMAIL_LINKS_FAILURES.load(Ordering::SeqCst),
            0,
            "a success restores links"
        );
        assert!(claim_send_at(t1 + 10 * MIN) && claim_send_at(t1 + 10 * MIN));
    }

    #[test]
    fn claims_settle_roles_as_on_main_unless_an_entry_caps_them() {
        use UserRole::{Admin, Editor, Root, User, Viewer};
        let policies = ConnectorPolicies::parse(
            r#"[{"id":"capped","max_role":"editor"},{"id":"synced"},{"id":"admins","max_role":"admin"}]"#,
            "https://dex.x.io/dex",
            "",
        )
        .unwrap();
        let (capped, synced) = (policies.get("capped"), policies.get("synced"));
        #[rustfmt::skip]
        let cases = [
            ("no policy, a lower claim lowers a stored admin", None, Some(Admin), User, User),
            ("no policy, a sign-up's admin claim stays admin", None, None, Admin, Admin),
            ("no policy, claims raise a viewer to admin", None, Some(Viewer), Admin, Admin),
            ("capped entry: claims raise only to max_role", capped, Some(Viewer), Admin, Editor),
            ("capped entry: an admin above the cap stays", capped, Some(Admin), Admin, Admin),
            ("capped entry: claims lower", capped, Some(Admin), Viewer, Viewer),
            ("entry without max_role: main's sync, lowering included", synced, Some(Admin), User, User),
            ("a non-member claim takes the cap", capped, None, Root, Editor),
        ];
        for (name, entry, stored, claimed, want) in cases {
            assert_eq!(
                settled_role(entry, stored.as_ref(), claimed),
                want,
                "{name}"
            );
        }
        for (name, entry, want) in [
            ("no policy syncs them, as on main", None, true),
            ("capped entry keeps custom roles", capped, false),
            ("entry without max_role syncs them", synced, true),
            ("admin entry syncs them", policies.get("admins"), true),
        ] {
            assert_eq!(claims_sync_custom_roles(entry), want, "{name}");
        }
    }

    #[test]
    fn dedupe_claimed_orgs_ignores_claim_order() {
        use UserRole::{Admin, Editor, ServiceAccount, SreAgent, User, Viewer};
        for (a, b, want) in [
            (User, Admin, Admin),
            (Viewer, Editor, Editor),
            (User, Viewer, Viewer),
            (ServiceAccount, User, User),
            (ServiceAccount, Admin, Admin),
            (SreAgent, User, User),
            (SreAgent, ServiceAccount, ServiceAccount),
        ] {
            for claimed in [[a.clone(), b.clone()], [b.clone(), a.clone()]] {
                let orgs = claimed
                    .iter()
                    .map(|r| user_org("prod", r.clone()))
                    .collect();
                let got = dedupe_claimed_orgs(orgs);
                assert_eq!(got.len(), 1, "{claimed:?}");
                assert_eq!(got[0].role, want, "{claimed:?}");
            }
        }
    }

    #[test]
    fn dedupe_claimed_orgs_keeps_first_position() {
        let got = dedupe_claimed_orgs(vec![
            user_org("dev", UserRole::User),
            user_org("prod", UserRole::User),
            user_org("dev", UserRole::Editor),
        ]);
        let got: Vec<_> = got.into_iter().map(|o| (o.name, o.role)).collect();
        assert_eq!(
            got,
            [
                ("dev".to_string(), UserRole::Editor),
                ("prod".to_string(), UserRole::User),
            ]
        );
    }

    fn user_org(name: &str, role: UserRole) -> UserOrg {
        UserOrg {
            name: name.to_string(),
            org_name: name.to_string(),
            token: String::new(),
            rum_token: None,
            role,
        }
    }
}
