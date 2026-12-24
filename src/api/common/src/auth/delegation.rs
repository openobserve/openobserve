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

#[cfg(feature = "enterprise")]
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
#[cfg(any(feature = "enterprise", test))]
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

use axum::http::Method;
use config::{
    meta::user::UserRole,
    utils::delegation::{SCOPE_AUTORESOLVE, SCOPE_SLACK_ACTION},
};
#[cfg(any(feature = "enterprise", test))]
use config::{
    meta::{
        autoresolve::RunState,
        slack::{DisabledReason, ExternalIdentityLink, SlackInstallation},
    },
    utils::delegation::{Claims, DelegationError, Keys, SCOPE_ASSISTANT, verify},
};
use openobserve_core::{
    auth::AuthExtractor,
    authz::{try_check_permissions, unavailable::AuthzUnavailable},
};

use self::Seg::{Id, Lit, Param, Stream};
use super::validator::{AuthError, AuthValidationResult, RequestData};
use crate::common::meta::user::get_default_user_role;

const V2_API_PREFIX: &str = "v2";
#[cfg(any(feature = "enterprise", test))]
const PROXY_PREFIX: &str = "/proxy/";
#[cfg(any(feature = "enterprise", test))]
const LINK_CACHE_TTL: Duration = Duration::from_secs(30);
#[cfg(any(feature = "enterprise", test))]
const TOUCH_INTERVAL_MICROS: i64 = 60_000_000;
#[cfg(feature = "enterprise")]
const LINK_CACHE_MAX: usize = 10_000;
/// Router literals that win over a `{stream_name}` slot; the router's dispatch test names new ones.
const RESERVED_STREAM_SLOTS: &[&str] = &[
    "_data_stream",
    "_index_template",
    "annotation_queues",
    "anomaly_detection",
    "cipher_keys",
    "dashboards",
    "datasets",
    "enrichment_tables",
    "eval_jobs",
    "experiments",
    "functions",
    "groups",
    "kv",
    "org_cleanup_tasks",
    "pipelines",
    "prompts",
    "providers",
    "re_patterns",
    "reports",
    "roles",
    "savedviews",
    "score_configs",
    "scorers",
    "search_jobs",
    "short",
    "slos",
    "status_pages",
    "streams",
    "synthetics",
    "tasks",
    "users",
];
/// Router literals that axum hands to their own routes instead of the `{alert_id}` slot.
const ALERT_ID_LITERALS: &[&str] = &[
    "auto_investigate",
    "bulk",
    "composites",
    "evaluate",
    "generate_sql",
    "history",
    "incidents",
    "move",
    "rca_runs",
    "tags",
];
/// Router literals that axum hands to their own routes instead of the `{pipeline_id}` slot.
const PIPELINE_ID_LITERALS: &[&str] = &["backfill", "bulk", "history", "streams"];
/// Router literals that axum hands to their own routes instead of the synthetic `{id}` slot.
const SYNTHETIC_ID_LITERALS: &[&str] = &[
    "agent",
    "agent-setup",
    "agent-tokens",
    "environments",
    "jobs",
    "locations",
    "variables",
];
const ALERT_ID: Seg = Id(ALERT_ID_LITERALS);
const PIPELINE_ID: Seg = Id(PIPELINE_ID_LITERALS);
const SYNTHETIC_ID: Seg = Id(SYNTHETIC_ID_LITERALS);
const GET: &[&str] = &["GET"];
const POST: &[&str] = &["POST"];
const GET_POST: &[&str] = &["GET", "POST"];
const PATCH: &[&str] = &["PATCH"];
#[cfg(feature = "enterprise")]
const PUT: &[&str] = &["PUT"];

#[cfg(feature = "enterprise")]
static LINK_CACHE: LazyLock<Mutex<HashMap<String, LinkFacts>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Every route a delegated token may call; segments start at `{org_id}`, below `/api` and `/v2`.
#[rustfmt::skip]
const ASSISTANT_SCOPE: &[ScopeRoute] = &[
    v1(&[Param, Lit("_search")], POST),
    v1(&[Param, Stream, Lit("_values")], GET),
    v1(&[Param, Stream, Lit("_around")], GET_POST),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("query")], GET_POST),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("query_range")], GET_POST),
    v1(&[Param, Lit("streams")], GET),
    v1(&[Param, Lit("streams"), Param, Lit("schema")], GET),
    v1(&[Param, Lit("functions")], GET),
    v1(&[Param, Lit("dashboards")], GET),
    v1(&[Param, Lit("dashboards"), Param], GET),
    v2(&[Param, Lit("folders"), Param], GET),
    v2(&[Param, Lit("folders"), Param, Param], GET),
    v2(&[Param, Lit("folders"), Param, Lit("name"), Param], GET),
    v2(&[Param, Lit("alerts")], GET),
    v2(&[Param, Lit("alerts"), Param], GET),
    v2(&[Param, Lit("alerts"), Param, Lit("groups")], GET),
    v2(&[Param, Lit("alerts"), Param, Lit("groups"), Lit("transitions")], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("events")], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("rca"), Lit("runs")], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("rca"), Lit("runs"), Param], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("update")], PATCH),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("events"), Lit("comment")], POST),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("latest")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("latest_stream")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("session")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("session"), Lit("details")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("user")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("time_range")], GET),
    v1(&[Param, Stream, Lit("traces"), Param, Lit("details")], GET),
    v1(&[Param, Stream, Lit("traces"), Param, Lit("dag")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("members")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("schedule")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("on-call")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("overrides")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("resolved-schedule")], GET),
    v1(&[Param, Lit("oncall"), Lit("teams"), Param, Lit("overview")], GET),
    v1(&[Param, Lit("oncall"), Lit("responses")], GET),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param], GET),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("history")], GET),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("escalation")], GET),
    v1(&[Param, Lit("oncall"), Lit("incidents"), Param, Lit("responses")], GET),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("acknowledge")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("snooze")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("unsnooze")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("resolve")], POST),
    v1(&[Param, Lit("ai"), Lit("chat")], POST),
    v1(&[Param, Lit("ai"), Lit("chat_stream")], POST),
    v1(&[Param, Lit("ai"), Lit("feedback")], POST),
    v1(&[Param, Lit("ai"), Lit("confirm"), Param], POST),
    v1(&[Param, Lit("ai"), Lit("chats"), Param, Lit("cancel")], POST),
    v1(&[Param, Lit("mcp")], GET_POST),
    v2(&[Param, Lit("downtimes")], POST),
    v2(&[Param, Lit("downtimes"), Param, Lit("cancel")], POST),
    // Read only: the assistant explains an issue; deciding stays with the person's own buttons.
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("suggestions")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("incidents")], GET),
    // o2-ai asks it before each toolset tool call of a Slack turn; it only decides, never runs.
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("ai"), Lit("toolsets"), Lit("evaluate")], POST),
];

/// The alert buttons' routes (spec 8.1); segments start at `{org_id}`, below `/api` and `/v2`.
#[rustfmt::skip]
const SLACK_ACTION_SCOPE: &[ScopeRoute] = &[
    v2(&[Param, Lit("alerts"), ALERT_ID], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("acks")], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("groups")], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("ack")], POST),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("unack")], POST),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("mute")], POST),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("mute"), Param, Lit("extend")], POST),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("mute"), Param, Lit("cancel")], POST),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("update")], PATCH),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("resolve")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("snooze")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("acknowledge")], POST),
    v1(&[Param, Lit("oncall"), Lit("responses"), Param, Lit("unacknowledge")], POST),
    // Slack never lists decisions, so the list route stays out of the token's reach.
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("decisions"), Lit("preview")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("decisions")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("decisions"), Param, Lit("undo")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("approve")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("decline")], POST),
    // Run on an incident trigger's proposal.
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("saved"), Param, Lit("run")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("saved"), Param, Lit("standing"), Lit("stop")], POST),
    // The AutoObserve mode only; the general org settings write stays out of every token.
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("settings"), Lit("autoobserve")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("settings"), Lit("autoobserve")], PUT),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("settings"), Lit("autoobserve"), Lit("pause")], POST),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("settings"), Lit("autoobserve"), Lit("resume")], POST),
];

/// An AutoResolve turn's reads and its run's internal routes; no approve, decline or settings route.
#[rustfmt::skip]
const AUTORESOLVE_SCOPE: &[ScopeRoute] = &[
    v1(&[Param, Lit("_search")], POST),
    v1(&[Param, Lit("_search_stream")], POST),
    v1(&[Param, Lit("_search_multi_stream")], POST),
    v1(&[Param, Lit("query_functions")], GET),
    v1(&[Param, Lit("streams")], GET),
    v1(&[Param, Lit("streams"), Param, Lit("schema")], GET),
    v1(&[Param, Stream, Lit("_values")], GET),
    v1(&[Param, Stream, Lit("_around")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("latest")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("latest_stream")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("session")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("session"), Lit("details")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("user")], GET),
    v1(&[Param, Stream, Lit("traces"), Lit("time_range")], GET),
    v1(&[Param, Stream, Lit("traces"), Param, Lit("details")], GET),
    v1(&[Param, Stream, Lit("traces"), Param, Lit("dag")], GET),
    v1(&[Param, Stream, Lit("profiles"), Lit("meta")], GET),
    v1(&[Param, Stream, Lit("profiles"), Lit("tag_values")], GET),
    v1(&[Param, Stream, Lit("profiles"), Lit("series")], GET),
    v1(&[Param, Stream, Lit("profiles"), Lit("merge")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("query")], GET_POST),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("query_range")], GET_POST),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("query_exemplars")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("format_query")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("metadata")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("series")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("labels")], GET),
    v1(&[Param, Lit("prometheus"), Lit("api"), Lit("v1"), Lit("label"), Param, Lit("values")], GET),
    v2(&[Param, Lit("alerts")], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("acks")], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("composite-references")], GET),
    v2(&[Param, Lit("alerts"), ALERT_ID, Lit("composite-timeline")], GET),
    // `history` is an ALERT_ID literal, so its routes are named here.
    v2(&[Param, Lit("alerts"), Lit("history")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("alerts"), Lit("history"), Lit("summary")], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents")], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param], GET),
    v2(&[Param, Lit("alerts"), Lit("incidents"), Param, Lit("rca"), Lit("runs")], GET),
    v1(&[Param, Lit("alerts"), Lit("deduplication"), Lit("semantic-groups")], GET),
    v2(&[Param, Lit("downtimes")], GET),
    v2(&[Param, Lit("downtimes"), Param], GET),
    v1(&[Param, Lit("dashboards")], GET),
    v1(&[Param, Lit("dashboards"), Param], GET),
    v1(&[Param, Lit("dashboards"), Param, Lit("annotations")], GET),
    v1(&[Param, Lit("slos")], GET),
    v1(&[Param, Lit("slos"), Param], GET),
    v1(&[Param, Lit("slos"), Param, Lit("groups")], GET),
    v1(&[Param, Lit("synthetics")], GET),
    v1(&[Param, Lit("synthetics"), SYNTHETIC_ID, Lit("runs")], GET),
    v1(&[Param, Lit("synthetics"), SYNTHETIC_ID, Lit("runs"), Param], GET),
    v1(&[Param, Lit("pipelines")], GET),
    v1(&[Param, Lit("pipelines"), PIPELINE_ID], GET),
    v1(&[Param, Lit("pipelines"), Lit("history")], GET),
    v1(&[Param, Lit("pipelines"), Lit("streams")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("activity")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("blocking")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("databases")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("deadlocks")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("instance_metrics")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("instances")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("queries")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("query"), Lit("endpoints")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("query"), Lit("history")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("query"), Lit("insights")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("samples")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("server_queries")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("server_samples")], GET),
    v1(&[Param, Lit("db_monitoring"), Lit("table_health")], GET),
    v1(&[Param, Lit("service_streams"), Lit("_analytics")], GET),
    v1(&[Param, Lit("service_versions")], GET),
    v1(&[Param, Lit("service_versions"), Lit("deploys")], GET),
    v1(&[Param, Lit("service_versions"), Lit("verdicts")], GET),
    v1(&[Param, Lit("service_versions"), Lit("_services")], GET),
    v1(&[Param, Lit("mcp")], GET_POST),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("service_streams")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("service_streams"), Lit("config"), Lit("identity")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("traces"), Lit("service_graph"), Lit("topology"), Lit("current")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("anomaly_detection")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("anomaly_detection"), Param], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("collectors")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("collectors"), Param], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("fleets")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("fleets"), Param], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("rollouts")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("rollouts"), Param], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("summary")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("pipelines")], GET),
    #[cfg(feature = "enterprise")]
    v1(&[Param, Lit("fleet"), Lit("audit")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("incidents")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoobserve"), Lit("marks")], GET),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("plan")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("outcome")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("consume")], POST),
    #[cfg(feature = "enterprise")]
    v2(&[Param, Lit("autoresolve"), Lit("runs"), Param, Lit("steps"), Param, Lit("result")], POST),
];

/// Set only by the validator; a request extension, so a client can never supply it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DelegatedCaller {
    pub link_id: String,
    pub installation_id: String,
    pub org: String,
    pub jti: String,
    pub scope: String,
}

impl DelegatedCaller {
    pub fn is_slack_action(&self) -> bool {
        self.scope == SCOPE_SLACK_ACTION
    }

    pub fn is_autoresolve_run(&self) -> bool {
        self.scope == SCOPE_AUTORESOLVE
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seg {
    Lit(&'static str),
    Param,
    Stream,
    Id(&'static [&'static str]),
}

struct ScopeRoute {
    v2: bool,
    segments: &'static [Seg],
    methods: &'static [&'static str],
}

/// What the link row, its installation and the orgs it serves say, cached for 30 s per link.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct LinkFacts {
    installation_id: String,
    user_email: String,
    refusal: Option<&'static str>,
    orgs: HashSet<String>,
    last_used_at: i64,
    loaded: Instant,
}

#[cfg(any(feature = "enterprise", test))]
impl LinkFacts {
    fn from_rows(
        link: Option<ExternalIdentityLink>,
        installation: Option<SlackInstallation>,
        orgs: HashSet<String>,
        loaded: Instant,
    ) -> Self {
        let Some(link) = link else {
            return Self::refused("unknown link", loaded);
        };
        let refusal = if link.revoked_at.is_some() {
            Some("link revoked")
        } else if installation.is_none_or(|i| i.revoked_at.is_some()) {
            Some("installation revoked")
        } else {
            None
        };
        Self {
            installation_id: link.installation_id,
            user_email: link.user_email,
            refusal,
            orgs,
            last_used_at: link.last_used_at,
            loaded,
        }
    }

    fn refused(reason: &'static str, loaded: Instant) -> Self {
        Self {
            installation_id: String::new(),
            user_email: String::new(),
            refusal: Some(reason),
            orgs: HashSet::new(),
            last_used_at: 0,
            loaded,
        }
    }

    fn admit(&self, claims: &Claims) -> Result<(), AuthError> {
        if let Some(reason) = self.refusal {
            return Err(forbidden(reason));
        }
        if self.user_email != claims.sub {
            return Err(forbidden("token subject is not the linked user"));
        }
        if !self.orgs.contains(&claims.org) {
            return Err(forbidden("org is not connected to the installation"));
        }
        Ok(())
    }

    /// Monotonic, so a wall-clock step can neither keep a stale entry nor drop a fresh one.
    fn is_fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.loaded) < LINK_CACHE_TTL
    }
}

/// What the `autoresolve_runs` row named by an `autoresolve` token's `lid` says.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct RunFacts {
    org: String,
    state: String,
    turn_identity: String,
}

#[cfg(any(feature = "enterprise", test))]
impl RunFacts {
    /// Only mid-turn: a run waiting for approval or ended holds no turn that may call back.
    fn admit(&self, claims: &Claims) -> Result<(), AuthError> {
        let reason = if self.org != claims.org {
            "run is in another org"
        } else if !RunState::parse(&self.state).is_some_and(|s| s.is_live()) {
            "run is not mid-turn"
        } else if self.turn_identity != claims.sub {
            "token subject is not the run identity"
        } else {
            return Ok(());
        };
        log::debug!("delegated token refused: {reason}");
        Err(unauthorized())
    }
}

/// Validation steps 0-5 of the delegated-token contract; `authorize` runs steps 6 and 7.
#[cfg(feature = "enterprise")]
pub async fn validate_delegated(
    token: &str,
    path: &str,
    path_prefix: &str,
    method: &Method,
) -> Result<AuthValidationResult, AuthError> {
    use o2_enterprise::enterprise::{common::config::get_config as get_o2_config, slack};

    let now_secs = config::utils::time::now_micros() / 1_000_000;
    let slack_on = get_o2_config().slack.enabled;
    let claims = verified_claims(
        token,
        slack_on,
        openobserve_core::autoresolve::autoresolve_on,
        signing_keys,
        now_secs,
        slack::disabled_reason,
    )?;
    check_route(path, path_prefix, method, &claims)?;
    let installation_id = if claims.scope == SCOPE_AUTORESOLVE {
        admit_run(&claims, autoresolve_run_facts).await?;
        String::new()
    } else {
        let facts = link_facts(&claims.lid, Instant::now()).await?;
        facts.admit(&claims)?;
        facts.installation_id
    };
    let Some(user) = openobserve_core::users::get_user(Some(&claims.org), &claims.sub).await else {
        return Err(forbidden("not a member of the org"));
    };
    if super::validator::blocked_external(&user).await {
        return Err(forbidden("blocked identity"));
    }
    Ok(AuthValidationResult {
        user_email: claims.sub,
        user_role: Some(user.role),
        is_internal_user: !user.is_external,
        token_name: None,
        mcp: None,
        delegation: Some(DelegatedCaller {
            link_id: claims.lid,
            installation_id,
            org: claims.org,
            jti: claims.jti,
            scope: claims.scope,
        }),
        mobile: None,
    })
}

#[cfg(not(feature = "enterprise"))]
pub async fn validate_delegated(
    _token: &str,
    _path: &str,
    _path_prefix: &str,
    _method: &Method,
) -> Result<AuthValidationResult, AuthError> {
    Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
}

/// Whether a delegated token may call `method` on `path` (relative to `/api`, starting at the org).
pub fn in_assistant_scope(method: &Method, path: &str) -> bool {
    in_scope(ASSISTANT_SCOPE, method, path)
}

/// Whether a `slack_action` token may call `method` on `path` (relative to `/api`).
pub fn in_slack_action_scope(method: &Method, path: &str) -> bool {
    in_scope(SLACK_ACTION_SCOPE, method, path)
}

/// Whether an `autoresolve` token may call `method` on `path` (relative to `/api`).
pub fn in_autoresolve_scope(method: &Method, path: &str) -> bool {
    in_scope(AUTORESOLVE_SCOPE, method, path)
}

/// Whether an `o2dt.` token claims the MCP family. Unverified: it only picks the check that
/// verifies it, and a token it cannot read goes to the legacy check unchanged.
pub fn is_mcp_family(token: &str) -> bool {
    use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};

    token
        .strip_prefix(config::utils::delegation::TOKEN_PREFIX)
        .and_then(|rest| rest.split_once('.'))
        .and_then(|(claims, _)| BASE64_URL_SAFE_NO_PAD.decode(claims).ok())
        .and_then(|claims| serde_json::from_slice::<serde_json::Value>(&claims).ok())
        .is_some_and(|claims| {
            claims.get("fam").and_then(serde_json::Value::as_str)
                == Some(config::utils::delegation::MCP_FAM)
        })
}

/// An MCP OAuth access token: 401 while the flag is off, 503 when the region key cannot load.
#[cfg(feature = "enterprise")]
pub(crate) async fn validate_mcp(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    token: &str,
    path_prefix: &str,
) -> Result<AuthValidationResult, AuthError> {
    if !openobserve_core::mcp_oauth::o2_oauth_on() {
        return Err(mcp_refused("MCP OAuth is off"));
    }
    let keys = openobserve_core::mcp_oauth::keys::keys()
        .await
        .map_err(mcp_unavailable)?;
    validate_mcp_with(keys, req_data, auth_info, token, path_prefix, route_rbac).await
}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn validate_mcp(
    _req_data: &RequestData,
    _auth_info: &AuthExtractor,
    _token: &str,
    _path_prefix: &str,
) -> Result<AuthValidationResult, AuthError> {
    Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
}

/// Validation step 6 (as the validator's own permission check), then step 7's usage touch.
pub(crate) async fn authorize(
    result: AuthValidationResult,
    auth_info: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    let result = permitted(result, auth_info).await?;
    // A run token's link id is a run id, never a Slack link to keep fresh.
    #[cfg(feature = "enterprise")]
    if let Some(caller) = result
        .delegation
        .as_ref()
        .filter(|c| c.scope != SCOPE_AUTORESOLVE)
    {
        touch_if_due(&caller.link_id, config::utils::time::now_micros()).await;
    }
    Ok(result)
}

/// The route's own RBAC for the caller's role in the org; an MCP token is never touched.
async fn permitted(
    result: AuthValidationResult,
    auth_info: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    permitted_with(result, auth_info, route_rbac).await
}

/// `permitted` with the RBAC call passed in, so a test can deny a route without OpenFGA.
async fn permitted_with<C, F>(
    result: AuthValidationResult,
    auth_info: &AuthExtractor,
    check_permissions: C,
) -> Result<AuthValidationResult, AuthError>
where
    C: FnOnce(String, AuthExtractor, UserRole, bool) -> F,
    F: std::future::Future<Output = Result<bool, AuthzUnavailable>>,
{
    let role = result.user_role.clone().unwrap_or(get_default_user_role());
    let answer = if auth_info.bypass_check {
        Ok(true)
    } else {
        check_permissions(
            result.user_email.clone(),
            auth_info.clone(),
            role,
            !result.is_internal_user,
        )
        .await
    };
    match answer {
        Ok(true) => Ok(result),
        Ok(false) => {
            log::debug!("delegated token refused: permission denied");
            Err(AuthError::RoleRefused {
                user_email: result.user_email,
                message: "Unauthorized Access".to_string(),
                mobile: result.mobile.map(|mobile| mobile.caller),
            })
        }
        Err(err) => Err(AuthError::authz_unavailable(Some(result.user_email), err)),
    }
}

/// The signature, then the route, then `grant::check`, then the route's RBAC. On a REST route
/// the token needs MCP's own loopback marker for one of its tools, signed for this token.
#[cfg(feature = "enterprise")]
pub(crate) async fn validate_mcp_with<C, F>(
    keys: &Keys,
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    token: &str,
    path_prefix: &str,
    rbac: C,
) -> Result<AuthValidationResult, AuthError>
where
    C: FnOnce(String, AuthExtractor, UserRole, bool) -> F,
    F: std::future::Future<Output = Result<bool, AuthzUnavailable>>,
{
    use config::utils::mcp_marker::read_only_tool_method;
    use openobserve_core::{
        auth::{is_mcp_endpoint, org_from_path, routed_path},
        mcp_oauth::{ACCESS_READ, Refusal},
    };

    if path_prefix == PROXY_PREFIX {
        return Err(mcp_refused("proxy routes refuse MCP tokens"));
    }
    let now = config::utils::time::now_micros();
    let claims = config::utils::delegation::verify_mcp(keys, token, now / 1_000_000)
        .map_err(|e| mcp_refused(&e.to_string()))?;
    let path = routed_path(req_data.uri.path());
    let columns: Vec<&str> = path.split('/').collect();
    let org = org_from_path(&columns);
    let tool = if is_mcp_endpoint(path) {
        None
    } else {
        Some(loopback_tool(
            req_data,
            path,
            org,
            &claims.org,
            now / 1_000_000,
        )?)
    };
    // A loopback runs the whole check too: its grant can change after the `/mcp` call signed it.
    let caller = match openobserve_core::mcp_oauth::check(&claims, org, now).await {
        Ok(Ok(caller)) => caller,
        Ok(Err(Refusal::McpDisabled)) => return Err(AuthError::McpDisabled),
        Ok(Err(refusal)) => return Err(mcp_refused(refusal.code())),
        Err(e) => {
            return Err(
                match openobserve_core::authz::unavailable::list_unavailable(&e) {
                    Some(outage) => AuthError::authz_unavailable(None, outage),
                    None => mcp_unavailable(e),
                },
            );
        }
    };
    if caller.access == ACCESS_READ
        && tool
            .as_deref()
            .is_some_and(|t| read_only_tool_method(t).is_none())
    {
        return Err(mcp_refused("write tool on a read-only connection"));
    }
    let result = AuthValidationResult {
        user_email: caller.email.clone(),
        user_role: Some(caller.role.clone()),
        is_internal_user: !caller.is_external,
        token_name: None,
        delegation: None,
        mcp: Some(caller),
        mobile: None,
    };
    // On `/mcp` the grant check already asked, and passed, this question for this member.
    if tool.is_none() && openobserve_core::mcp_oauth::grant_check_asked(org, auth_info) {
        return Ok(result);
    }
    permitted_with(result, auth_info, rbac).await
}

/// The tool MCP's loopback call names, signed for this org, method, path and credential;
/// `/mcp` signs only the tools the caller's MCP permission and connection reach.
#[cfg(feature = "enterprise")]
fn loopback_tool(
    req_data: &RequestData,
    path: &str,
    org: &str,
    token_org: &str,
    now_secs: i64,
) -> Result<String, AuthError> {
    use config::utils::mcp_marker;

    let method = req_data.method.as_str();
    let credential = req_data
        .headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let tool = req_data
        .headers
        .get(mcp_marker::HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|marker| mcp_marker::verify(marker, org, method, path, credential, now_secs))
        .ok_or_else(|| mcp_refused("no valid loopback marker"))?;
    if org != token_org {
        return Err(mcp_refused("token is for another org"));
    }
    match mcp_marker::tool_method(&tool) {
        Some(tool_method) if tool_method == method => Ok(tool),
        _ => Err(mcp_refused("not an MCP tool for this method")),
    }
}

async fn route_rbac(
    email: String,
    auth: AuthExtractor,
    role: UserRole,
    external: bool,
) -> Result<bool, AuthzUnavailable> {
    try_check_permissions(&email, auth, role, external).await
}

const fn v1(segments: &'static [Seg], methods: &'static [&'static str]) -> ScopeRoute {
    ScopeRoute {
        v2: false,
        segments,
        methods,
    }
}

const fn v2(segments: &'static [Seg], methods: &'static [&'static str]) -> ScopeRoute {
    ScopeRoute {
        v2: true,
        segments,
        methods,
    }
}

/// Slack and AutoResolve both off answer before the keys are derived, so stray `o2dt.` bearers
/// cost nothing.
#[cfg(any(feature = "enterprise", test))]
fn verified_claims(
    token: &str,
    slack_on: bool,
    autoresolve_on: impl Fn() -> bool,
    keys: impl FnOnce() -> anyhow::Result<Keys>,
    now_secs: i64,
    disabled_reason: impl Fn(&str) -> Option<DisabledReason>,
) -> Result<Claims, AuthError> {
    // The gate reads the licence and derives keys, so a Slack token never asks for it.
    let autoresolve_on = {
        let open = std::cell::OnceCell::new();
        move || *open.get_or_init(&autoresolve_on)
    };
    if !slack_on && !autoresolve_on() {
        return Err(unauthorized());
    }
    let keys = keys().map_err(|e| {
        log::debug!("delegated token refused: no signing key: {e}");
        unauthorized()
    })?;
    let claims = verify(&keys, token, now_secs).map_err(|e: DelegationError| {
        log::debug!("delegated token refused: {e}");
        unauthorized()
    })?;
    // A run token involves no Slack link, so it follows the AutoResolve gate instead of Slack's.
    if claims.scope == SCOPE_AUTORESOLVE {
        if !autoresolve_on() {
            log::debug!("delegated token refused: AutoResolve is off");
            return Err(unauthorized());
        }
    } else if !slack_on {
        return Err(unauthorized());
    } else if let Some(reason) = disabled_reason(&claims.org) {
        log::debug!("delegated token refused: Slack is off ({reason:?})");
        return Err(unauthorized());
    }
    if scope_routes(&claims.scope).is_none() {
        return Err(forbidden("unknown token scope"));
    }
    Ok(claims)
}

#[cfg(any(feature = "enterprise", test))]
fn check_route(
    path: &str,
    path_prefix: &str,
    method: &Method,
    claims: &Claims,
) -> Result<(), AuthError> {
    if path_prefix == PROXY_PREFIX {
        return Err(forbidden("proxy routes are not delegated"));
    }
    let routes = scope_routes(&claims.scope).ok_or_else(|| forbidden("unknown token scope"))?;
    let relative = relative_path(path);
    match path_org(relative) {
        None => Err(forbidden("route has no org")),
        Some(org) if org != claims.org => Err(forbidden("token is for another org")),
        Some(_) if !in_scope(routes, method, relative) => {
            Err(forbidden("route is outside the token scope"))
        }
        Some(_) => Ok(()),
    }
}

#[cfg(any(feature = "enterprise", test))]
fn scope_routes(scope: &str) -> Option<&'static [ScopeRoute]> {
    match scope {
        SCOPE_ASSISTANT => Some(ASSISTANT_SCOPE),
        SCOPE_SLACK_ACTION => Some(SLACK_ACTION_SCOPE),
        SCOPE_AUTORESOLVE => Some(AUTORESOLVE_SCOPE),
        _ => None,
    }
}

/// Already below `/api`; stripping `/api/` again would read an org named `api` as a prefix.
#[cfg(any(feature = "enterprise", test))]
fn relative_path(uri_path: &str) -> &str {
    uri_path.strip_prefix('/').unwrap_or(uri_path)
}

#[cfg(any(feature = "enterprise", test))]
fn path_org(relative: &str) -> Option<&str> {
    let columns: Vec<&str> = relative.split('/').collect();
    let (org, rest) = match columns.as_slice() {
        [V2_API_PREFIX, org, rest @ ..] => (*org, rest),
        [org, rest @ ..] => (*org, rest),
        [] => return None,
    };
    (!org.is_empty() && !rest.is_empty()).then_some(org)
}

fn in_scope(routes: &[ScopeRoute], method: &Method, path: &str) -> bool {
    if method == Method::DELETE {
        return false;
    }
    let (is_v2, rest) = match path
        .strip_prefix(V2_API_PREFIX)
        .and_then(|r| r.strip_prefix('/'))
    {
        Some(rest) => (true, rest),
        None => (false, path),
    };
    let columns: Vec<&str> = rest.split('/').collect();
    routes.iter().any(|route| {
        route.v2 == is_v2
            && route.methods.contains(&method.as_str())
            && segments_match(route.segments, &columns)
    })
}

fn segments_match(patterns: &[Seg], columns: &[&str]) -> bool {
    patterns.len() == columns.len()
        && patterns.iter().zip(columns).all(|(pat, col)| match pat {
            Lit(lit) => col == lit,
            Param => !col.is_empty(),
            Stream => !col.is_empty() && !RESERVED_STREAM_SLOTS.contains(col),
            Id(literals) => !col.is_empty() && !literals.contains(col),
        })
}

#[cfg(feature = "enterprise")]
fn signing_keys() -> anyhow::Result<Keys> {
    let auth = &config::get_config().auth;
    let master = o2_enterprise::enterprise::common::config::get_config()
        .encryption
        .master_key
        .clone();
    config::utils::delegation::effective_keys(
        &master,
        &auth.delegation_signing_key,
        &auth.delegation_signing_key_previous,
    )
}

#[cfg(feature = "enterprise")]
async fn link_facts(lid: &str, now: Instant) -> Result<LinkFacts, AuthError> {
    use o2_enterprise::enterprise::slack::store;

    if let Some(facts) = cached_link(lid, now) {
        return Ok(facts);
    }
    let load = async {
        let Some(link) = store::external_identity_links::get(lid).await? else {
            return Ok(LinkFacts::from_rows(None, None, HashSet::new(), now));
        };
        let installation = store::slack_installations::get(&link.installation_id).await?;
        let orgs = match &installation {
            Some(installation) => store::served_org_ids(installation).await?,
            None => HashSet::new(),
        };
        anyhow::Ok(LinkFacts::from_rows(Some(link), installation, orgs, now))
    };
    let facts = loaded_facts(load.await, lid)?;
    remember_link(lid, facts.clone());
    Ok(facts)
}

/// A failed read is 503, so the caller retries instead of reading it as a permission denial.
#[cfg(any(feature = "enterprise", test))]
fn loaded_facts(loaded: anyhow::Result<LinkFacts>, lid: &str) -> Result<LinkFacts, AuthError> {
    loaded.map_err(|e| {
        log::error!("delegated token: loading link {lid} failed: {e}");
        AuthError::Unavailable("Service Unavailable".to_string())
    })
}

/// A failed lookup is 503 as for a link; a missing run is 401 like an expired token.
#[cfg(any(feature = "enterprise", test))]
async fn admit_run<F, Fut>(claims: &Claims, lookup: F) -> Result<(), AuthError>
where
    F: FnOnce(String, String) -> Fut,
    Fut: Future<Output = anyhow::Result<Option<RunFacts>>>,
{
    let run = lookup(claims.org.clone(), claims.lid.clone())
        .await
        .map_err(|e| {
            log::error!("delegated token: loading run {} failed: {e}", claims.lid);
            AuthError::Unavailable("Service Unavailable".to_string())
        })?;
    let Some(run) = run else {
        log::debug!("delegated token refused: unknown run");
        return Err(unauthorized());
    };
    run.admit(claims)
}

#[cfg(feature = "enterprise")]
async fn autoresolve_run_facts(org: String, run_id: String) -> anyhow::Result<Option<RunFacts>> {
    let run = infra::table::autoresolve_runs::get(&org, &run_id).await?;
    Ok(run.map(|r| RunFacts {
        org: r.org,
        state: r.state,
        turn_identity: r.turn_identity,
    }))
}

#[cfg(feature = "enterprise")]
fn cached_link(lid: &str, now: Instant) -> Option<LinkFacts> {
    let cache = LINK_CACHE.lock().ok()?;
    cache.get(lid).filter(|f| f.is_fresh(now)).cloned()
}

#[cfg(feature = "enterprise")]
fn remember_link(lid: &str, facts: LinkFacts) {
    let Ok(mut cache) = LINK_CACHE.lock() else {
        return;
    };
    if cache.len() >= LINK_CACHE_MAX {
        let now = Instant::now();
        cache.retain(|_, f| f.is_fresh(now));
        if cache.len() >= LINK_CACHE_MAX {
            cache.clear();
        }
    }
    cache.insert(lid.to_string(), facts);
}

/// Writes `last_used_at` at most once a minute per link and node.
#[cfg(feature = "enterprise")]
async fn touch_if_due(lid: &str, now: i64) {
    let due = LINK_CACHE.lock().ok().is_some_and(|mut cache| {
        cache.get_mut(lid).is_some_and(|facts| {
            let due = touch_due(facts.last_used_at, now);
            if due {
                facts.last_used_at = now;
            }
            due
        })
    });
    if due
        && let Err(e) =
            o2_enterprise::enterprise::slack::store::external_identity_links::touch_last_used(
                lid, now,
            )
            .await
    {
        log::warn!("delegated token: touching link {lid} failed: {e}");
    }
}

#[cfg(any(feature = "enterprise", test))]
fn touch_due(last_used_at: i64, now: i64) -> bool {
    now - last_used_at >= TOUCH_INTERVAL_MICROS
}

#[cfg(any(feature = "enterprise", test))]
fn forbidden(reason: &str) -> AuthError {
    log::debug!("delegated token refused: {reason}");
    AuthError::Forbidden("Unauthorized Access".to_string())
}

#[cfg(any(feature = "enterprise", test))]
fn unauthorized() -> AuthError {
    AuthError::Unauthorized("Unauthorized Access".to_string())
}

/// Every MCP token refusal is the same 401; only the debug log says why.
#[cfg(feature = "enterprise")]
fn mcp_refused(reason: &str) -> AuthError {
    log::debug!("[MCP_OAUTH] token refused: {reason}");
    unauthorized()
}

/// A store or key failure is a 503, never a pass.
#[cfg(feature = "enterprise")]
fn mcp_unavailable(e: impl std::fmt::Display) -> AuthError {
    log::error!("[MCP_OAUTH] token check unavailable: {e}");
    AuthError::Unavailable("Service Unavailable".to_string())
}

#[cfg(test)]
mod tests {
    use base64::{Engine, prelude::BASE64_STANDARD};
    use config::{
        meta::slack::{InstallScope, OrgAccess, RevokedReason},
        utils::delegation::{TOKEN_VERSION, effective_keys, sign},
    };

    use super::*;

    const NOW_SECS: i64 = 1_791_937_000;
    const NOW: i64 = NOW_SECS * 1_000_000;

    fn claims(org: &str) -> Claims {
        Claims {
            v: TOKEN_VERSION,
            sub: "alice@acme.io".to_string(),
            org: org.to_string(),
            lid: "lnk_01".to_string(),
            scope: SCOPE_ASSISTANT.to_string(),
            iat: NOW_SECS - 60,
            exp: NOW_SECS + 3540,
            jti: "jti-0001".to_string(),
        }
    }

    fn keys() -> Keys {
        effective_keys(&BASE64_STANDARD.encode([7u8; 64]), "", "").unwrap()
    }

    fn token(claims: &Claims) -> String {
        sign(&keys(), claims)
    }

    fn status(result: Result<impl Sized, AuthError>) -> u16 {
        match result {
            Ok(_) => 200,
            Err(AuthError::Unauthorized(_)) => 401,
            Err(
                AuthError::Forbidden(_) | AuthError::RoleRefused { .. } | AuthError::McpDisabled,
            ) => 403,
            Err(AuthError::NotFound(_)) => 404,
            Err(AuthError::Locked { .. }) => 429,
            Err(AuthError::Unavailable(_) | AuthError::AuthzUnavailable { .. }) => 503,
        }
    }

    fn route(path: &str, prefix: &str, method: Method) -> u16 {
        status(check_route(path, prefix, &method, &claims("acme")))
    }

    fn slack_action(org: &str) -> Claims {
        Claims {
            scope: SCOPE_SLACK_ACTION.to_string(),
            ..claims(org)
        }
    }

    fn action_route(method: Method, path: &str) -> u16 {
        status(check_route(path, "/api/", &method, &slack_action("acme")))
    }

    fn link() -> ExternalIdentityLink {
        ExternalIdentityLink {
            id: "lnk_01".to_string(),
            provider: "slack".to_string(),
            installation_id: "I1".to_string(),
            external_user_id: "U1".to_string(),
            user_email: "alice@acme.io".to_string(),
            default_org_id: "acme".to_string(),
            ..Default::default()
        }
    }

    fn installation() -> SlackInstallation {
        SlackInstallation {
            id: "I1".to_string(),
            ..Default::default()
        }
    }

    fn admitted(
        link: Option<ExternalIdentityLink>,
        installation: Option<SlackInstallation>,
        orgs: &[&str],
        claims: &Claims,
    ) -> u16 {
        let orgs = orgs.iter().map(|o| o.to_string()).collect();
        status(LinkFacts::from_rows(link, installation, orgs, Instant::now()).admit(claims))
    }

    async fn autoresolve_admission(
        slack_on: bool,
        autoresolve_on: bool,
        claims: &Claims,
        run: Option<RunFacts>,
    ) -> u16 {
        let token = token(claims);
        let slack_disabled = |_: &str| Some(DisabledReason::Flag);
        match verified_claims(
            &token,
            slack_on,
            || autoresolve_on,
            || Ok(keys()),
            NOW_SECS,
            slack_disabled,
        ) {
            Ok(verified) => status(admit_run(&verified, |_, _| async move { Ok(run) }).await),
            Err(e) => status(Err::<(), _>(e)),
        }
    }

    #[test]
    fn refused_when_slack_disabled() {
        let token = token(&claims("acme"));
        assert_eq!(
            status(verified_claims(
                &token,
                true,
                || false,
                || Ok(keys()),
                NOW_SECS,
                |_| Some(DisabledReason::Flag)
            )),
            401
        );
        assert_eq!(
            status(verified_claims(
                &token,
                true,
                || panic!("the AutoResolve gate was read for a Slack token"),
                || Ok(keys()),
                NOW_SECS,
                |_| None
            )),
            200
        );
        for reason in [
            DisabledReason::Edition,
            DisabledReason::License,
            DisabledReason::Flag,
            DisabledReason::MasterKey,
            DisabledReason::SuperCluster,
        ] {
            // A new reason must join this list: the match stops compiling until it does.
            match reason {
                DisabledReason::Edition
                | DisabledReason::License
                | DisabledReason::Flag
                | DisabledReason::MasterKey
                | DisabledReason::SuperCluster => {}
            }
            assert_eq!(
                status(verified_claims(
                    &token,
                    true,
                    || false,
                    || Ok(keys()),
                    NOW_SECS,
                    |_| Some(reason)
                )),
                401,
                "{reason:?}"
            );
        }
        let no_key = verified_claims(
            &token,
            true,
            || false,
            || Err(anyhow::anyhow!("no master key")),
            NOW_SECS,
            |_| None,
        );
        assert_eq!(status(no_key), 401);
    }

    #[test]
    fn slack_off_refuses_before_reading_the_signing_keys() {
        let token = token(&claims("acme"));
        let refused = verified_claims(
            &token,
            false,
            || false,
            || panic!("signing keys were read with Slack off"),
            NOW_SECS,
            |_| None,
        );
        assert_eq!(status(refused), 401);
    }

    #[test]
    fn a_link_that_cannot_be_loaded_is_503_not_a_denial() {
        let failed = loaded_facts(Err(anyhow::anyhow!("database is down")), "lnk_01");
        assert_eq!(status(failed), 503);
        let facts = LinkFacts::from_rows(
            Some(link()),
            Some(installation()),
            HashSet::new(),
            Instant::now(),
        );
        assert_eq!(loaded_facts(Ok(facts.clone()), "lnk_01").ok(), Some(facts));
    }

    #[test]
    fn the_disabled_reason_is_asked_about_the_token_org() {
        let token = token(&claims("acme"));
        let only_other = |org: &str| (org != "other").then_some(DisabledReason::Flag);
        assert_eq!(
            status(verified_claims(
                &token,
                true,
                || false,
                || Ok(keys()),
                NOW_SECS,
                only_other
            )),
            401
        );
    }

    #[test]
    fn expired_altered_and_wrong_prefix_are_401() {
        let good = token(&claims("acme"));
        let expired = token(&Claims {
            exp: NOW_SECS,
            ..claims("acme")
        });
        let (head, mac) = good.rsplit_once('.').unwrap();
        let other_claims = token(&claims("other"));
        let (forged_head, _) = other_claims.rsplit_once('.').unwrap();
        for bad in [
            expired,
            format!("{forged_head}.{mac}"),
            format!("{head}.{}", &mac[1..]),
            good.replacen("o2dt.", "o2dx.", 1),
            good.replacen("o2dt.", "", 1),
            token(&Claims {
                v: 2,
                ..claims("acme")
            }),
        ] {
            assert_eq!(
                status(verified_claims(
                    &bad,
                    true,
                    || false,
                    || Ok(keys()),
                    NOW_SECS,
                    |_| None
                )),
                401,
                "{bad}"
            );
        }
    }

    #[test]
    fn an_unknown_scope_is_403() {
        let token = token(&Claims {
            scope: "admin".to_string(),
            ..claims("acme")
        });
        assert_eq!(
            status(verified_claims(
                &token,
                true,
                || false,
                || Ok(keys()),
                NOW_SECS,
                |_| None
            )),
            403
        );
    }

    #[test]
    fn a_slack_action_token_is_refused_on_chat_stream_and_every_unlisted_route() {
        let token = token(&slack_action("acme"));
        assert_eq!(
            status(verified_claims(
                &token,
                true,
                || false,
                || Ok(keys()),
                NOW_SECS,
                |_| None
            )),
            200
        );
        for (method, path) in [
            (Method::GET, "/v2/acme/alerts/a1"),
            (Method::GET, "/v2/acme/alerts/a1/acks"),
            (Method::GET, "/v2/acme/alerts/a1/groups"),
            (Method::POST, "/v2/acme/alerts/a1/ack"),
            (Method::POST, "/v2/acme/alerts/a1/unack"),
            (Method::POST, "/v2/acme/alerts/a1/mute"),
            (Method::POST, "/v2/acme/alerts/a1/mute/d1/extend"),
            (Method::POST, "/v2/acme/alerts/a1/mute/d1/cancel"),
            (Method::PATCH, "/v2/acme/alerts/incidents/i1/update"),
            (Method::POST, "/acme/oncall/responses/r1/resolve"),
            (Method::POST, "/acme/oncall/responses/r1/snooze"),
            (Method::POST, "/acme/oncall/responses/r1/acknowledge"),
            (Method::POST, "/acme/oncall/responses/r1/unacknowledge"),
            #[cfg(feature = "enterprise")]
            (Method::POST, "/v2/acme/autoresolve/runs/r1/approve"),
            #[cfg(feature = "enterprise")]
            (Method::POST, "/v2/acme/autoresolve/runs/r1/decline"),
            #[cfg(feature = "enterprise")]
            (Method::GET, "/acme/settings/autoobserve"),
            #[cfg(feature = "enterprise")]
            (Method::PUT, "/acme/settings/autoobserve"),
            #[cfg(feature = "enterprise")]
            (Method::POST, "/acme/settings/autoobserve/pause"),
            #[cfg(feature = "enterprise")]
            (Method::POST, "/acme/settings/autoobserve/resume"),
        ] {
            assert_eq!(action_route(method.clone(), path), 200, "{method} {path}");
        }
        for (method, path) in [
            (Method::POST, "/acme/settings"),
            (Method::GET, "/acme/settings"),
            (Method::POST, "/acme/settings/autoobserve"),
            (Method::PUT, "/other/settings/autoobserve"),
            (Method::POST, "/acme/ai/chat_stream"),
            (Method::POST, "/acme/ai/chat"),
            (Method::POST, "/acme/ai/confirm/s1"),
            (Method::GET, "/acme/mcp"),
            (Method::POST, "/acme/mcp"),
            (Method::POST, "/acme/_search"),
            (Method::GET, "/acme/streams"),
            (Method::POST, "/v2/acme/downtimes"),
            (Method::POST, "/v2/acme/downtimes/d1/cancel"),
            (Method::GET, "/acme/oncall/responses/r1"),
            (Method::POST, "/v2/acme/alerts/incidents/i1/events/comment"),
            (Method::GET, "/v2/acme/alerts/incidents/i1"),
            (Method::GET, "/v2/acme/alerts"),
            (Method::GET, "/v2/acme/alerts/history"),
            (Method::GET, "/v2/acme/alerts/incidents"),
            (Method::GET, "/v2/acme/alerts/tags"),
            (Method::GET, "/v2/acme/alerts/incidents/groups"),
            (Method::GET, "/v2/acme/alerts/a1/groups/transitions"),
            (Method::PUT, "/v2/acme/alerts/a1"),
            (Method::DELETE, "/v2/acme/alerts/a1"),
            (Method::DELETE, "/v2/acme/alerts/a1/mute/d1/cancel"),
            (Method::GET, "/v2/acme/alerts/a1/ack"),
            (Method::PATCH, "/v2/acme/alerts/a1/enable"),
            (Method::POST, "/v2/acme/alerts/a1/trigger"),
            (Method::POST, "/v2/other/alerts/a1/ack"),
            (Method::POST, "/acme/alerts/a1/ack"),
        ] {
            assert_eq!(action_route(method.clone(), path), 403, "{method} {path}");
        }
        assert_eq!(
            status(check_route(
                "/proxy/acme/v2/acme/alerts/a1/ack",
                "/proxy/",
                &Method::POST,
                &slack_action("acme")
            )),
            403
        );
    }

    #[test]
    fn an_assistant_token_is_refused_on_ack_and_a_slack_action_token_is_not() {
        for path in [
            "/v2/acme/alerts/a1/ack",
            "/v2/acme/alerts/a1/unack",
            "/v2/acme/alerts/a1/mute",
            "/v2/acme/alerts/a1/mute/d1/extend",
            "/v2/acme/alerts/a1/mute/d1/cancel",
        ] {
            assert_eq!(route(path, "/api/", Method::POST), 403, "assistant {path}");
            assert_eq!(action_route(Method::POST, path), 200, "slack_action {path}");
        }
    }

    #[test]
    fn path_org_must_match() {
        assert_eq!(route("/acme/_search", "/api/", Method::POST), 200);
        assert_eq!(route("/other/_search", "/api/", Method::POST), 403);
        assert_eq!(route("/v2/other/downtimes", "/api/", Method::POST), 403);
        assert_eq!(route("/acmeX/streams", "/api/", Method::GET), 403);
    }

    #[test]
    fn an_org_named_api_cannot_shift_the_path_org() {
        let kv = claims("kv");
        for path in ["/api/kv/_search", "/api/v2/kv/downtimes"] {
            assert_eq!(
                status(check_route(path, "/api/", &Method::POST, &kv)),
                403,
                "{path} is org `api` below `/api`"
            );
        }
        assert_eq!(
            status(check_route("/kv/_search", "/api/", &Method::POST, &kv)),
            200
        );
    }

    #[test]
    fn path_org_comes_from_the_first_segment_or_the_second_after_v2() {
        assert_eq!(path_org("acme/streams"), Some("acme"));
        assert_eq!(path_org("v2/acme/downtimes"), Some("acme"));
        assert_eq!(path_org("acme"), None);
        assert_eq!(path_org("v2/acme"), None);
        assert_eq!(path_org("organizations"), None);
        assert_eq!(path_org(""), None);
        assert_eq!(path_org("/streams"), None);
        assert_eq!(route("/v2/acme/downtimes", "/api/", Method::POST), 200);
    }

    #[test]
    fn the_path_is_read_as_the_nested_router_passes_it() {
        assert_eq!(relative_path("/acme/streams"), "acme/streams");
        assert_eq!(relative_path("/api/acme/streams"), "api/acme/streams");
        assert_eq!(route("/acme/streams", "/api/", Method::GET), 200);
        assert_eq!(route("/other/streams", "/api/", Method::GET), 403);
    }

    #[test]
    fn org_less_and_proxy_routes_are_refused() {
        for path in ["/organizations", "/license", "/acme", "/invites", "/"] {
            assert_eq!(route(path, "/api/", Method::GET), 403, "{path}");
        }
        assert_eq!(
            route("/proxy/acme/https://example.com/x", "/proxy/", Method::GET),
            403
        );
        assert_eq!(route("/proxy/acme/_search", "/proxy/", Method::POST), 403);
    }

    #[test]
    fn assistant_scope_allows_the_listed_routes() {
        for (method, path) in [
            (Method::POST, "acme/_search"),
            (Method::GET, "acme/logs/_values"),
            (Method::GET, "acme/logs/_around"),
            (Method::POST, "acme/logs/_around"),
            (Method::GET, "acme/prometheus/api/v1/query"),
            (Method::POST, "acme/prometheus/api/v1/query_range"),
            (Method::GET, "acme/streams"),
            (Method::GET, "acme/streams/logs/schema"),
            (Method::GET, "acme/functions"),
            (Method::GET, "acme/dashboards/d1"),
            (Method::GET, "v2/acme/folders/dashboards/f1"),
            (Method::GET, "v2/acme/alerts"),
            (Method::GET, "v2/acme/alerts/a1"),
            (Method::GET, "v2/acme/alerts/incidents/i1"),
            (Method::PATCH, "v2/acme/alerts/incidents/i1/update"),
            (Method::POST, "v2/acme/alerts/incidents/i1/events/comment"),
            (Method::GET, "acme/logs/traces/latest"),
            (Method::GET, "acme/logs/traces/t1/details"),
            (Method::GET, "acme/oncall/teams/t1/on-call"),
            (Method::POST, "acme/oncall/responses/r1/acknowledge"),
            (Method::POST, "acme/oncall/responses/r1/snooze"),
            (Method::POST, "acme/oncall/responses/r1/unsnooze"),
            (Method::POST, "acme/oncall/responses/r1/resolve"),
            (Method::POST, "acme/ai/chat_stream"),
            (Method::POST, "acme/ai/confirm/s1"),
            (Method::POST, "acme/ai/chats/s1/cancel"),
            (Method::GET, "acme/mcp"),
            (Method::POST, "acme/mcp"),
            (Method::POST, "v2/acme/downtimes"),
            (Method::POST, "v2/acme/downtimes/d1/cancel"),
        ] {
            assert!(in_assistant_scope(&method, path), "{method} {path}");
        }
    }

    #[test]
    fn assistant_scope_refuses_everything_else() {
        for (method, path) in [
            (Method::DELETE, "acme/mcp"),
            (Method::DELETE, "acme/streams/logs"),
            (Method::DELETE, "v2/acme/alerts/a1"),
            (Method::DELETE, "acme/dashboards/d1"),
            (Method::GET, "acme/alerts/destinations"),
            (Method::GET, "acme/alerts/destinations/slack"),
            (Method::GET, "acme/alerts/templates"),
            (Method::GET, "acme/alerts/a1"),
            (Method::GET, "v2/acme/streams"),
            (Method::GET, "acme/users"),
            (Method::GET, "acme/users/bob@acme.io"),
            (Method::GET, "acme/service_accounts"),
            (Method::GET, "acme/roles"),
            (Method::GET, "acme/groups"),
            (Method::GET, "acme/passcode"),
            (Method::GET, "acme/cipher_keys"),
            (Method::GET, "acme/settings"),
            (Method::GET, "acme/ai/shares"),
            (Method::GET, "acme/ai/chats"),
            (Method::GET, "acme/slack/installations"),
            (Method::POST, "acme/slack/links"),
            (Method::GET, "acme/oncall/contacts/bob@acme.io"),
            (Method::GET, "acme/oncall/routing/config"),
            (Method::GET, "organizations"),
            (Method::GET, "license"),
            (Method::POST, "acme/streams/logs"),
            (Method::PUT, "v2/acme/alerts/a1"),
            (Method::POST, "v2/acme/alerts"),
            (Method::GET, "acme/streams/"),
            (Method::GET, "acme//_values"),
            (Method::HEAD, "acme/streams"),
            (Method::POST, "acme/streams/_around"),
            (Method::POST, "acme/kv/_around"),
            (Method::GET, "acme/users/_values"),
            (Method::GET, "acme/roles/traces/r1/details"),
        ] {
            assert!(!in_assistant_scope(&method, path), "{method} {path}");
        }
    }

    #[test]
    fn each_link_refusal_is_403() {
        let acme = claims("acme");
        assert_eq!(
            admitted(Some(link()), Some(installation()), &["acme"], &acme),
            200
        );
        assert_eq!(admitted(None, None, &[], &acme), 403, "unknown link");
        let revoked_link = ExternalIdentityLink {
            revoked_at: Some(NOW - 1),
            revoked_reason: Some(RevokedReason::Unlinked),
            ..link()
        };
        assert_eq!(
            admitted(Some(revoked_link), Some(installation()), &["acme"], &acme),
            403
        );
        let revoked_installation = SlackInstallation {
            revoked_at: Some(NOW - 1),
            ..installation()
        };
        assert_eq!(
            admitted(Some(link()), Some(revoked_installation), &["acme"], &acme),
            403
        );
        assert_eq!(
            admitted(Some(link()), None, &["acme"], &acme),
            403,
            "installation gone"
        );
        assert_eq!(
            admitted(Some(link()), Some(installation()), &["other"], &acme),
            403,
            "unconnected org"
        );
        let bob = Claims {
            sub: "bob@acme.io".to_string(),
            ..claims("acme")
        };
        assert_eq!(
            admitted(Some(link()), Some(installation()), &["acme"], &bob),
            403,
            "sub is not the linked user"
        );
    }

    #[test]
    fn an_org_served_under_all_is_admitted_and_a_removed_org_is_refused() {
        let created_later = claims("created-later");
        let instance = SlackInstallation {
            scope: InstallScope::Instance,
            org_access: OrgAccess::All,
            ..installation()
        };
        assert_eq!(
            admitted(
                Some(link()),
                Some(instance.clone()),
                &["_meta", "acme", "created-later"],
                &created_later
            ),
            200
        );
        let listed = SlackInstallation {
            org_access: OrgAccess::Listed,
            ..instance
        };
        assert_eq!(
            admitted(
                Some(link()),
                Some(listed),
                &["_meta", "acme"],
                &created_later
            ),
            403,
            "removed from access"
        );
    }

    #[test]
    fn link_facts_live_30_seconds_and_touches_wait_a_minute() {
        let loaded = Instant::now();
        let facts =
            LinkFacts::from_rows(Some(link()), Some(installation()), HashSet::new(), loaded);
        assert!(facts.is_fresh(loaded));
        assert!(facts.is_fresh(loaded + LINK_CACHE_TTL - Duration::from_nanos(1)));
        assert!(!facts.is_fresh(loaded + LINK_CACHE_TTL));
        assert!(!touch_due(NOW, NOW + 59_999_999));
        assert!(touch_due(NOW, NOW + 60_000_000));
    }

    #[tokio::test]
    async fn autoresolve_token_is_admitted_only_for_its_live_run() {
        let run = |org: &str, state: &str, identity: &str| {
            Some(RunFacts {
                org: org.to_string(),
                state: state.to_string(),
                turn_identity: identity.to_string(),
            })
        };
        let autoresolve = Claims {
            scope: SCOPE_AUTORESOLVE.to_string(),
            lid: "run_01".to_string(),
            ..claims("acme")
        };
        let assistant = claims("acme");
        let live = run("acme", "investigating", "alice@acme.io");
        #[rustfmt::skip]
        let rows = [
            ("live run, Slack disabled", false, true, &autoresolve, live.clone(), 200),
            ("run ended", false, true, &autoresolve, run("acme", "worked", "alice@acme.io"), 401),
            ("waiting for approval", false, true, &autoresolve, run("acme", "waiting_approval", "alice@acme.io"), 401),
            ("run of another org", false, true, &autoresolve, run("other", "investigating", "alice@acme.io"), 401),
            ("sub is not the turn identity", false, true, &autoresolve, run("acme", "investigating", "bob@acme.io"), 401),
            ("unknown run", false, true, &autoresolve, None, 401),
            ("AutoResolve off", true, false, &autoresolve, live.clone(), 401),
            ("Slack scope still needs Slack", false, true, &assistant, live.clone(), 401),
        ];
        for (name, slack_on, autoresolve_on, claims, run, want) in rows {
            assert_eq!(
                autoresolve_admission(slack_on, autoresolve_on, claims, run).await,
                want,
                "{name}"
            );
        }
        let failed = admit_run(&autoresolve, |_, _| async {
            Err(anyhow::anyhow!("database is down"))
        });
        assert_eq!(status(failed.await), 503);
    }

    #[tokio::test]
    async fn a_route_check_outage_is_a_503_and_only_a_deny_is_refused() {
        let caller = || AuthValidationResult {
            user_email: "alice@acme.io".to_string(),
            user_role: Some(UserRole::Editor),
            is_internal_user: true,
            token_name: None,
            delegation: None,
            mcp: None,
            mobile: None,
        };
        let route = AuthExtractor {
            bypass_check: false,
            ..AuthExtractor::bypass(String::new(), String::new())
        };
        let outage = AuthzUnavailable::from(
            openobserve_core::authz::unavailable::UnavailableReason::Timeout,
        );
        let answers = [(Ok(true), 200), (Ok(false), 403), (Err(outage), 503)];
        for (answer, want) in answers {
            let rbac = move |_, _, _, _| async move { answer };
            let result = permitted_with(caller(), &route, rbac).await;
            if want == 503 {
                assert!(matches!(result, Err(AuthError::AuthzUnavailable { .. })));
            }
            assert_eq!(status(result), want, "{answer:?}");
        }
        let bypass = AuthExtractor::bypass(String::new(), String::new());
        let never = |_, _, _, _| async { Err::<bool, _>(outage) };
        assert_eq!(status(permitted_with(caller(), &bypass, never).await), 200);
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn the_oss_build_refuses_every_delegated_token() {
        let token = token(&claims("default"));
        let result =
            validate_delegated(&token, "/api/default/streams", "/api/", &Method::GET).await;
        assert_eq!(status(result), 401);
    }

    /// A5-R8: a role refusal of an `o2m.` result carries the session the token resolved to.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_refused_mobile_result_names_its_caller() {
        const CHILD: &str = "O2_MOBILE_ROLE_REFUSED_CHILD";
        // The OpenFGA switch is read once per process, so only a child can turn it on.
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "auth::delegation::tests::a_refused_mobile_result_names_its_caller",
                    "--test-threads=1",
                ])
                .env(CHILD, "1")
                .env("O2_OPENFGA_ENABLED", "true")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let caller = super::super::mobile::MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        let result = AuthValidationResult {
            user_email: "ana@example.com".into(),
            user_role: Some(config::meta::user::UserRole::Viewer),
            is_internal_user: true,
            token_name: None,
            delegation: None,
            mcp: None,
            mobile: Some(super::super::mobile::MobileAuth {
                caller: caller.clone(),
                device_public_key: "k1".into(),
                access_token: "o2m.token".into(),
                prev_pending: false,
            }),
        };
        // An unmapped route is denied before OpenFGA is asked, so no server is needed.
        let auth = AuthExtractor {
            auth: String::new(),
            method: "POST".into(),
            o2_type: String::new(),
            org_id: "acme".into(),
            bypass_check: false,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        match runtime.block_on(authorize(result, &auth)) {
            Err(AuthError::RoleRefused { mobile, .. }) => assert_eq!(mobile, Some(caller)),
            Err(other) => panic!("expected a role refusal, got {other}"),
            Ok(_) => panic!("an unmapped route was allowed"),
        }
    }
}
