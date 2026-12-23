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

//! Security (SIEM) permission checks shared by the API crates.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{Arc, Mutex},
};

use config::meta::{
    self_reporting::usage::TRIGGERS_STREAM,
    stream::{SecuritySourceSetting, StreamSettings, StreamType},
    user::UserRole,
};
use o2_enterprise::enterprise::{
    common::config::StreamGateMode,
    security::{
        audit,
        history_summary::siem_rows_predicate,
        intel::is_intel_list,
        streams::{admits_security_read, is_security_source},
    },
};

use crate::authz::{
    Denial, QuerySource, StreamAccessChecker, StreamAccessDenied,
    list::{
        AuthzUnavailable, OrgWideCheck, SITE_SECURITY_SOURCES, Scope, StreamSet, UnavailableReason,
        answer_in_mode, security_sources_query, stream_outcomes_for_query, unavailable,
    },
};

tokio::task_local! {
    static SECURITY_READS: SecurityReads;
}

/// Why editing a threat-intel list was refused; `ListChange::refusal` names the other changes.
pub const INTEL_LIST_REFUSED: &str =
    o2_enterprise::enterprise::security::intel::ListChange::Edit.refusal();

const SITE_SECURITY_GATE: &str = "security_gate";

/// What the Security data gate reads, so tests can drive it without a server.
#[async_trait::async_trait]
pub trait SecurityGateEnv: Send + Sync {
    fn mode(&self) -> StreamGateMode;
    fn licensed(&self) -> bool;
    fn is_root(&self, user_id: &str) -> bool;
    async fn is_org_admin(&self, org_id: &str, user_id: &str) -> bool;
    /// The logs stream's Security setting; `Err` when it cannot be read.
    async fn settings(
        &self,
        org_id: &str,
        stream: &str,
    ) -> Result<Option<SecuritySourceSetting>, AuthzUnavailable>;
    async fn security_read(&self, org_id: &str, user_id: &str) -> SecurityRead;
    /// Whether the org's `triggers` stream has a column only SIEM rows fill; unreadable counts.
    async fn triggers_marked(&self, org_id: &str) -> bool;
}

struct ProductionGate;

#[async_trait::async_trait]
impl SecurityGateEnv for ProductionGate {
    fn mode(&self) -> StreamGateMode {
        o2_enterprise::enterprise::common::config::get_config()
            .siem_detection
            .stream_gate_mode()
    }

    fn licensed(&self) -> bool {
        security_licensed()
    }

    fn is_root(&self, user_id: &str) -> bool {
        db::user::is_root_user(user_id)
    }

    async fn is_org_admin(&self, org_id: &str, user_id: &str) -> bool {
        crate::users::get_user(Some(org_id), user_id)
            .await
            .is_some_and(|user| matches!(user.role, UserRole::Root | UserRole::Admin))
    }

    async fn settings(
        &self,
        org_id: &str,
        stream: &str,
    ) -> Result<Option<SecuritySourceSetting>, AuthzUnavailable> {
        match infra::schema::try_get_settings(org_id, stream, StreamType::Logs).await {
            Ok(settings) => stored_security(org_id, stream, settings.as_deref()),
            Err(e) => {
                log::warn!("[SECURITY] gate: settings of {org_id}/{stream} unreadable: {e}");
                Err(gate_unavailable())
            }
        }
    }

    async fn security_read(&self, org_id: &str, user_id: &str) -> SecurityRead {
        try_security_allowed(org_id, user_id, "GET").await
    }

    async fn triggers_marked(&self, org_id: &str) -> bool {
        match infra::schema::get(org_id, TRIGGERS_STREAM, StreamType::Logs).await {
            Ok(schema) => siem_rows_predicate(&schema).is_some(),
            Err(e) => {
                log::warn!("[SECURITY] gate: schema of {org_id}/{TRIGGERS_STREAM} unreadable: {e}");
                true
            }
        }
    }
}

/// A stream's Security setting as its caller already holds it.
#[derive(Clone, Copy, Debug)]
pub enum HeldSetting<'a> {
    Read(Option<&'a SecuritySourceSetting>),
    /// Stored but not decodable by this server, so it may hold a Security source.
    Unreadable,
}

impl<'a> HeldSetting<'a> {
    pub fn of(settings: &'a StreamSettings) -> Self {
        if settings.security_unreadable {
            Self::Unreadable
        } else {
            Self::Read(settings.security.as_ref())
        }
    }

    fn maybe_source(self) -> bool {
        match self {
            Self::Read(setting) => is_security_source(setting),
            Self::Unreadable => true,
        }
    }
}

/// What the gate protects in a read it would refuse, the `kind` label of its report counter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateKind {
    /// A logs stream marked as a Security source.
    Source,
    /// The SIEM rows of the `triggers` stream.
    Triggers,
}

impl GateKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Triggers => "triggers",
        }
    }
}

type SecurityReads = Mutex<HashMap<(String, String), Arc<tokio::sync::OnceCell<SecurityRead>>>>;

type SecurityRead = Result<bool, AuthzUnavailable>;

/// True when the user holds `method` on the org's `security` module; always true without RBAC.
/// An OpenFGA outage is `Err`.
pub async fn try_security_allowed(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    crate::auth::try_check_permissions(
        org_id, org_id, user_id, "security", method, None, true, false, false,
    )
    .await
}

/// True when the license grants Security, so its scoped reads stop with the feature.
pub fn security_licensed() -> bool {
    o2_enterprise::enterprise::license::check_features(&[config::meta::feature::Feature::Security])
}

/// Security read covers a logs stream someone chose as a Security source, without a stream grant.
/// An OpenFGA outage is `Err`.
pub async fn try_security_source_readable(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
) -> Result<bool, AuthzUnavailable> {
    let licensed = security_licensed();
    if !licensed {
        return Ok(false);
    }
    let settings =
        infra::schema::get_settings(org_id, stream_name, config::meta::stream::StreamType::Logs)
            .await;
    if !source_admitted(
        licensed,
        settings.as_ref().and_then(|s| s.security.as_ref()),
    ) {
        return Ok(false);
    }
    shared_security_read(
        org_id,
        user_id,
        try_security_allowed(org_id, user_id, "GET"),
    )
    .await
}

/// The refusal for a user without Security read who reads the Security source `stream`, or saves
/// a query on the SIEM rows of `triggers`.
pub fn security_source_refusal(stream: &str) -> String {
    if stream == TRIGGERS_STREAM {
        return format!(
            "Stream '{stream}' holds Security detection rows: a saved query on it needs the Security read permission (security GET)"
        );
    }
    format!(
        "Stream '{stream}' is a Security source: reading it needs the Security read permission (security GET)"
    )
}

/// Runs `fut` with one shared Security read answer per org and user, so a request asks once.
pub async fn with_security_reads<F: Future>(fut: F) -> F::Output {
    if SECURITY_READS.try_with(|_| ()).is_ok() {
        fut.await
    } else {
        SECURITY_READS.scope(SecurityReads::default(), fut).await
    }
}

/// The stream the gate refuses among `streams`, or `None`. An OpenFGA outage or an unreadable
/// stream setting is `Err`, never an allow.
pub async fn try_security_gate(
    org_id: &str,
    user_id: &str,
    streams: &[(&str, StreamType)],
) -> Result<Option<String>, AuthzUnavailable> {
    gate_streams(&ProductionGate, org_id, user_id, streams).await
}

/// [`try_security_gate`] on settings the caller already holds, such as the schema it returns.
pub async fn try_security_gate_on_settings(
    org_id: &str,
    user_id: &str,
    sources: &[(&str, HeldSetting<'_>)],
) -> Result<Option<String>, AuthzUnavailable> {
    gate_settings(&ProductionGate, org_id, user_id, sources).await
}

/// [`try_security_gate`] over every logs stream `sources` read, each in its own org, for a save or
/// dry run a user starts; scheduled runs never call it.
pub async fn try_security_gate_on_sources(
    user_id: &str,
    sources: &[QuerySource],
) -> Result<Option<String>, AuthzUnavailable> {
    gate_sources(&ProductionGate, user_id, sources).await
}

/// Drops from `streams` the Security sources a reader without Security read may not list.
/// An OpenFGA outage hides them, as a refused grant would.
pub async fn hide_gated_sources<T>(
    org_id: &str,
    user_id: &str,
    streams: &mut Vec<T>,
    source: impl Fn(&T) -> Option<(&str, HeldSetting<'_>)>,
) {
    hide_sources(&ProductionGate, org_id, user_id, streams, source).await;
}

/// True when the user's searches drop the SIEM rows of `triggers`; an OpenFGA outage is `Err`.
pub async fn try_triggers_rows_hidden(
    org_id: &str,
    user_id: &str,
) -> Result<bool, AuthzUnavailable> {
    triggers_rows_hidden(&ProductionGate, org_id, user_id).await
}

/// Lets every search ask the gate whether it drops the SIEM rows of `triggers`; run at startup.
pub fn install_triggers_row_filter() {
    search_service::siem_rows::set_resolver(|org_id, user_id| {
        Box::pin(async move {
            try_triggers_rows_hidden(&org_id, &user_id)
                .await
                .map_err(|err| {
                    let err = unavailable(SITE_SECURITY_GATE, err);
                    infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::AuthzUnavailable(
                        err.reason.as_str().to_string(),
                    ))
                })
        })
    });
}

/// [`try_security_gate`] against `env`, reading each logs stream's setting until one is a source.
pub async fn gate_streams(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    streams: &[(&str, StreamType)],
) -> Result<Option<String>, AuthzUnavailable> {
    let answer = enforced_streams(env, org_id, user_id, streams).await;
    in_mode(env, org_id, user_id, GateKind::Source, answer)
}

/// [`try_triggers_rows_hidden`] against `env`.
pub async fn triggers_rows_hidden(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
) -> Result<bool, AuthzUnavailable> {
    let answer = enforced_triggers(env, org_id, user_id).await;
    Ok(in_mode(env, org_id, user_id, GateKind::Triggers, answer)?.is_some())
}

/// [`try_security_gate_on_sources`] against `env`, sharing one Security answer per org.
pub async fn gate_sources(
    env: &dyn SecurityGateEnv,
    user_id: &str,
    sources: &[QuerySource],
) -> Result<Option<String>, AuthzUnavailable> {
    let resolved = crate::authz::resolve_query_sources(sources);
    let mut by_org: Vec<(String, Vec<(String, StreamType)>)> = Vec::new();
    for stream in resolved.streams {
        let entry = (stream.name, stream.stream_type);
        match by_org.iter_mut().find(|(org, _)| *org == stream.org_id) {
            Some((_, streams)) => streams.push(entry),
            None => by_org.push((stream.org_id, vec![entry])),
        }
    }
    with_security_reads(async {
        for (org_id, streams) in &by_org {
            let streams: Vec<(&str, StreamType)> = streams
                .iter()
                .map(|(name, t)| (name.as_str(), *t))
                .collect();
            if let Some(stream) = gate_streams(env, org_id, user_id, &streams).await? {
                return Ok(Some(stream));
            }
            // A scheduled run has no user to filter for, so a saved query on SIEM rows is refused.
            let reads_triggers = streams
                .iter()
                .any(|(name, t)| *name == TRIGGERS_STREAM && *t == StreamType::Logs);
            if reads_triggers && env.triggers_marked(org_id).await {
                let answer = enforced_triggers(env, org_id, user_id).await;
                if let Some(stream) = in_mode(env, org_id, user_id, GateKind::Triggers, answer)? {
                    return Ok(Some(stream));
                }
            }
        }
        Ok(None)
    })
    .await
}

/// [`try_security_gate_on_settings`] against `env`.
pub async fn gate_settings(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    sources: &[(&str, HeldSetting<'_>)],
) -> Result<Option<String>, AuthzUnavailable> {
    let answer = enforced_settings(env, org_id, user_id, sources).await;
    in_mode(env, org_id, user_id, GateKind::Source, answer)
}

/// [`hide_gated_sources`] against `env`.
pub async fn hide_sources<T>(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    streams: &mut Vec<T>,
    source: impl Fn(&T) -> Option<(&str, HeldSetting<'_>)>,
) {
    if env.mode() == StreamGateMode::Off || !env.licensed() || env.is_root(user_id) {
        return;
    }
    // An unreadable setting may hold a source, so it is listed only to those who may read one.
    let gated = streams
        .iter()
        .filter_map(&source)
        .find(|(_, held)| held.maybe_source())
        .map(|(name, _)| name.to_string());
    let answer = decide(env, org_id, user_id, gated.as_deref()).await;
    let refused = match in_mode(env, org_id, user_id, GateKind::Source, answer) {
        Ok(refused) => refused.is_some(),
        Err(err) => {
            log::warn!("[SECURITY] stream list: Security read check for {user_id} failed: {err}");
            true
        }
    };
    if refused {
        streams.retain(|s| source(s).is_none_or(|(_, held)| !held.maybe_source()));
    }
}

/// Drops the stream denials Security read covers, so only streams outside the sources remain.
/// An outage on a Security check keeps the stream denied as unanswered, never admitted.
pub async fn admit_security_sources(
    user_id: &str,
    denied: StreamAccessDenied,
) -> Result<(), StreamAccessDenied> {
    let mut left = StreamAccessDenied::refused(Vec::with_capacity(denied.denials.len()));
    for denial in denied.denials {
        match security_covers(user_id, &denial).await {
            Ok(true) => {}
            Ok(false) => left.denials.push(denial),
            Err(err) => left.unanswered.push((denial, err)),
        }
    }
    for (denial, outage) in denied.unanswered {
        match security_covers(user_id, &denial).await {
            Ok(true) => {}
            Ok(false) => left.unanswered.push((denial, outage)),
            Err(err) => left.unanswered.push((denial, err)),
        }
    }
    if left.is_empty() { Ok(()) } else { Err(left) }
}

pub async fn admit_security_sources_once(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    denied: Vec<String>,
) -> Result<HashSet<String>, AuthzUnavailable> {
    admit_security_sources_once_with(
        checker,
        org_id,
        user_id,
        denied,
        security_licensed(),
        |name| async move {
            infra::schema::get_settings(org_id, &name, StreamType::Logs)
                .await
                .and_then(|settings| settings.security.clone())
        },
    )
    .await
}

/// The Security Sources answer for the streams `scope` shows: stream grants first, then Security
/// admission for the streams they deny. An error fails it only on a stream it still hides.
pub async fn readable_sources_in_mode<
    LF: Future<Output = Result<Option<StreamSet>, AuthzUnavailable>>,
    SF: Future<Output = Result<HashSet<String>, AuthzUnavailable>>,
>(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    requested: &StreamSet,
    scope: &Scope,
    legacy: impl FnOnce(StreamSet) -> LF,
    admit: impl FnOnce(Vec<String>) -> SF,
) -> Result<Option<StreamSet>, AuthzUnavailable> {
    // Every mode that runs the legacy answer also serves it, so its outage fails the request.
    let legacy_outage = std::sync::Mutex::new(None);
    let (readable, _) = answer_in_mode(
        checker,
        SITE_SECURITY_SOURCES,
        user_id,
        requested,
        scope,
        |requested| {
            let answer = legacy(requested);
            let legacy_outage = &legacy_outage;
            async move {
                answer.await.unwrap_or_else(|err| {
                    *legacy_outage
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(err);
                    Some(StreamSet::new())
                })
            }
        },
        |requested| async move {
            let query = security_sources_query(org_id, user_id);
            let (mut readable, denials, answers) =
                stream_outcomes_for_query(checker, &query, &requested).await?;
            if let Some(readable) = &mut readable {
                let denied = requested
                    .difference(readable)
                    .map(|(_, name)| name.clone())
                    .collect();
                readable.extend(
                    admit(denied)
                        .await?
                        .into_iter()
                        .map(|name| (StreamType::Logs, name)),
                );
            }
            if let Some(reason) = denials.hidden_error(
                &readable,
                requested.iter().map(|(kind, name)| (*kind, name.as_str())),
            ) {
                return Err(reason.into());
            }
            Ok((readable, answers))
        },
    )
    .await?;
    let legacy_outage = legacy_outage
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match legacy_outage {
        Some(err) => Err(unavailable(SITE_SECURITY_SOURCES, err)),
        None => Ok(readable),
    }
}

/// A threat-intel list write (`POST`) or delete (`DELETE`) also needs that Security grant.
/// An OpenFGA outage is `Err`.
pub async fn try_intel_list_write_allowed(
    org_id: &str,
    user_id: &str,
    table: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    if !is_intel_list(table) {
        return Ok(true);
    }
    audit::mark();
    try_security_allowed(org_id, user_id, method).await
}

/// [`admit_security_sources_once`] with the license and each stream's setting supplied.
pub async fn admit_security_sources_once_with<F: Future<Output = Option<SecuritySourceSetting>>>(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    denied: Vec<String>,
    licensed: bool,
    mut settings: impl FnMut(String) -> F,
) -> Result<HashSet<String>, AuthzUnavailable> {
    let mut admitted = HashSet::new();
    if !licensed {
        return Ok(admitted);
    }
    for name in denied {
        let setting = settings(name.clone()).await;
        if source_admitted(licensed, setting.as_ref()) {
            admitted.insert(name);
        }
    }
    if admitted.is_empty() {
        return Ok(admitted);
    }
    let check = OrgWideCheck {
        resource: "security",
        permission: "GET",
        use_all_org: true,
        use_self_context: false,
        use_self_parent: false,
    };
    if !checker.org_wide_check(user_id, org_id, &check).await? {
        admitted.clear();
    }
    Ok(admitted)
}

/// The stored Security setting; one this server cannot decode is `Err`, never a plain stream.
fn stored_security(
    org_id: &str,
    stream: &str,
    settings: Option<&StreamSettings>,
) -> Result<Option<SecuritySourceSetting>, AuthzUnavailable> {
    match settings {
        Some(settings) if settings.security_unreadable => {
            log::warn!("[SECURITY] gate: Security setting of {org_id}/{stream} is unreadable");
            Err(gate_unavailable())
        }
        Some(settings) => Ok(settings.security.clone()),
        None => Ok(None),
    }
}

fn gate_unavailable() -> AuthzUnavailable {
    unavailable(SITE_SECURITY_GATE, UnavailableReason::Transport.into())
}

/// [`gate_streams`] as `enforce` answers it.
async fn enforced_streams(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    streams: &[(&str, StreamType)],
) -> Result<Option<String>, AuthzUnavailable> {
    // Collected, not iterated across awaits, which trips rustc's lifetime limitation (#100013).
    let logs: Vec<&str> = streams
        .iter()
        .filter(|(_, t)| *t == StreamType::Logs)
        .map(|(name, _)| *name)
        .collect();
    if env.mode() == StreamGateMode::Off
        || logs.is_empty()
        || !env.licensed()
        || env.is_root(user_id)
    {
        return Ok(None);
    }
    let mut gated = None;
    for name in logs {
        match env.settings(org_id, name).await {
            Ok(setting) if is_security_source(setting.as_ref()) => {
                gated = Some(name);
                break;
            }
            Ok(_) => {}
            // A stream whose setting cannot be read may be a source, so only exempt users pass.
            Err(_) if env.is_org_admin(org_id, user_id).await => return Ok(None),
            Err(err) => return Err(err),
        }
    }
    decide(env, org_id, user_id, gated).await
}

/// [`gate_settings`] as `enforce` answers it.
async fn enforced_settings(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    sources: &[(&str, HeldSetting<'_>)],
) -> Result<Option<String>, AuthzUnavailable> {
    if env.mode() == StreamGateMode::Off || !env.licensed() || env.is_root(user_id) {
        return Ok(None);
    }
    if sources
        .iter()
        .any(|(_, held)| matches!(held, HeldSetting::Unreadable))
    {
        return if env.is_org_admin(org_id, user_id).await {
            Ok(None)
        } else {
            Err(gate_unavailable())
        };
    }
    let gated = sources
        .iter()
        .find(|(_, held)| held.maybe_source())
        .map(|(name, _)| *name);
    decide(env, org_id, user_id, gated).await
}

/// `triggers` when `enforce` would hide its SIEM rows from the user.
async fn enforced_triggers(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
) -> Result<Option<String>, AuthzUnavailable> {
    if env.mode() == StreamGateMode::Off || !env.licensed() || env.is_root(user_id) {
        return Ok(None);
    }
    decide(env, org_id, user_id, Some(TRIGGERS_STREAM)).await
}

/// `answer` in the gate's mode: `report` lets the read through and records what `enforce` would
/// refuse, a check it could not answer included.
fn in_mode(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    kind: GateKind,
    answer: Result<Option<String>, AuthzUnavailable>,
) -> Result<Option<String>, AuthzUnavailable> {
    if env.mode() != StreamGateMode::Report {
        return answer;
    }
    match answer {
        Ok(None) => {}
        Ok(Some(stream)) => {
            report(org_id, kind);
            log::warn!(
                "[SECURITY] gate report: would refuse {user_id} on {org_id}/{stream} ({})",
                kind.as_str()
            );
        }
        Err(err) => {
            report(org_id, kind);
            log::warn!(
                "[SECURITY] gate report: could not answer for {user_id} on {org_id} ({}): {}",
                kind.as_str(),
                err.reason.as_str()
            );
        }
    }
    Ok(None)
}

fn report(org_id: &str, kind: GateKind) {
    config::metrics::authz::SECURITY_GATE_REPORT_TOTAL
        .with_label_values(&[org_id, kind.as_str()])
        .inc();
}

/// Refuses `gated` unless the user is exempt or holds Security read; neither is asked without it.
async fn decide(
    env: &dyn SecurityGateEnv,
    org_id: &str,
    user_id: &str,
    gated: Option<&str>,
) -> Result<Option<String>, AuthzUnavailable> {
    let Some(stream) = gated else {
        return Ok(None);
    };
    if env.is_org_admin(org_id, user_id).await
        || shared_security_read(org_id, user_id, env.security_read(org_id, user_id)).await?
    {
        return Ok(None);
    }
    Ok(Some(stream.to_string()))
}

/// The Security read answer for the org and user, asked once inside [`with_security_reads`].
async fn shared_security_read(
    org_id: &str,
    user_id: &str,
    read: impl Future<Output = SecurityRead>,
) -> SecurityRead {
    let cell = SECURITY_READS.try_with(|reads| {
        reads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry((org_id.to_string(), user_id.to_string()))
            .or_default()
            .clone()
    });
    match cell {
        Ok(cell) => *cell.get_or_init(|| read).await,
        Err(_) => read.await,
    }
}

async fn security_covers(user_id: &str, denial: &Denial) -> Result<bool, AuthzUnavailable> {
    match denial {
        Denial::Stream(s) if s.stream_type == config::meta::stream::StreamType::Logs => {
            try_security_source_readable(&s.org_id, user_id, &s.name).await
        }
        _ => Ok(false),
    }
}

fn source_admitted(
    licensed: bool,
    setting: Option<&config::meta::stream::SecuritySourceSetting>,
) -> bool {
    licensed && admits_security_read(setting)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authz::{
        FakeStreamChecker, TypedStream,
        list::{
            ListMode, ListPolicy, SITE_SECURITY_SOURCES, StreamSet, UnavailableReason,
            stream_answers,
        },
        within_budget,
    };

    #[tokio::test]
    async fn test_two_thousand_security_sources_need_one_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let names: Vec<_> = (0..2_000).map(|i| format!("source_{i}")).collect();
        let admitted = within_budget(
            1,
            admit_security_sources_once_with(
                &checker,
                "org",
                "analyst",
                names.clone(),
                true,
                |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                },
            ),
        )
        .await
        .unwrap();
        assert_eq!(admitted, names.into_iter().collect());
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
        assert_eq!(checker.calls("analyst").object_checks, 0);
    }

    #[tokio::test]
    async fn test_unlicensed_sources_skip_settings_and_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            false,
            |_| async { panic!("an unlicensed request must not read settings") },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 0);
    }

    #[tokio::test]
    async fn test_unconfigured_sources_skip_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["missing".to_string(), "classifier_only".to_string()],
            true,
            |name| async move { (name == "classifier_only").then(SecuritySourceSetting::default) },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 0);
    }

    #[tokio::test]
    async fn test_security_get_error_propagates() {
        let checker = FakeStreamChecker::default();
        checker.fail_org_wide_check_once("analyst", UnavailableReason::Transport);
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            true,
            |_| async {
                Some(SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                })
            },
        )
        .await;
        assert_eq!(admitted, Err(UnavailableReason::Transport.into()));
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
    }

    #[tokio::test]
    async fn test_security_get_denial_admits_no_sources() {
        let checker = FakeStreamChecker::default();
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            true,
            |_| async {
                Some(SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                })
            },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
    }

    #[tokio::test]
    async fn test_security_sources_new_path_within_five_calls() {
        let checker = FakeStreamChecker::default();
        checker.set_list_mode("analyst", ListMode::On);
        checker.grant_org_wide_check("analyst", "org", "security");
        let requested: StreamSet = (0..2_000)
            .map(|i| (StreamType::Logs, format!("source_{i}")))
            .collect();
        let readable = within_budget(5, async {
            let (readable, _) = stream_answers(
                &checker,
                SITE_SECURITY_SOURCES,
                "analyst",
                "org",
                &requested,
                &[StreamType::Logs],
            )
            .await
            .unwrap();
            let mut readable = readable.unwrap();
            let denied = requested
                .difference(&readable)
                .map(|(_, name)| name.clone())
                .collect();
            let admitted = admit_security_sources_once_with(
                &checker,
                "org",
                "analyst",
                denied,
                true,
                |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                },
            )
            .await
            .unwrap();
            readable.extend(admitted.into_iter().map(|name| (StreamType::Logs, name)));
            readable
        })
        .await;
        assert_eq!(readable, requested);
        assert_eq!(checker.calls("analyst").total(), 5);
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
        assert_eq!(checker.calls("analyst").object_checks, 0);
    }

    #[tokio::test]
    async fn security_sources_skip_a_timeout_outside_the_requested_scope() {
        let checker = FakeStreamChecker::default();
        let user = "analyst";
        let org = "org";
        checker.set_list_mode(user, ListMode::On);
        checker.set_list_policy(user, ListPolicy::Disabled);
        checker.grant_read(
            user,
            &TypedStream {
                org_id: org.to_string(),
                stream_type: StreamType::Logs,
                name: "allowed".to_string(),
            },
        );
        checker.fail_object_check_of(user, "failed", UnavailableReason::Timeout);
        let allowed = (StreamType::Logs, "allowed".to_string());
        let requested = StreamSet::from([allowed.clone(), (StreamType::Logs, "failed".into())]);
        let scope = Scope::requested([allowed.clone()]);

        let result = readable_sources_in_mode(
            &checker,
            org,
            user,
            &requested,
            &scope,
            |_| async { panic!("on mode must use the list path") },
            |denied| async move {
                assert!(denied.is_empty());
                Ok(HashSet::new())
            },
        )
        .await;

        assert_eq!(result, Ok(Some(StreamSet::from([allowed]))));
        assert_eq!(checker.calls(user).object_checks, 1);
    }

    #[tokio::test]
    async fn security_sources_report_a_timeout_for_a_requested_source_that_stays_denied() {
        let checker = FakeStreamChecker::default();
        let user = "analyst";
        let org = "org";
        checker.set_list_mode(user, ListMode::On);
        checker.set_list_policy(user, ListPolicy::Disabled);
        checker.fail_object_check_of(user, "failed", UnavailableReason::Timeout);
        let failed = (StreamType::Logs, "failed".to_string());
        let scope = Scope::requested([failed.clone()]);
        let requested = StreamSet::from([failed]);

        let result = readable_sources_in_mode(
            &checker,
            org,
            user,
            &requested,
            &scope,
            |_| async { panic!("on mode must use the list path") },
            |denied| {
                assert_eq!(denied, ["failed".to_string()]);
                admit_security_sources_once_with(&checker, org, user, denied, true, |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                })
            },
        )
        .await;

        assert_eq!(result, Err(UnavailableReason::Timeout.into()));
        let calls = checker.calls(user);
        assert_eq!((calls.object_checks, calls.org_wide_checks), (1, 1));
    }

    #[test]
    fn test_an_unlicensed_or_classifier_only_source_admits_no_reader() {
        use config::meta::stream::{SecuritySourceSetting, SecurityVerdict};

        let auto = SecuritySourceSetting {
            verdict: Some(SecurityVerdict::Auto),
            ..Default::default()
        };
        let included = SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        };
        assert!(!source_admitted(true, Some(&auto)));
        assert!(source_admitted(true, Some(&included)));
        assert!(!source_admitted(false, Some(&included)));
        assert!(!source_admitted(true, None));
    }

    #[tokio::test]
    async fn test_only_intel_lists_need_the_security_grant() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        assert_eq!(
            try_intel_list_write_allowed("org", &stranger, "geo_lookup", "POST").await,
            Ok(true)
        );
        assert_eq!(
            try_intel_list_write_allowed("org", &stranger, "ioc_bad_ips", "POST").await,
            Ok(false)
        );
    }

    fn included() -> SecuritySourceSetting {
        SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        }
    }

    /// A gate environment with counted Security reads and settings that can fail per stream.
    struct FakeGate {
        mode: StreamGateMode,
        licensed: bool,
        root: bool,
        admin: bool,
        settings: HashMap<String, SecuritySourceSetting>,
        unreadable: HashSet<String>,
        security: SecurityRead,
        triggers_marked: bool,
        settings_reads: Mutex<usize>,
        security_reads: Mutex<usize>,
    }

    impl FakeGate {
        fn new() -> Self {
            Self {
                mode: StreamGateMode::Enforce,
                licensed: true,
                root: false,
                admin: false,
                settings: HashMap::from([("okta_auth".to_string(), included())]),
                unreadable: HashSet::new(),
                security: Ok(false),
                triggers_marked: true,
                settings_reads: Mutex::new(0),
                security_reads: Mutex::new(0),
            }
        }

        fn security_reads(&self) -> usize {
            *self.security_reads.lock().unwrap()
        }
    }

    #[async_trait::async_trait]
    impl SecurityGateEnv for FakeGate {
        fn mode(&self) -> StreamGateMode {
            self.mode
        }

        fn licensed(&self) -> bool {
            self.licensed
        }

        fn is_root(&self, _user_id: &str) -> bool {
            self.root
        }

        async fn is_org_admin(&self, _org_id: &str, _user_id: &str) -> bool {
            self.admin
        }

        async fn settings(
            &self,
            _org_id: &str,
            stream: &str,
        ) -> Result<Option<SecuritySourceSetting>, AuthzUnavailable> {
            *self.settings_reads.lock().unwrap() += 1;
            if self.unreadable.contains(stream) {
                return Err(UnavailableReason::Transport.into());
            }
            Ok(self.settings.get(stream).cloned())
        }

        async fn security_read(&self, _org_id: &str, _user_id: &str) -> SecurityRead {
            *self.security_reads.lock().unwrap() += 1;
            self.security
        }

        async fn triggers_marked(&self, _org_id: &str) -> bool {
            self.triggers_marked
        }
    }

    async fn gate(
        env: &FakeGate,
        streams: &[(&str, StreamType)],
    ) -> Result<Option<String>, AuthzUnavailable> {
        gate_streams(env, "org", "sre", streams).await
    }

    #[tokio::test]
    async fn a_security_source_needs_security_read_and_a_plain_stream_does_not() {
        let env = FakeGate::new();
        assert_eq!(
            gate(&env, &[("okta_auth", StreamType::Logs)]).await,
            Ok(Some("okta_auth".to_string()))
        );
        assert_eq!(
            gate(&env, &[("app_logs", StreamType::Logs)]).await,
            Ok(None)
        );
        assert_eq!(env.security_reads(), 1);
        let granted = FakeGate {
            security: Ok(true),
            ..FakeGate::new()
        };
        assert_eq!(
            gate(&granted, &[("okta_auth", StreamType::Logs)]).await,
            Ok(None)
        );
    }

    #[tokio::test]
    async fn root_admins_the_flag_and_the_license_skip_the_gate() {
        for env in [
            FakeGate {
                root: true,
                ..FakeGate::new()
            },
            FakeGate {
                admin: true,
                ..FakeGate::new()
            },
            FakeGate {
                mode: StreamGateMode::Off,
                ..FakeGate::new()
            },
            FakeGate {
                licensed: false,
                ..FakeGate::new()
            },
        ] {
            assert_eq!(
                gate(&env, &[("okta_auth", StreamType::Logs)]).await,
                Ok(None)
            );
            assert_eq!(env.security_reads(), 0);
        }
    }

    #[tokio::test]
    async fn a_multi_stream_query_is_refused_when_any_stream_is_a_source() {
        let env = FakeGate::new();
        let streams = [
            ("app_logs", StreamType::Logs),
            ("okta_auth", StreamType::Logs),
            ("okta_auth", StreamType::Metrics),
        ];
        assert_eq!(
            gate(&env, &streams).await,
            Ok(Some("okta_auth".to_string()))
        );
        assert_eq!(
            gate(&env, &[("okta_auth", StreamType::Metrics)]).await,
            Ok(None)
        );
    }

    #[tokio::test]
    async fn an_unreadable_setting_fails_closed_except_for_admins() {
        let env = FakeGate {
            unreadable: HashSet::from(["cold".to_string()]),
            ..FakeGate::new()
        };
        assert_eq!(
            gate(&env, &[("cold", StreamType::Logs)]).await,
            Err(UnavailableReason::Transport.into())
        );
        let admin = FakeGate {
            admin: true,
            unreadable: HashSet::from(["cold".to_string()]),
            ..FakeGate::new()
        };
        assert_eq!(gate(&admin, &[("cold", StreamType::Logs)]).await, Ok(None));
    }

    #[tokio::test]
    async fn an_automatically_classified_source_is_gated_like_the_sources_page_lists_it() {
        let auto = SecuritySourceSetting {
            verdict: Some(config::meta::stream::SecurityVerdict::Auto),
            ..Default::default()
        };
        let excluded = SecuritySourceSetting {
            included: Some(false),
            verdict: Some(config::meta::stream::SecurityVerdict::Auto),
            ..Default::default()
        };
        assert!(is_security_source(Some(&auto)));
        let env = FakeGate {
            settings: HashMap::from([
                ("auto".to_string(), auto),
                ("excluded".to_string(), excluded),
            ]),
            ..FakeGate::new()
        };
        assert_eq!(
            gate(&env, &[("auto", StreamType::Logs)]).await,
            Ok(Some("auto".to_string()))
        );
        assert_eq!(
            gate(&env, &[("excluded", StreamType::Logs)]).await,
            Ok(None)
        );
    }

    #[tokio::test]
    async fn one_request_asks_for_security_read_once() {
        let env = FakeGate::new();
        let answers = with_security_reads(async {
            let mut answers = Vec::new();
            for _ in 0..2_000 {
                answers.push(gate(&env, &[("okta_auth", StreamType::Logs)]).await);
            }
            answers
        })
        .await;
        assert!(
            answers
                .iter()
                .all(|a| *a == Ok(Some("okta_auth".to_string())))
        );
        assert_eq!(env.security_reads(), 1);
    }

    #[tokio::test]
    async fn a_request_keeps_its_first_security_answer_instead_of_a_later_outage() {
        let env = FakeGate::new();
        let (first, second) = with_security_reads(async {
            let first = gate(&env, &[("okta_auth", StreamType::Logs)]).await;
            let outage = FakeGate {
                security: Err(UnavailableReason::Timeout.into()),
                ..FakeGate::new()
            };
            (
                first,
                gate(&outage, &[("okta_auth", StreamType::Logs)]).await,
            )
        })
        .await;
        assert_eq!(first, Ok(Some("okta_auth".to_string())));
        assert_eq!(second, first);
    }

    #[tokio::test]
    async fn the_gate_on_held_settings_reads_no_stored_setting() {
        let env = FakeGate::new();
        let source = included();
        let held = HeldSetting::Read(Some(&source));
        let refused = gate_settings(&env, "org", "sre", &[("fresh", held)]).await;
        assert_eq!(refused, Ok(Some("fresh".to_string())));
        let plain = HeldSetting::Read(None);
        assert_eq!(
            gate_settings(&env, "org", "sre", &[("fresh", plain)]).await,
            Ok(None)
        );
        assert_eq!(*env.settings_reads.lock().unwrap(), 0);
    }

    fn mangled() -> StreamSettings {
        StreamSettings::from(r#"{"security": {"verdict": "not-a-verdict", "included": true}}"#)
    }

    #[tokio::test]
    async fn an_undecodable_security_setting_fails_closed_on_held_settings() {
        let settings = mangled();
        let held = [("mangled", HeldSetting::of(&settings))];
        let granted = FakeGate {
            security: Ok(true),
            ..FakeGate::new()
        };
        for env in [FakeGate::new(), granted] {
            assert_eq!(
                gate_settings(&env, "org", "sre", &held).await,
                Err(UnavailableReason::Transport.into())
            );
        }
        let admin = FakeGate {
            admin: true,
            ..FakeGate::new()
        };
        assert_eq!(gate_settings(&admin, "org", "sre", &held).await, Ok(None));
    }

    #[test]
    fn an_undecodable_stored_setting_is_an_error_not_a_plain_stream() {
        assert_eq!(
            stored_security("org", "mangled", Some(&mangled())),
            Err(UnavailableReason::Transport.into())
        );
        let source = StreamSettings {
            security: Some(included()),
            ..Default::default()
        };
        assert_eq!(
            stored_security("org", "okta_auth", Some(&source)),
            Ok(Some(included()))
        );
        assert_eq!(stored_security("org", "missing", None), Ok(None));
    }

    #[test]
    fn the_refusal_names_the_stream_and_the_security_permission() {
        let message = security_source_refusal("okta_auth");
        assert!(message.contains("okta_auth"));
        assert!(message.contains("Security read permission"));
    }

    fn listed() -> Vec<(&'static str, StreamType, StreamSettings)> {
        let source = StreamSettings {
            security: Some(included()),
            ..Default::default()
        };
        vec![
            ("okta_auth", StreamType::Logs, source.clone()),
            ("app_logs", StreamType::Logs, StreamSettings::default()),
            ("mangled", StreamType::Logs, mangled()),
            ("okta_auth", StreamType::Metrics, source),
        ]
    }

    async fn list_as(env: &FakeGate) -> Vec<(&'static str, StreamType)> {
        let mut streams = listed();
        hide_sources(
            env,
            "org",
            "sre",
            &mut streams,
            |(name, stream_type, settings)| {
                (*stream_type == StreamType::Logs).then_some((*name, HeldSetting::of(settings)))
            },
        )
        .await;
        streams.iter().map(|(n, t, _)| (*n, *t)).collect()
    }

    #[tokio::test]
    async fn the_stream_list_hides_sources_from_readers_without_security() {
        let env = FakeGate::new();
        assert_eq!(
            list_as(&env).await,
            [
                ("app_logs", StreamType::Logs),
                ("okta_auth", StreamType::Metrics)
            ]
        );
        let outage = FakeGate {
            security: Err(UnavailableReason::Timeout.into()),
            ..FakeGate::new()
        };
        assert_eq!(list_as(&outage).await.len(), 2);
        let granted = FakeGate {
            security: Ok(true),
            ..FakeGate::new()
        };
        assert_eq!(list_as(&granted).await.len(), 4);
    }

    #[tokio::test]
    async fn the_production_gate_passes_streams_that_are_not_logs() {
        let streams = [("okta_auth", StreamType::Metrics)];
        assert_eq!(
            try_security_gate("org", "nobody@example.com", &streams).await,
            Ok(None)
        );
    }

    fn sql(org_id: &str, sql: &str) -> QuerySource {
        QuerySource::Sql {
            org_id: org_id.to_string(),
            sql: sql.to_string(),
            default_type: StreamType::Logs,
        }
    }

    #[tokio::test]
    async fn a_saved_or_dry_run_query_on_a_source_needs_security_read() {
        let env = FakeGate::new();
        let source = [sql("org", r#"SELECT count(*) FROM "okta_auth""#)];
        let plain = [sql("org", r#"SELECT count(*) FROM "app_logs""#)];
        assert_eq!(
            gate_sources(&env, "sre", &source).await,
            Ok(Some("okta_auth".to_string()))
        );
        assert_eq!(gate_sources(&env, "sre", &plain).await, Ok(None));
        let granted = FakeGate {
            security: Ok(true),
            ..FakeGate::new()
        };
        assert_eq!(gate_sources(&granted, "sre", &source).await, Ok(None));
        let admin = FakeGate {
            admin: true,
            ..FakeGate::new()
        };
        assert_eq!(gate_sources(&admin, "sre", &source).await, Ok(None));
    }

    #[tokio::test]
    async fn a_source_in_another_org_is_gated_and_metrics_are_not() {
        let env = FakeGate::new();
        let sources = [
            sql("org_a", r#"SELECT * FROM "app_logs""#),
            sql("org_b", r#"SELECT * FROM "okta_auth""#),
            sql("org_c", r#"SELECT * FROM "okta_auth""#),
        ];
        assert_eq!(
            gate_sources(&env, "sre", &sources).await,
            Ok(Some("okta_auth".to_string()))
        );
        assert_eq!(env.security_reads(), 1);
        let metrics = [QuerySource::PromQl {
            org_id: "org".to_string(),
            query: "okta_auth".to_string(),
        }];
        assert_eq!(gate_sources(&env, "sre", &metrics).await, Ok(None));
    }

    fn reported(org_id: &str, kind: GateKind) -> u64 {
        config::metrics::authz::SECURITY_GATE_REPORT_TOTAL
            .with_label_values(&[org_id, kind.as_str()])
            .get()
    }

    fn report_mode() -> FakeGate {
        FakeGate {
            mode: StreamGateMode::Report,
            ..FakeGate::new()
        }
    }

    #[tokio::test]
    async fn triggers_rows_are_hidden_from_readers_without_security_read() {
        let env = FakeGate::new();
        assert_eq!(triggers_rows_hidden(&env, "org", "sre").await, Ok(true));
        let shown = [
            FakeGate {
                security: Ok(true),
                ..FakeGate::new()
            },
            FakeGate {
                admin: true,
                ..FakeGate::new()
            },
            FakeGate {
                root: true,
                ..FakeGate::new()
            },
            FakeGate {
                licensed: false,
                ..FakeGate::new()
            },
            FakeGate {
                mode: StreamGateMode::Off,
                ..FakeGate::new()
            },
        ];
        for env in shown {
            assert_eq!(triggers_rows_hidden(&env, "org", "sre").await, Ok(false));
        }
        let outage = FakeGate {
            security: Err(UnavailableReason::Timeout.into()),
            ..FakeGate::new()
        };
        assert_eq!(
            triggers_rows_hidden(&outage, "org", "sre").await,
            Err(UnavailableReason::Timeout.into())
        );
    }

    #[tokio::test]
    async fn report_mode_shows_triggers_rows_and_counts_the_reader() {
        let org = "report_triggers_org";
        let before = reported(org, GateKind::Triggers);
        assert_eq!(
            triggers_rows_hidden(&report_mode(), org, "sre").await,
            Ok(false)
        );
        assert_eq!(reported(org, GateKind::Triggers), before + 1);
        let granted = FakeGate {
            security: Ok(true),
            ..report_mode()
        };
        assert_eq!(triggers_rows_hidden(&granted, org, "sre").await, Ok(false));
        assert_eq!(reported(org, GateKind::Triggers), before + 1);
        let outage = FakeGate {
            security: Err(UnavailableReason::Timeout.into()),
            ..report_mode()
        };
        assert_eq!(triggers_rows_hidden(&outage, org, "sre").await, Ok(false));
        assert_eq!(reported(org, GateKind::Triggers), before + 2);
    }

    #[tokio::test]
    async fn report_mode_lets_a_source_through_and_counts_each_would_be_refusal() {
        let org = "report_source_org";
        let env = report_mode();
        let before = reported(org, GateKind::Source);
        let source = [("okta_auth", StreamType::Logs)];
        assert_eq!(gate_streams(&env, org, "sre", &source).await, Ok(None));
        assert_eq!(
            gate_streams(&env, org, "sre", &[("app_logs", StreamType::Logs)]).await,
            Ok(None)
        );
        assert_eq!(reported(org, GateKind::Source), before + 1);
        let held_source = included();
        let held = [("fresh", HeldSetting::Read(Some(&held_source)))];
        assert_eq!(gate_settings(&env, org, "sre", &held).await, Ok(None));
        let unreadable = FakeGate {
            unreadable: HashSet::from(["cold".to_string()]),
            ..report_mode()
        };
        let cold = [("cold", StreamType::Logs)];
        assert_eq!(gate_streams(&unreadable, org, "sre", &cold).await, Ok(None));
        let saved = [sql(org, r#"SELECT count(*) FROM "okta_auth""#)];
        assert_eq!(gate_sources(&env, "sre", &saved).await, Ok(None));
        assert_eq!(reported(org, GateKind::Source), before + 4);
        let mut streams = listed();
        hide_sources(&env, org, "sre", &mut streams, |(name, t, settings)| {
            (*t == StreamType::Logs).then_some((*name, HeldSetting::of(settings)))
        })
        .await;
        assert_eq!(streams.len(), 4);
        assert_eq!(reported(org, GateKind::Source), before + 5);
    }

    #[tokio::test]
    async fn enforce_and_off_never_count() {
        let org = "report_enforce_org";
        let source = [("okta_auth", StreamType::Logs)];
        let off = FakeGate {
            mode: StreamGateMode::Off,
            ..FakeGate::new()
        };
        assert_eq!(
            gate_streams(&FakeGate::new(), org, "sre", &source).await,
            Ok(Some("okta_auth".to_string()))
        );
        assert_eq!(gate_streams(&off, org, "sre", &source).await, Ok(None));
        assert_eq!(triggers_rows_hidden(&off, org, "sre").await, Ok(false));
        assert_eq!(reported(org, GateKind::Source), 0);
        assert_eq!(reported(org, GateKind::Triggers), 0);
    }

    #[tokio::test]
    async fn a_saved_query_on_siem_rows_of_triggers_needs_security_read() {
        let env = FakeGate::new();
        let saved = [sql(
            "org",
            r#"SELECT count(*) FROM "triggers" WHERE status = 'ok'"#,
        )];
        assert_eq!(
            gate_sources(&env, "sre", &saved).await,
            Ok(Some(TRIGGERS_STREAM.to_string()))
        );
        let unmarked = FakeGate {
            triggers_marked: false,
            ..FakeGate::new()
        };
        assert_eq!(gate_sources(&unmarked, "sre", &saved).await, Ok(None));
        let granted = FakeGate {
            security: Ok(true),
            ..FakeGate::new()
        };
        assert_eq!(gate_sources(&granted, "sre", &saved).await, Ok(None));
        let metrics = [QuerySource::Sql {
            org_id: "org".to_string(),
            sql: r#"SELECT * FROM "triggers""#.to_string(),
            default_type: StreamType::Metrics,
        }];
        assert_eq!(gate_sources(&env, "sre", &metrics).await, Ok(None));
        let message = security_source_refusal(TRIGGERS_STREAM);
        assert!(message.contains("Security read permission") && message.contains("triggers"));
    }

    #[test]
    fn scheduled_searches_never_reach_the_gate() {
        let paths = [
            (
                "grpc_search.rs",
                include_str!("../../search_service/src/grpc_search.rs"),
            ),
            (
                "search_service/lib.rs",
                include_str!("../../search_service/src/lib.rs"),
            ),
            ("alerts/mod.rs", include_str!("alerts/mod.rs")),
            (
                "alerts/scheduler/handlers.rs",
                include_str!("alerts/scheduler/handlers.rs"),
            ),
        ];
        for (file, text) in paths {
            for gate in [
                "check_stream_permissions",
                "try_security_gate",
                "check_security_gate",
                "guard_write",
                "guard_loaded",
            ] {
                assert!(!text.contains(gate), "{file} must not call {gate}");
            }
        }
    }
}
