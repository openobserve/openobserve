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

//! One "alert evaluation paused" notice per cut: each destination of a skipped scheduled alert
//! once, and one email to the meta org's admins and root. This side's kv row records what was sent.

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::atomic::{AtomicI64, Ordering},
};

use config::{
    META_ORG_ID, SMTP_CLIENT, get_config,
    meta::{
        alerts::notification_kind::{NotificationEvent, NotificationKind},
        destinations::{Email, Template},
        user::UserRole,
    },
    utils::time::now_micros,
};
use infra::table::org_users::OrgUserRecord;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::site_guard::{AlertSites, alerts_on_partial_data, not_reporting};
use crate::alerts::notifications::{
    NotificationContext,
    notify::{self, NotifyError, Resolved},
    org_default::compiled_fallback,
    render::markdown::escape_html,
};

const KEY_PREFIX: &str = "super_cluster/alerts_paused";
/// A write lost this many times drops the notice: a missed notice beats a duplicate.
const CAS_TRIES: usize = 5;
const TITLE: &str = "Alert evaluation paused";

/// When this node's view last turned to every site reporting, in micros; 0 while it does not.
static HEALTHY_SINCE: AtomicI64 = AtomicI64::new(0);
/// A hash of the row version this node last read, and when it first read it.
static FIRST_SEEN: Mutex<Option<(u64, i64)>> = Mutex::new(None);

/// This side's cut as its kv row stores it; `notified` holds `<org>/<destination>` keys.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
struct CutState {
    sites: Vec<String>,
    started_at: i64,
    notified: Vec<String>,
    mailed: bool,
    healed_at: Option<i64>,
}

/// What one skipped run still sends for its cut.
#[derive(Debug, Default, PartialEq, Eq)]
struct Actions {
    destinations: Vec<String>,
    mail: bool,
}

/// Closes this side's open cut once every site reports again, so the next cut is a new one.
/// Each healthy tick reads the row, so any scheduler heals a row whose writer has exited.
pub async fn mark_healed() {
    if alerts_on_partial_data() || observe_health(now_micros()).is_none() {
        return;
    }
    let key = state_key();
    let healed = update(&key, |state| {
        let now = now_micros();
        let seen_at = state
            .as_ref()
            .map_or(now, |state| first_seen(&mut FIRST_SEEN.lock(), state, now));
        // The live view is read last, right before this try's CAS: a silent site aborts the heal.
        let healthy_since = observe_health(now);
        (
            heal(state.as_ref(), healthy_since, seen_at, now, settle_micros()),
            (),
        )
    });
    match healed.await {
        Ok(Some(())) => {}
        Ok(None) => log::warn!("[ALERTS PAUSED] the cut row kept changing; heal retried next tick"),
        Err(e) => log::error!("[ALERTS PAUSED] marking the cut healed: {e}"),
    }
}

/// The quiet banner every org shows while scheduled alerts skip for a silent site.
#[cfg(feature = "enterprise")]
pub fn paused_banner() -> Option<o2_enterprise::enterprise::announcements::meta::Banner> {
    use o2_enterprise::enterprise::announcements::meta::{Banner, BannerVariant};
    let verdict = super::site_guard::AlertSiteCheck::before_run().before_search();
    Some(Banner {
        message: banner_text(&verdict)?,
        id: Some(format!("alerts-paused:{}", verdict.missing().join(","))),
        variant: BannerVariant::Info,
        starts_at: None,
        ends_at: None,
        dismissible: false,
        cta: None,
        ctas: Vec::new(),
        text_size: None,
        colors: None,
        icon: None,
        orgs: None,
        counts: None,
    })
}

/// Sends, off the run, what the cut behind a skipped run has not sent yet; other verdicts send
/// nothing.
pub(crate) fn spawn_paused_notice(org: &str, destinations: Vec<String>, sites: &AlertSites) {
    let AlertSites::Skip(sites) = sites else {
        return;
    };
    let (org, sites) = (org.to_string(), sites.clone());
    tokio::spawn(async move { paused_notice(&org, destinations, &sites).await });
}

async fn paused_notice(org: &str, mut destinations: Vec<String>, sites: &[String]) {
    destinations.sort();
    destinations.dedup();
    let now = now_micros();
    let ctx = notice_context(
        org,
        notice_text(sites, "that send to this destination "),
        now,
    );
    let templates = notice_templates(org);
    let mut targets = Vec::with_capacity(destinations.len());
    for name in &destinations {
        match notify::resolve(org, name, &templates, NotificationKind::Alert).await {
            Ok(resolved) if reaches(&resolved, &ctx) => {
                targets.push((dest_key(org, name), resolved))
            }
            Ok(_) => {}
            Err(e) => log::debug!("[ALERTS PAUSED] no notice to {org}/{name}: {e}"),
        }
    }
    let keys: Vec<String> = targets.iter().map(|(key, _)| key.clone()).collect();
    let key = state_key();
    let decided = update(&key, |state| {
        let now = now_micros();
        let (next, actions) = next_notice(state, sites, &keys, now, 2 * settle_micros());
        (Some(next), actions)
    });
    let actions = match decided.await {
        Ok(Some(actions)) => actions,
        Ok(None) => {
            log::warn!("[ALERTS PAUSED] the cut row kept changing; no notice sent for {org}");
            return;
        }
        Err(e) => {
            log::error!("[ALERTS PAUSED] reading the cut row for {org}: {e}");
            return;
        }
    };
    for (key, resolved) in targets
        .iter()
        .filter(|(key, _)| actions.destinations.contains(key))
    {
        // Recorded as notified before the send: a failed one is not retried.
        if let Err(e) = notify::send(org, resolved, Some(TITLE), &mut ctx.clone()).await {
            log::warn!("[ALERTS PAUSED] notice to {key} failed: {e}");
        }
    }
    if actions.mail {
        mail_admins(&notice_text(sites, "")).await;
    }
}

/// One email to the meta org's admins and root; nothing when SMTP is not set up.
async fn mail_admins(text: &str) {
    if !(get_config().smtp.smtp_enabled && SMTP_CLIENT.is_some()) {
        return;
    }
    let admins = match infra::table::org_users::list_users_by_org(META_ORG_ID).await {
        Ok(admins) => admins,
        Err(e) => {
            log::error!("[ALERTS PAUSED] listing the meta org admins: {e}");
            Vec::new()
        }
    };
    let root = infra::table::users::get_root_user().await.ok();
    let recipients = mail_recipients(root.map(|user| user.email), &admins);
    if recipients.is_empty() {
        return;
    }
    let html = format!("<p>{}</p>", escape_html(text));
    let email = Email { recipients };
    let sent =
        crate::alerts::alert::send_email_notification(TITLE, &email, Some(text.into()), html);
    if let Err(e) = sent.await {
        log::warn!("[ALERTS PAUSED] email failed: {e}");
    }
}

/// Reads this side's row and writes `decide`'s state by compare-and-set when it changed; `None`
/// once the tries run out. Every retry decides again on the row it reads.
async fn update<T>(
    key: &str,
    mut decide: impl FnMut(Option<CutState>) -> (Option<CutState>, T),
) -> anyhow::Result<Option<T>> {
    for _ in 0..CAS_TRIES {
        let stored = stored_row(key).await?;
        let state = stored
            .as_deref()
            .and_then(|raw| serde_json::from_slice(raw).ok());
        let (next, out) = decide(state.clone());
        let Some(next) = next.filter(|next| Some(next) != state.as_ref()) else {
            return Ok(Some(out));
        };
        let value = serde_json::to_vec(&next)?;
        let written =
            crate::kv::compare_and_set(META_ORG_ID, key, stored.as_deref(), value.clone().into());
        match written.await {
            Ok(true) => {}
            Ok(false) => continue,
            // The local row is written before the super cluster announce, which a cut can fail.
            Err(e) if stored_row(key).await?.as_deref() == Some(value.as_slice()) => {
                log::warn!("[ALERTS PAUSED] cut row written here, not announced: {e}");
            }
            Err(e) => return Err(e),
        }
        return Ok(Some(out));
    }
    Ok(None)
}

async fn stored_row(key: &str) -> anyhow::Result<Option<Vec<u8>>> {
    let row = infra::table::kv_store::get_primary(META_ORG_ID, key).await?;
    Ok(row.map(|row| row.value))
}

/// This node's view: since when every site has reported, `None` while one is silent or the view
/// is still starting.
fn observe_health(now: i64) -> Option<i64> {
    match cut_sites() {
        Some(silent) if silent.is_empty() => {
            let since = HEALTHY_SINCE.load(Ordering::Acquire);
            if since > 0 {
                return Some(since);
            }
            HEALTHY_SINCE.store(now, Ordering::Release);
            Some(now)
        }
        _ => {
            HEALTHY_SINCE.store(0, Ordering::Release);
            None
        }
    }
}

/// No row, or one healed longer than `grace` ago, opens a new cut; an open cut sends only to
/// destinations it has not reached; a fresh heal sends nothing, so a lagging view opens no cut.
fn next_notice(
    state: Option<CutState>,
    sites: &[String],
    dest_keys: &[String],
    now: i64,
    grace: i64,
) -> (CutState, Actions) {
    let mut keys = dest_keys.to_vec();
    keys.sort();
    keys.dedup();
    match state {
        Some(state) if state.healed_at.is_some_and(|at| now - at <= grace) => {
            (state, Actions::default())
        }
        Some(mut state) if state.healed_at.is_none() => {
            keys.retain(|key| !state.notified.contains(key));
            let sites = sorted_union(&state.sites, sites);
            if !keys.is_empty() || sites != state.sites {
                state.notified.extend(keys.iter().cloned());
                state.sites = sites;
            }
            let actions = Actions {
                destinations: keys,
                mail: false,
            };
            (state, actions)
        }
        _ => {
            let state = CutState {
                sites: sorted_union(&[], sites),
                started_at: now,
                notified: keys.clone(),
                mailed: true,
                healed_at: None,
            };
            let actions = Actions {
                destinations: keys,
                mail: true,
            };
            (state, actions)
        }
    }
}

/// Heals an open row once this view has reported every site for `settle` since it turned healthy
/// and since it first read this row version, so a view that missed a new cut never closes it.
fn heal(
    state: Option<&CutState>,
    healthy_since: Option<i64>,
    seen_at: i64,
    now: i64,
    settle: i64,
) -> Option<CutState> {
    let state = state.filter(|state| state.healed_at.is_none())?;
    let since = healthy_since?.max(seen_at);
    (now - since >= settle).then(|| CutState {
        healed_at: Some(now),
        ..state.clone()
    })
}

/// When this node first read `state`: the heal clock starts there, whatever time its writer took.
fn first_seen(seen: &mut Option<(u64, i64)>, state: &CutState, now: i64) -> i64 {
    let mut hasher = DefaultHasher::new();
    state.hash(&mut hasher);
    let version = hasher.finish();
    match seen {
        Some((last, at)) if *last == version => *at,
        _ => {
            *seen = Some((version, now));
            now
        }
    }
}

fn sorted_union(a: &[String], b: &[String]) -> Vec<String> {
    let mut sites: Vec<String> = a.iter().chain(b).cloned().collect();
    sites.sort();
    sites.dedup();
    sites
}

fn dest_key(org: &str, destination: &str) -> String {
    format!("{org}/{destination}")
}

fn state_key() -> String {
    format!(
        "{KEY_PREFIX}/{}/{}",
        local_region(),
        config::get_cluster_name()
    )
}

/// The compiled default ahead of the destination's saved template, which may leave out the body.
fn notice_templates(org: &str) -> Vec<Template> {
    vec![compiled_fallback(org)]
}

/// Platforms skip an informational send, so such a destination is never recorded as notified.
fn reaches(resolved: &Resolved, ctx: &NotificationContext) -> bool {
    !matches!(notify::route(resolved, ctx), Err(NotifyError::Skipped(_)))
}

/// `which` narrows the paused alerts, such as to those that send to the destination reading it.
fn notice_text(sites: &[String], which: &str) -> String {
    let silent = not_reporting(sites);
    let mut chars = silent.chars();
    let silent: String = chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default();
    let until = if sites.len() == 1 {
        "it reports"
    } else {
        "they report"
    };
    format!(
        "{silent}. Scheduled alerts {which}are paused until {until} again. Skipped runs are listed in alert history."
    )
}

#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn banner_text(verdict: &AlertSites) -> Option<String> {
    let AlertSites::Skip(sites) = verdict else {
        return None;
    };
    Some(format!(
        "Alert evaluation is paused: {}. Skipped runs are listed in alert history.",
        not_reporting(sites)
    ))
}

fn notice_context(org: &str, text: String, now: i64) -> NotificationContext {
    NotificationContext {
        org_name: org.to_string(),
        // The default title is the name then the status, so together they read as the title once.
        alert_name: "Alert evaluation".to_string(),
        alert_type: "scheduled".to_string(),
        alert_status: "paused".to_string(),
        alert_trigger_time: now,
        alert_trigger_time_str: chrono::DateTime::from_timestamp_micros(now)
            .map(|at| at.format("%Y-%m-%d %H:%M:%S UTC").to_string())
            .unwrap_or_default(),
        alert_description: text,
        kind: NotificationKind::Alert,
        event: NotificationEvent::Informational,
        cluster_name: config::get_cluster_name(),
        ..Default::default()
    }
}

/// The meta org's admins and root, each once.
fn mail_recipients(root: Option<String>, users: &[OrgUserRecord]) -> Vec<String> {
    let mut recipients: Vec<String> = users
        .iter()
        .filter(|user| user.role == UserRole::Admin)
        .map(|user| user.email.clone())
        .chain(root)
        .collect();
    recipients.sort();
    recipients.dedup();
    recipients
}

/// The silent sites, or `None` while this node cannot tell yet; empty when every site reports.
#[cfg(feature = "enterprise")]
fn cut_sites() -> Option<Vec<String>> {
    use o2_enterprise::enterprise::{
        common::config::get_config,
        super_cluster::health::guard::{SiteWait, waiting_for},
    };
    if !get_config().super_cluster.enabled {
        return None;
    }
    match waiting_for(&[], &[]) {
        Some(SiteWait::Starting) => None,
        Some(SiteWait::NotReporting(sites)) => Some(
            sites
                .iter()
                .map(|site| format!("{}/{}", site.region, site.cluster))
                .collect(),
        ),
        _ => Some(Vec::new()),
    }
}

#[cfg(not(feature = "enterprise"))]
fn cut_sites() -> Option<Vec<String>> {
    None
}

/// Every node's view flips within one not-reporting delay of the others.
#[cfg(feature = "enterprise")]
fn settle_micros() -> i64 {
    use o2_enterprise::enterprise::super_cluster::health::state::NOT_REPORTING_AFTER;
    NOT_REPORTING_AFTER.as_micros() as i64
}

#[cfg(not(feature = "enterprise"))]
fn settle_micros() -> i64 {
    0
}

#[cfg(feature = "enterprise")]
fn local_region() -> String {
    o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .region
        .clone()
}

#[cfg(not(feature = "enterprise"))]
fn local_region() -> String {
    String::new()
}

#[cfg(test)]
mod tests {
    use config::meta::destinations::{Destination, DestinationType, Endpoint, TemplateType};

    use super::*;
    use crate::alerts::notifications::{
        default_template::compiled_default_content,
        derive_channel_format,
        org_default::{TemplateSource, resolve_effective_template_for},
        resolve_content,
    };

    const T: i64 = 1_700_000_000_000_000;
    const SETTLE: i64 = 10_000_000;

    fn s(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    fn open() -> CutState {
        CutState {
            sites: s(&["r3/scc"]),
            started_at: T,
            notified: s(&["o/d1"]),
            mailed: true,
            healed_at: None,
        }
    }

    #[test]
    fn test_next_notice() {
        let healed = Some(CutState {
            healed_at: Some(T + 1),
            ..open()
        });
        let new_cut = |now| (s(&["r3/scc"]), now, s(&["o/d1"]), None);
        let later = T + 5;
        let cases = [
            (
                "new cut",
                None,
                "r3/scc",
                "o/d1",
                T,
                s(&["o/d1"]),
                true,
                new_cut(T),
            ),
            (
                "open cut, new destination",
                Some(open()),
                "r3/scc",
                "o/d2",
                later,
                s(&["o/d2"]),
                false,
                (s(&["r3/scc"]), T, s(&["o/d1", "o/d2"]), None),
            ),
            (
                "same destination again",
                Some(open()),
                "r3/scc",
                "o/d1",
                later,
                vec![],
                false,
                new_cut(T),
            ),
            (
                "second site joins",
                Some(open()),
                "r2/scb",
                "o/d1",
                later,
                vec![],
                false,
                (s(&["r2/scb", "r3/scc"]), T, s(&["o/d1"]), None),
            ),
            (
                "healed within grace",
                healed.clone(),
                "r3/scc",
                "o/d1",
                T + 1 + 2 * SETTLE,
                vec![],
                false,
                (s(&["r3/scc"]), T, s(&["o/d1"]), Some(T + 1)),
            ),
            (
                "healed past grace",
                healed,
                "r3/scc",
                "o/d1",
                T + 2 + 2 * SETTLE,
                s(&["o/d1"]),
                true,
                new_cut(T + 2 + 2 * SETTLE),
            ),
        ];
        for (name, state, site, key, now, sent, mail, expected) in cases {
            let (next, actions) = next_notice(state, &s(&[site]), &s(&[key, key]), now, 2 * SETTLE);
            assert_eq!(
                actions,
                Actions {
                    destinations: sent,
                    mail
                },
                "{name}"
            );
            let got = (next.sites, next.started_at, next.notified, next.healed_at);
            assert_eq!(got, expected, "{name}");
        }
    }

    #[test]
    fn test_heal() {
        let healed = CutState {
            healed_at: Some(T + 1),
            ..open()
        };
        // Every row is first read at T; `since` is when the view turned healthy.
        let cases = [
            (
                "healthy before the first read, settled",
                Some(open()),
                Some(T - 1),
                T + SETTLE,
                true,
            ),
            (
                "healthy before the first read, too soon",
                Some(open()),
                Some(T - 1),
                T + SETTLE - 1,
                false,
            ),
            (
                "turned healthy after it, too soon",
                Some(open()),
                Some(T + 9),
                T + 8 + SETTLE,
                false,
            ),
            (
                "turned healthy after it, settled",
                Some(open()),
                Some(T + 9),
                T + 9 + SETTLE,
                true,
            ),
            (
                "a site is silent",
                Some(open()),
                None,
                T + 5 * SETTLE,
                false,
            ),
            (
                "already healed",
                Some(healed),
                Some(T - 1),
                T + 5 * SETTLE,
                false,
            ),
            ("no row", None, Some(T - 1), T + 5 * SETTLE, false),
        ];
        for (name, state, since, now, heals) in cases {
            let next = heal(state.as_ref(), since, T, now, SETTLE);
            assert_eq!(next.is_some(), heals, "{name}");
            assert!(
                next.is_none_or(|next| next.healed_at == Some(now)),
                "{name}"
            );
        }
        // A write delayed past the settle still starts the clock at its first read, not its time.
        let delayed = CutState {
            started_at: T - 5 * SETTLE,
            ..open()
        };
        let mut seen = None;
        assert_eq!(first_seen(&mut seen, &delayed, T), T);
        assert_eq!(first_seen(&mut seen, &delayed, T + SETTLE), T);
        let since = Some(T - 9 * SETTLE);
        assert!(heal(Some(&delayed), since, T, T + SETTLE - 1, SETTLE).is_none());
        let grown = CutState {
            notified: s(&["o/d1", "o/d2"]),
            ..delayed
        };
        assert_eq!(first_seen(&mut seen, &grown, T + SETTLE), T + SETTLE);
    }

    #[test]
    fn test_notice_reaches_the_reader() {
        let ctx = notice_context("o", notice_text(&s(&["r3/scc"]), ""), T);
        let body_only_name = Template {
            name: "names-only".into(),
            body: r#"{"text":"{alert_name}"}"#.into(),
            template_type: TemplateType::Http,
            ..Default::default()
        };
        for (platform, reached) in [("pagerduty", false), ("slack", true), ("", true)] {
            let destination_type = DestinationType::Http(Endpoint {
                destination_type: (!platform.is_empty()).then(|| platform.to_string()),
                url: "https://hooks.example/x".into(),
                ..Default::default()
            });
            let effective = resolve_effective_template_for(
                "o",
                NotificationKind::Alert,
                &notice_templates("o"),
                Some(body_only_name.clone()),
                Some(&destination_type),
            );
            assert_eq!(effective.source, TemplateSource::Explicit, "{platform}");
            let resolved = Resolved {
                destination: Destination::default(),
                channel: derive_channel_format(&destination_type),
                destination_type,
                effective,
            };
            assert_eq!(reaches(&resolved, &ctx), reached, "{platform}");
        }
        let email = resolve_content(&compiled_default_content(), &ctx, "email");
        assert_eq!(email.title, "🔵 Alert evaluation paused");
        assert!(
            email
                .body_markdown
                .contains(r"Site r3\/scc is not reporting")
        );
    }

    #[test]
    fn test_paused_banner() {
        use super::super::site_guard::decide_alert;
        let one = vec!["r3/scc".to_string()];
        let two = vec!["r2/scb".to_string(), "r3/scc".to_string()];
        let cases = [
            ("every site reporting", vec![], false, None),
            ("partial data allowed", one.clone(), true, None),
            (
                "one site silent",
                one,
                false,
                Some(
                    "Alert evaluation is paused: site r3/scc is not reporting. Skipped runs are listed in alert history.",
                ),
            ),
            (
                "two sites silent",
                two.clone(),
                false,
                Some(
                    "Alert evaluation is paused: sites r2/scb, r3/scc are not reporting. Skipped runs are listed in alert history.",
                ),
            ),
        ];
        for (name, silent, allowed, expected) in cases {
            let verdict = decide_alert(&silent, &[], allowed);
            assert_eq!(banner_text(&verdict).as_deref(), expected, "{name}");
        }
        assert_eq!(
            notice_text(&two, ""),
            "Sites r2/scb, r3/scc are not reporting. Scheduled alerts are paused until they report again. Skipped runs are listed in alert history."
        );
    }

    #[test]
    fn test_mail_recipients() {
        let user = |email: &str, role| OrgUserRecord {
            email: email.to_string(),
            org_id: META_ORG_ID.to_string(),
            role,
            token: String::new(),
            rum_token: None,
            created_at: 0,
            allow_static_token: false,
        };
        let users = [
            user("root@o2.test", UserRole::Admin),
            user("ops@o2.test", UserRole::Admin),
            user("viewer@o2.test", UserRole::Viewer),
        ];
        assert_eq!(
            mail_recipients(Some("root@o2.test".to_string()), &users),
            vec!["ops@o2.test", "root@o2.test"]
        );
    }
}
