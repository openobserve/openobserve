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

//! Where a metric is used: a scan of an org's dashboards, alerts, SLOs and pipelines.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{Arc, LazyLock},
};

use config::meta::{
    alerts::{
        QueryType,
        alert::{Alert, ListAlertsParams},
    },
    dashboards::{Dashboard, ListDashboardsParams},
    folder::Folder,
    pipeline::{Pipeline, components::PipelineSource},
    slo::{CountSource, QueryLanguage, SliConfig, Slo},
    sql::resolve_stream_names_with_type,
    stream::StreamType,
};
use dashmap::DashMap;
#[cfg(feature = "enterprise")]
use futures::{StreamExt, TryStreamExt};
use promql::{ast::visitor::walk_expr, utils::metric_name};
use promql_parser::{parser::Expr, util::ExprVisitor};
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use crate::authz::unavailable::AuthzUnavailable;
use crate::{
    alerts::alert::is_alert_permitted,
    dashboards::{is_dashboard_permitted, prom_variables::PromVariableQuery},
    pipeline::is_user_pipeline_visible,
};

/// Stands in for a template token in a range, where only a duration parses.
const RANGE_PLACEHOLDER: &str = "1m";
const VALUE_PLACEHOLDER: &str = "__o2_var__";
const SCALAR_PLACEHOLDER: &str = "1";
/// Bounds the OpenFGA calls one request has outstanding, since an org can hold many folders.
#[cfg(feature = "enterprise")]
const FOLDER_CHECKS_IN_FLIGHT: usize = 16;

/// One scan per org at a time, since each loads and re-parses every query in the org.
static SCANS: LazyLock<DashMap<String, Arc<Semaphore>>> = LazyLock::new(DashMap::new);

/// How an object was matched when no query referencing the metric could be parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    Text,
}

/// A dashboard with a panel query or variable that reads the metric.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct DashboardUsage {
    pub id: String,
    pub title: String,
    pub folder_id: String,
    /// `text` when only an unparseable query names the metric; absent for a parsed match.
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    pub match_kind: Option<MatchKind>,
}

/// An alert whose query reads the metric.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct AlertUsage {
    pub id: String,
    pub name: String,
    pub folder_id: String,
    /// `text` when only an unparseable query names the metric; absent for a parsed match.
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    pub match_kind: Option<MatchKind>,
}

/// An SLO or scheduled pipeline whose query reads the metric.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct ObjectUsage {
    pub id: String,
    pub name: String,
    /// `text` when only an unparseable query names the metric; absent for a parsed match.
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    pub match_kind: Option<MatchKind>,
}

/// The objects that use a metric, and how many unparseable queries name it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, ToSchema)]
pub struct MetricUsage {
    pub dashboards: Vec<DashboardUsage>,
    pub alerts: Vec<AlertUsage>,
    pub slos: Vec<ObjectUsage>,
    pub pipelines: Vec<ObjectUsage>,
    /// Queries that name the metric but could not be parsed, so matched only as text.
    pub unparsed: usize,
}

/// How many objects of each kind read one metric, counted as `MetricUsage` lists them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct UsageCounts {
    pub dashboards: usize,
    pub alerts: usize,
    pub slos: usize,
    pub pipelines: usize,
}

/// Usage counts for each current metric stream that visible objects read; other names are dropped.
#[derive(Debug, Clone, Default, PartialEq, Serialize, ToSchema)]
pub struct OrgMetricUsage {
    pub metrics: HashMap<String, UsageCounts>,
}

/// A query a saved object runs, with PromQL template tokens swapped so the text parses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SavedObjectQuery {
    Sql {
        sql: String,
        default_type: String,
    },
    PromQl(String),
    /// A builder query or a declared stream; `None` fields means they could not be read.
    Stream {
        stream_type: String,
        stream: String,
        fields: Option<Vec<String>>,
    },
}

/// One saved object and every query it runs, for a scan made without a caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectQueries {
    pub kind: &'static str,
    pub id: String,
    pub name: String,
    pub folder_id: String,
    pub queries: Vec<SavedObjectQuery>,
}

impl ObjectQueries {
    fn new(kind: &'static str, id: &str, name: &str, folder_id: &str, queries: &[Query]) -> Self {
        Self {
            kind,
            id: id.to_string(),
            name: name.to_string(),
            folder_id: folder_id.to_string(),
            queries: queries.iter().map(|query| query.saved()).collect(),
        }
    }
}

#[derive(Default)]
struct UsageSources {
    dashboards: Vec<(Folder, Dashboard)>,
    alerts: Vec<(Folder, Alert)>,
    slos: Vec<Slo>,
    pipelines: Vec<Pipeline>,
}

impl UsageSources {
    fn dashboard_folders(&self) -> HashSet<String> {
        self.dashboards
            .iter()
            .map(|(folder, _)| folder.folder_id.clone())
            .collect()
    }

    /// SLOs live in alert folders.
    fn alert_folders(&self) -> HashSet<String> {
        self.alerts
            .iter()
            .map(|(folder, _)| folder.folder_id.clone())
            .chain(self.slos.iter().map(|slo| slo.folder_id.clone()))
            .collect()
    }
}

/// A folder as the list endpoints see it: `list` gates it, `get` admits all it holds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct FolderAccess {
    list: bool,
    get: bool,
}

/// What the caller may list, gathered once per request; `None` grants mean no per-object filter.
#[derive(Debug, Default)]
struct Access {
    dashboard_folders: HashMap<String, FolderAccess>,
    alert_folders: HashMap<String, FolderAccess>,
    dashboards: Option<Vec<String>>,
    alerts: Option<Vec<String>>,
    pipelines_listable: bool,
    pipelines: Option<Vec<String>>,
}

impl Access {
    fn dashboard_folder(&self, folder_id: &str) -> FolderAccess {
        self.dashboard_folders
            .get(folder_id)
            .copied()
            .unwrap_or_default()
    }

    fn alert_folder(&self, folder_id: &str) -> FolderAccess {
        self.alert_folders
            .get(folder_id)
            .copied()
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Match,
    NoMatch,
    Unparsed { text: bool },
}

#[derive(Debug, Default)]
struct Hits {
    parsed: bool,
    text: bool,
    unparsed: usize,
}

impl Hits {
    fn add(&mut self, outcome: Outcome) {
        match outcome {
            Outcome::Match => self.parsed = true,
            Outcome::NoMatch => {}
            Outcome::Unparsed { text: true } => {
                self.unparsed += 1;
                self.text = true;
            }
            Outcome::Unparsed { text: false } => {}
        }
    }

    /// `None` when the object is not listed; otherwise how it is listed.
    fn listing(&self) -> Option<Option<MatchKind>> {
        if self.parsed {
            Some(None)
        } else if self.text {
            Some(Some(MatchKind::Text))
        } else {
            None
        }
    }
}

/// Collects the exact metric names a query selects; selectors without one are skipped.
#[derive(Default)]
struct SelectedNames(HashSet<String>);

impl ExprVisitor for SelectedNames {
    type Error = &'static str;

    fn pre_visit(&mut self, expr: &Expr) -> Result<bool, Self::Error> {
        let selector = match expr {
            Expr::VectorSelector(selector) => selector,
            Expr::MatrixSelector(matrix) => &matrix.vs,
            _ => return Ok(true),
        };
        if let Some(name) = metric_name(selector) {
            self.0.insert(name);
        }
        Ok(true)
    }
}

/// One query an object runs, as the scan reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Query<'a> {
    PromQl(&'a str),
    /// A `label_values` variable: the selector, and the label whose values it lists.
    LabelValues {
        selector: &'a str,
        label: &'a str,
    },
    Sql {
        sql: &'a str,
        default_type: &'a str,
    },
    Stream {
        stream_type: &'a str,
        stream: &'a str,
        /// The builder settings that name its fields; `None` when they are not known.
        fields: Option<&'a Value>,
    },
}

impl Query<'_> {
    fn outcome(&self, metric: &str) -> Outcome {
        match *self {
            Query::PromQl(query)
            | Query::LabelValues {
                selector: query, ..
            } => promql_outcome(metric, Some(query)),
            Query::Sql { sql, default_type } => sql_outcome(metric, sql, default_type),
            Query::Stream {
                stream_type,
                stream,
                ..
            } => outcome_of(stream_type == "metrics" && stream == metric),
        }
    }

    fn saved(self) -> SavedObjectQuery {
        match self {
            Query::PromQl(query) => SavedObjectQuery::PromQl(parseable_promql(query)),
            // Listing a label's values is grouping the series by that label.
            Query::LabelValues { selector, label } => SavedObjectQuery::PromQl(format!(
                "group by ({label}) ({})",
                parseable_promql(selector)
            )),
            Query::Sql { sql, default_type } => SavedObjectQuery::Sql {
                sql: sql.to_string(),
                default_type: default_type.to_string(),
            },
            Query::Stream {
                stream_type,
                stream,
                fields,
            } => SavedObjectQuery::Stream {
                stream_type: stream_type.to_string(),
                stream: stream.to_string(),
                fields: fields.and_then(builder_fields),
            },
        }
    }

    /// Adds every metric `outcome` would list this query under.
    fn add_names(&self, names: &mut HashSet<String>) {
        match *self {
            Query::PromQl(query)
            | Query::LabelValues {
                selector: query, ..
            } => {
                let query = query.trim();
                if query.is_empty() {
                    return;
                }
                match selected_names(query) {
                    Some(selected) => names.extend(selected),
                    None => add_identifiers(query, names),
                }
            }
            Query::Sql { sql, default_type } => match resolve_stream_names_with_type(sql) {
                Ok(tables) => names.extend(
                    tables
                        .iter()
                        .filter(|table| table.schema().unwrap_or(default_type) == "metrics")
                        .map(|table| table.table().to_string()),
                ),
                Err(_) => add_identifiers(sql, names),
            },
            Query::Stream {
                stream_type,
                stream,
                ..
            } => {
                if stream_type == "metrics" && !stream.is_empty() {
                    names.insert(stream.to_string());
                }
            }
        }
    }
}

/// Scans everything in `org_id` that `user_id` can list for queries that use `metric`.
pub async fn metric_usage(
    org_id: &str,
    user_id: &str,
    metric: &str,
) -> Result<MetricUsage, anyhow::Error> {
    let (_permit, sources) = visible_sources(org_id, user_id).await?;
    Ok(scan(metric, sources))
}

/// Counts, for every metric any visible object reads, the objects of each kind that read it.
pub async fn org_metric_usage(
    org_id: &str,
    user_id: &str,
) -> Result<OrgMetricUsage, anyhow::Error> {
    let (_permit, sources) = visible_sources(org_id, user_id).await?;
    let streams: HashSet<String> =
        crate::db::schema::list_streams_from_cache(org_id, StreamType::Metrics)
            .await
            .into_iter()
            .collect();
    Ok(OrgMetricUsage {
        metrics: known_metrics(count_usage(&sources), &streams),
    })
}

/// Every dashboard, alert, SLO and pipeline of `org_id` with its queries, whoever can see it.
pub async fn org_object_queries(org_id: &str) -> Result<Vec<ObjectQueries>, anyhow::Error> {
    let (_permit, sources) = load_sources(org_id).await?;
    Ok(object_queries(&sources))
}

/// The objects of `org_id` that `user_id` can list, by kind and id.
pub async fn listable_objects(
    org_id: &str,
    user_id: &str,
) -> Result<HashSet<(&'static str, String)>, anyhow::Error> {
    let (_permit, sources) = visible_sources(org_id, user_id).await?;
    Ok(object_queries(&sources)
        .into_iter()
        .map(|object| (object.kind, object.id))
        .collect())
}

/// Loads what `user_id` can list in `org_id`; the permit is held until the caller's scan ends.
async fn visible_sources(
    org_id: &str,
    user_id: &str,
) -> Result<(OwnedSemaphorePermit, UsageSources), anyhow::Error> {
    let (permit, sources) = load_sources(org_id).await?;
    let access = load_access(org_id, user_id, &sources).await?;
    Ok((permit, visible(org_id, sources, &access)))
}

/// One load per org at a time; the permit is held until the caller's scan ends.
async fn load_sources(org_id: &str) -> Result<(OwnedSemaphorePermit, UsageSources), anyhow::Error> {
    let scans = Arc::clone(
        &SCANS
            .entry(org_id.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(1))),
    );
    let permit = scans.acquire_owned().await?;
    let conn = infra::db::get_orm_client_ro().await;
    let sources = UsageSources {
        dashboards: infra::table::dashboards::list_skipping_invalid(ListDashboardsParams::new(
            org_id,
        ))
        .await?,
        alerts: db::alerts::alert::list_with_folders(conn, ListAlertsParams::new(org_id)).await?,
        slos: infra::table::slos::list(conn, org_id, None).await?,
        pipelines: crate::pipeline::db::list_by_org(org_id).await?,
    };
    Ok((permit, sources))
}

/// Everything is visible without fine-grained permissions, as in the OSS list endpoints.
#[cfg(not(feature = "enterprise"))]
async fn load_access(
    _org_id: &str,
    _user_id: &str,
    sources: &UsageSources,
) -> Result<Access, anyhow::Error> {
    let open = |folders: HashSet<String>| {
        folders
            .into_iter()
            .map(|folder| {
                (
                    folder,
                    FolderAccess {
                        list: true,
                        get: true,
                    },
                )
            })
            .collect()
    };
    Ok(Access {
        dashboard_folders: open(sources.dashboard_folders()),
        alert_folders: open(sources.alert_folders()),
        dashboards: None,
        alerts: None,
        pipelines_listable: true,
        pipelines: None,
    })
}

/// The checks the list endpoints make: the route's LIST, then their per-object filters.
#[cfg(feature = "enterprise")]
async fn load_access(
    org_id: &str,
    user_id: &str,
    sources: &UsageSources,
) -> Result<Access, anyhow::Error> {
    use o2_openfga::meta::mapping::OFGA_MODELS;

    let role = match db::user::get(Some(org_id), user_id).await {
        Ok(Some(user)) => user.role,
        _ => anyhow::bail!("user {user_id} not found in {org_id}"),
    };
    let model = |name: &str| OFGA_MODELS.get(name).map_or("", |m| m.key).to_string();
    let role = &role;
    let dashboard_folders = folder_access(
        org_id,
        user_id,
        role,
        &[org_id, "dashboards"],
        &model("folders"),
        sources.dashboard_folders(),
    )
    .await?;
    let alert_folders = folder_access(
        org_id,
        user_id,
        role,
        &["v2", org_id, "alerts"],
        &model("alert_folders"),
        sources.alert_folders(),
    )
    .await?;
    let individual = |permission: &'static str, object_type: String| async move {
        crate::authz::list_objects_for_user(org_id, user_id, permission, &object_type).await
    };
    let alerts = if o2_openfga::config::get_config().list_only_permitted {
        individual("GET_INDIVIDUAL_FROM_ROLE", model("alerts")).await?
    } else {
        None
    };
    Ok(Access {
        dashboard_folders,
        alert_folders,
        dashboards: individual("GET_INDIVIDUAL_FROM_ROLE", "dashboard".to_string()).await?,
        alerts,
        pipelines_listable: route_allows(org_id, user_id, role, &[org_id, "pipelines"], "").await?,
        pipelines: individual("GET", model("pipelines")).await?,
    })
}

/// An outage on any folder fails the whole answer instead of hiding the folder.
#[cfg(feature = "enterprise")]
async fn folder_access(
    org_id: &str,
    user_id: &str,
    role: &config::meta::user::UserRole,
    route: &[&str],
    folder_type: &str,
    folders: HashSet<String>,
) -> Result<HashMap<String, FolderAccess>, AuthzUnavailable> {
    futures::stream::iter(folders)
        .map(|folder| async move {
            let list = route_allows(org_id, user_id, role, route, &folder).await?;
            let get = list && folder_get(org_id, user_id, role, folder_type, &folder).await?;
            Ok((folder, FolderAccess { list, get }))
        })
        .buffer_unordered(FOLDER_CHECKS_IN_FLIGHT)
        .try_collect()
        .await
}

/// The LIST check the auth middleware makes for a GET on `path`.
#[cfg(feature = "enterprise")]
async fn route_allows(
    org_id: &str,
    user_id: &str,
    role: &config::meta::user::UserRole,
    path: &[&str],
    folder: &str,
) -> Result<bool, AuthzUnavailable> {
    let Some(route) =
        o2_openfga::meta::route_permissions::resolve_permission(path, "GET", org_id, folder, None)
    else {
        return Ok(false);
    };
    crate::authz::try_check_permissions(
        user_id,
        crate::auth::AuthExtractor {
            auth: String::new(),
            method: route.method,
            o2_type: route.o2_type,
            org_id: route.org_id,
            bypass_check: route.bypass_check,
            parent_id: route.parent_id,
            use_all_org: route.use_all_org,
            use_self_context: route.use_self_context,
            use_self_parent: route.use_self_parent,
            feature: None,
        },
        role.clone(),
        false,
    )
    .await
}

/// The folder GET check the dashboard and alert list filters make.
#[cfg(feature = "enterprise")]
async fn folder_get(
    org_id: &str,
    user_id: &str,
    role: &config::meta::user::UserRole,
    folder_type: &str,
    folder: &str,
) -> Result<bool, AuthzUnavailable> {
    crate::authz::try_check_permissions(
        user_id,
        crate::auth::AuthExtractor {
            auth: String::new(),
            method: "GET".to_string(),
            o2_type: format!("{folder_type}:{folder}"),
            org_id: org_id.to_string(),
            bypass_check: false,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: true,
            feature: None,
        },
        role.clone(),
        false,
    )
    .await
}

/// Keeps what `access` lets the caller list.
fn visible(org_id: &str, sources: UsageSources, access: &Access) -> UsageSources {
    let alls = format!("alert:_all_{org_id}");
    UsageSources {
        dashboards: sources
            .dashboards
            .into_iter()
            .filter(|(folder, dashboard)| {
                let folder_access = access.dashboard_folder(&folder.folder_id);
                folder_access.list
                    && (folder_access.get
                        || is_dashboard_permitted(
                            org_id,
                            folder,
                            dashboard,
                            access.dashboards.as_deref(),
                        ))
            })
            .collect(),
        alerts: sources
            .alerts
            .into_iter()
            .filter(|(folder, alert)| {
                let folder_access = access.alert_folder(&folder.folder_id);
                folder_access.list
                    && (folder_access.get
                        || access.alerts.as_ref().is_none_or(|permitted| {
                            permitted.contains(&alls)
                                || is_alert_permitted(folder, alert, permitted)
                        }))
            })
            .collect(),
        slos: sources
            .slos
            .into_iter()
            .filter(|slo| {
                // an SLO is authorized as an alert, so it passes the same folder and grant gate
                let folder_access = access.alert_folder(&slo.folder_id);
                folder_access.list
                    && (folder_access.get
                        || access.alerts.as_ref().is_none_or(|permitted| {
                            permitted.contains(&alls)
                                || permitted
                                    .contains(&format!("alert:{}/{}", slo.folder_id, slo.id))
                                || permitted.contains(&format!("alert:{}", slo.id))
                        }))
            })
            .collect(),
        pipelines: sources
            .pipelines
            .into_iter()
            .filter(|pipeline| {
                access.pipelines_listable
                    && is_user_pipeline_visible(pipeline, org_id, access.pipelines.as_ref())
            })
            .collect(),
    }
}

fn scan(metric: &str, sources: UsageSources) -> MetricUsage {
    let mut usage = MetricUsage::default();
    for (folder, dashboard) in &sources.dashboards {
        let hits = dashboard_hits(metric, dashboard);
        usage.unparsed += hits.unparsed;
        if let Some(match_kind) = hits.listing() {
            usage.dashboards.push(DashboardUsage {
                id: dashboard.dashboard_id().unwrap_or_default().to_string(),
                title: dashboard.title().unwrap_or_default().to_string(),
                folder_id: folder.folder_id.clone(),
                match_kind,
            });
        }
    }
    for (folder, alert) in &sources.alerts {
        let mut hits = Hits::default();
        hits.add(alert_outcome(metric, alert));
        usage.unparsed += hits.unparsed;
        if let Some(match_kind) = hits.listing() {
            usage.alerts.push(AlertUsage {
                id: alert.id.map(|id| id.to_string()).unwrap_or_default(),
                name: alert.name.clone(),
                folder_id: folder.folder_id.clone(),
                match_kind,
            });
        }
    }
    for slo in &sources.slos {
        let hits = slo_hits(metric, slo);
        usage.unparsed += hits.unparsed;
        push_object(&mut usage.slos, &hits, &slo.id, &slo.name);
    }
    for pipeline in &sources.pipelines {
        let mut hits = Hits::default();
        hits.add(pipeline_outcome(metric, pipeline));
        usage.unparsed += hits.unparsed;
        push_object(&mut usage.pipelines, &hits, &pipeline.id, &pipeline.name);
    }
    usage
}

fn object_queries(sources: &UsageSources) -> Vec<ObjectQueries> {
    let mut objects = Vec::new();
    for (folder, dashboard) in &sources.dashboards {
        let inner = dashboard_json(dashboard);
        objects.push(ObjectQueries::new(
            "dashboard",
            dashboard.dashboard_id().unwrap_or_default(),
            dashboard.title().unwrap_or_default(),
            &folder.folder_id,
            &dashboard_queries(&inner),
        ));
    }
    for (folder, alert) in &sources.alerts {
        let id = alert.id.map(|id| id.to_string()).unwrap_or_default();
        let condition = serde_json::to_value(&alert.query_condition).unwrap_or_default();
        let queries = alert_queries(alert, Some(&condition));
        objects.push(ObjectQueries::new(
            "alert",
            &id,
            &alert.name,
            &folder.folder_id,
            &queries,
        ));
    }
    for slo in &sources.slos {
        let queries = slo_queries(slo);
        objects.push(ObjectQueries::new(
            "slo",
            &slo.id,
            &slo.name,
            &slo.folder_id,
            &queries,
        ));
    }
    for pipeline in &sources.pipelines {
        let nodes = serde_json::to_value(&pipeline.nodes).unwrap_or_default();
        let queries: Vec<Query> = pipeline_query(pipeline)
            .into_iter()
            .chain(realtime_query(pipeline, &nodes))
            .collect();
        objects.push(ObjectQueries::new(
            "pipeline",
            &pipeline.id,
            &pipeline.name,
            "",
            &queries,
        ));
    }
    objects
}

/// One pass over the sources, parsing each query once rather than once per metric.
fn count_usage(sources: &UsageSources) -> HashMap<String, UsageCounts> {
    let mut counts = HashMap::new();
    for (_, dashboard) in &sources.dashboards {
        let inner = dashboard_json(dashboard);
        tally(&mut counts, &dashboard_queries(&inner), |c| {
            &mut c.dashboards
        });
    }
    for (_, alert) in &sources.alerts {
        tally(&mut counts, &alert_queries(alert, None), |c| &mut c.alerts);
    }
    for slo in &sources.slos {
        tally(&mut counts, &slo_queries(slo), |c| &mut c.slos);
    }
    for pipeline in &sources.pipelines {
        let queries: Vec<Query> = pipeline_query(pipeline).into_iter().collect();
        tally(&mut counts, &queries, |c| &mut c.pipelines);
    }
    counts
}

/// An unparsed query counts every word it holds, so only names that are metric streams stay.
fn known_metrics(
    mut counts: HashMap<String, UsageCounts>,
    streams: &HashSet<String>,
) -> HashMap<String, UsageCounts> {
    counts.retain(|name, _| streams.contains(name));
    counts
}

/// Counts one object once under every metric any of its queries reads.
fn tally(
    counts: &mut HashMap<String, UsageCounts>,
    queries: &[Query],
    field: fn(&mut UsageCounts) -> &mut usize,
) {
    let mut names = HashSet::new();
    for query in queries {
        query.add_names(&mut names);
    }
    for name in names {
        *field(counts.entry(name).or_default()) += 1;
    }
}

fn push_object(list: &mut Vec<ObjectUsage>, hits: &Hits, id: &str, name: &str) {
    if let Some(match_kind) = hits.listing() {
        list.push(ObjectUsage {
            id: id.to_string(),
            name: name.to_string(),
            match_kind,
        });
    }
}

fn is_ident_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == ':'
}

/// Swaps `$var` / `${var}` tokens for a duration in a range or after `offset`, else `value`.
fn neutralise_tokens(query: &str, value: &str) -> String {
    let chars: Vec<char> = query.chars().collect();
    let mut out = String::with_capacity(query.len());
    let mut quote: Option<char> = None;
    let mut bracket_depth = 0usize;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '$' {
            let end = token_end(&chars, i);
            if end > i + 1 {
                let duration = quote.is_none() && (bracket_depth > 0 || ends_with_offset(&out));
                out.push_str(if duration { RANGE_PLACEHOLDER } else { value });
                i = end;
                continue;
            }
        }
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), '\\') => {
                out.push(ch);
                i += 1;
                if let Some(next) = chars.get(i) {
                    out.push(*next);
                }
                i += 1;
                continue;
            }
            (None, '"' | '\'' | '`') => quote = Some(ch),
            (None, '[') => bracket_depth += 1,
            (None, ']') => bracket_depth = bracket_depth.saturating_sub(1),
            _ => {}
        }
        out.push(ch);
        i += 1;
    }
    out
}

/// End (exclusive) of the template token starting at `start`, or `start + 1` if there is none.
fn token_end(chars: &[char], start: usize) -> usize {
    if chars.get(start + 1) == Some(&'{') {
        return chars[start..]
            .iter()
            .position(|c| *c == '}')
            .map_or(start + 1, |offset| start + offset + 1);
    }
    let mut end = start + 1;
    while end < chars.len() && (chars[end].is_ascii_alphanumeric() || chars[end] == '_') {
        end += 1;
    }
    end
}

fn ends_with_offset(text: &str) -> bool {
    let text = text.trim_end();
    let Some(head) = text.len().checked_sub(6) else {
        return false;
    };
    // compared as bytes first, so `head` is a char boundary before the str is sliced
    text.as_bytes()[head..].eq_ignore_ascii_case(b"offset")
        && !text[..head].chars().next_back().is_some_and(is_ident_char)
}

/// Whether `text` contains `metric` as a whole identifier.
fn mentions(text: &str, metric: &str) -> bool {
    text.match_indices(metric).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + metric.len()..].chars().next();
        !before.is_some_and(is_ident_char) && !after.is_some_and(is_ident_char)
    })
}

/// A token where a scalar is expected only parses as a number, so that is tried second.
fn selected_names(query: &str) -> Option<HashSet<String>> {
    [VALUE_PLACEHOLDER, SCALAR_PLACEHOLDER]
        .into_iter()
        .find_map(|value| promql_parser::parser::parse(&neutralise_tokens(query, value)).ok())
        .and_then(|ast| {
            let mut names = SelectedNames::default();
            walk_expr(&mut names, &ast).ok()?;
            Some(names.0)
        })
}

/// The query with its template tokens swapped as `selected_names` swaps them, or as written.
fn parseable_promql(query: &str) -> String {
    [VALUE_PLACEHOLDER, SCALAR_PLACEHOLDER]
        .into_iter()
        .map(|value| neutralise_tokens(query, value))
        .find(|text| promql_parser::parser::parse(text).is_ok())
        .unwrap_or_else(|| query.to_string())
}

fn promql_outcome(metric: &str, query: Option<&str>) -> Outcome {
    let Some(query) = query.map(str::trim).filter(|query| !query.is_empty()) else {
        return Outcome::NoMatch;
    };
    match selected_names(query) {
        Some(names) => outcome_of(names.contains(metric)),
        None => Outcome::Unparsed {
            text: mentions(query, metric),
        },
    }
}

/// A `"logs".name` qualifier overrides `default_type`, as it does when the query runs.
fn sql_outcome(metric: &str, sql: &str, default_type: &str) -> Outcome {
    match resolve_stream_names_with_type(sql) {
        Ok(tables) => outcome_of(tables.iter().any(|table| {
            table.table() == metric && table.schema().unwrap_or(default_type) == "metrics"
        })),
        Err(_) => Outcome::Unparsed {
            text: mentions(sql, metric),
        },
    }
}

fn outcome_of(matched: bool) -> Outcome {
    if matched {
        Outcome::Match
    } else {
        Outcome::NoMatch
    }
}

/// Adds each identifier in `text`: exactly the metrics `mentions` finds in it.
fn add_identifiers(text: &str, names: &mut HashSet<String>) {
    names.extend(
        text.split(|ch: char| !is_ident_char(ch))
            .filter(|word| !word.is_empty())
            .map(str::to_string),
    );
}

/// The stored JSON of the dashboard's own version, so every version is read the same way.
fn dashboard_json(dashboard: &Dashboard) -> Value {
    let mut value = serde_json::to_value(dashboard).unwrap_or_default();
    value[format!("v{}", dashboard.version)].take()
}

fn dashboard_queries(inner: &Value) -> Vec<Query<'_>> {
    let tab_panels = inner["tabs"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|tab| tab["panels"].as_array().into_iter().flatten());
    let top_panels = inner["panels"].as_array().into_iter().flatten();
    let mut queries = Vec::new();
    for panel in tab_panels.chain(top_panels) {
        let promql = panel["queryType"].as_str() == Some("promql");
        // A v1 panel is its own single query.
        let panel_queries = match panel["queries"].as_array() {
            Some(panel_queries) => panel_queries.iter().collect(),
            None => vec![panel],
        };
        queries.extend(
            panel_queries
                .into_iter()
                .filter_map(|query| dashboard_query(query, promql)),
        );
    }
    for variable in inner["variables"]["list"].as_array().into_iter().flatten() {
        queries.extend(variable_query(&variable["query_data"]));
    }
    queries
}

fn stream_query(fields: &Value) -> Query<'_> {
    Query::Stream {
        stream_type: fields["stream_type"].as_str().unwrap_or_default(),
        stream: fields["stream"].as_str().unwrap_or_default(),
        fields: Some(fields),
    }
}

/// The fields builder settings name; `None` when a raw SQL expression may name any field.
fn builder_fields(settings: &Value) -> Option<Vec<String>> {
    let mut fields = BTreeSet::new();
    let mut pending = vec![settings];
    while let Some(value) = pending.pop() {
        match value {
            Value::Array(items) => pending.extend(items),
            Value::Object(map) => {
                for (key, item) in map {
                    match (key.as_str(), item) {
                        ("rawQuery", Value::String(raw)) if !raw.trim().is_empty() => return None,
                        ("column" | "field", Value::String(name)) if !name.is_empty() => {
                            fields.insert(name.clone());
                        }
                        ("group_by", Value::Array(names)) => {
                            fields.extend(names.iter().filter_map(Value::as_str).map(String::from));
                        }
                        _ => pending.push(item),
                    }
                }
            }
            _ => {}
        }
    }
    Some(fields.into_iter().collect())
}

/// A variable with its own query reads only that query; its saved stream is an unused builder
/// setting.
fn variable_query(fields: &Value) -> Option<Query<'_>> {
    let text = fields["query"].as_str().unwrap_or_default().trim();
    let unfiltered = fields["filter"].as_array().is_none_or(Vec::is_empty)
        && fields["filter_group"]["conditions"]
            .as_array()
            .is_none_or(Vec::is_empty);
    if text.is_empty()
        && unfiltered
        && fields["stream_type"].as_str() == Some("metrics")
        && let (Some(selector), Some(label)) = (
            fields["stream"].as_str().filter(|s| !s.is_empty()),
            fields["field"].as_str().filter(|f| !f.is_empty()),
        )
    {
        Some(Query::LabelValues { selector, label })
    } else if text.is_empty() {
        Some(stream_query(fields))
    } else if fields["query_type"].as_str() == Some("promql") {
        match PromVariableQuery::parse(text) {
            PromVariableQuery::Reads(expr) => Some(Query::PromQl(expr)),
            PromVariableQuery::LabelValues { selector, label } => {
                Some(Query::LabelValues { selector, label })
            }
            PromVariableQuery::EveryMetric => None,
            // Unrunnable text is still scanned, so a broken variable never hides a use.
            PromVariableQuery::NotAVariableFunction | PromVariableQuery::Unsupported => {
                Some(Query::PromQl(text))
            }
        }
    } else {
        Some(Query::Sql {
            sql: text,
            default_type: fields["stream_type"].as_str().unwrap_or_default(),
        })
    }
}

fn dashboard_query(query: &Value, promql: bool) -> Option<Query<'_>> {
    // A formula's inputs are scanned in their own right.
    if query["config"]["formula"].is_string() {
        return None;
    }
    if query["customQuery"].as_bool() != Some(true) {
        let mut built = stream_query(&query["fields"]);
        // A join's fields belong to two streams, and the builder does not say which is which.
        if query["joins"]
            .as_array()
            .is_some_and(|joins| !joins.is_empty())
            && let Query::Stream { fields, .. } = &mut built
        {
            *fields = None;
        }
        return Some(built);
    }
    let text = query["query"].as_str().unwrap_or_default().trim();
    if text.is_empty() {
        None
    } else if promql {
        Some(Query::PromQl(text))
    } else {
        Some(Query::Sql {
            sql: text,
            default_type: query["fields"]["stream_type"].as_str().unwrap_or_default(),
        })
    }
}

fn dashboard_hits(metric: &str, dashboard: &Dashboard) -> Hits {
    let inner = dashboard_json(dashboard);
    let mut hits = Hits::default();
    for query in dashboard_queries(&inner) {
        hits.add(query.outcome(metric));
    }
    hits
}

/// An SQL alert is filed under a stream but may join others, so the stream comes first.
fn alert_queries<'a>(alert: &'a Alert, condition_json: Option<&'a Value>) -> Vec<Query<'a>> {
    let condition = &alert.query_condition;
    if condition.query_type == QueryType::PromQL {
        return condition
            .promql
            .as_deref()
            .map(Query::PromQl)
            .into_iter()
            .collect();
    }
    // SQL names its fields itself; a builder alert names them in its conditions.
    let fields = match condition.query_type {
        QueryType::SQL => Some(&Value::Null),
        _ => condition_json,
    };
    let mut queries = vec![Query::Stream {
        stream_type: alert.stream_type.as_str(),
        stream: &alert.stream_name,
        fields,
    }];
    match condition.sql.as_deref().map(str::trim) {
        Some(sql) if condition.query_type == QueryType::SQL && !sql.is_empty() => {
            queries.push(Query::Sql {
                sql,
                default_type: alert.stream_type.as_str(),
            })
        }
        _ => {}
    }
    queries
}

/// A match on the alert's own stream settles it before its SQL is read.
fn alert_outcome(metric: &str, alert: &Alert) -> Outcome {
    let mut outcome = Outcome::NoMatch;
    for query in alert_queries(alert, None) {
        outcome = query.outcome(metric);
        if outcome == Outcome::Match {
            break;
        }
    }
    outcome
}

fn slo_queries<'a>(slo: &'a Slo) -> Vec<Query<'a>> {
    let on_stream = |stream: &'a str, stream_type: &'a str| Query::Stream {
        stream_type,
        stream,
        fields: None,
    };
    match &slo.definition.sli_config {
        SliConfig::Count {
            source: CountSource::PromQl { good, total },
        } => vec![Query::PromQl(good), Query::PromQl(total)],
        SliConfig::Count {
            source:
                CountSource::SingleQuery {
                    stream,
                    stream_type,
                    ..
                },
        } => vec![on_stream(stream, stream_type)],
        SliConfig::Count {
            source: CountSource::DualQuery { good, total },
        } => vec![
            on_stream(&good.stream, &good.stream_type),
            on_stream(&total.stream, &total.stream_type),
        ],
        SliConfig::TimeSlice {
            query_language: QueryLanguage::PromQl,
            query,
            ..
        } => vec![Query::PromQl(query)],
        // an SQL slice is an aggregate without a FROM; its stream is declared
        SliConfig::TimeSlice {
            query_language: QueryLanguage::Sql,
            stream,
            stream_type,
            ..
        } => vec![on_stream(stream, stream_type)],
        SliConfig::Alert { .. } => vec![],
    }
}

fn slo_hits(metric: &str, slo: &Slo) -> Hits {
    let mut hits = Hits::default();
    for query in slo_queries(slo) {
        hits.add(query.outcome(metric));
    }
    hits
}

fn pipeline_query(pipeline: &Pipeline) -> Option<Query<'_>> {
    let PipelineSource::Scheduled(derived) = &pipeline.source else {
        return None;
    };
    let condition = &derived.query_condition;
    if condition.query_type == QueryType::PromQL {
        return condition.promql.as_deref().map(Query::PromQl);
    }
    condition.sql.as_deref().map(|sql| Query::Sql {
        sql,
        default_type: derived.stream_type.as_str(),
    })
}

/// A realtime pipeline reads its source stream, and its conditions name fields of it.
fn realtime_query<'a>(pipeline: &'a Pipeline, nodes: &'a Value) -> Option<Query<'a>> {
    let PipelineSource::Realtime(source) = &pipeline.source else {
        return None;
    };
    Some(Query::Stream {
        stream_type: source.stream_type.as_str(),
        stream: source.stream_name.as_str(),
        fields: Some(nodes),
    })
}

fn pipeline_outcome(metric: &str, pipeline: &Pipeline) -> Outcome {
    pipeline_query(pipeline).map_or(Outcome::NoMatch, |query| query.outcome(metric))
}

#[cfg(test)]
mod tests {
    use config::meta::{
        alerts::{QueryType, alert::Alert},
        dashboards::{v1, v8},
        stream::StreamType,
    };
    use serde_json::json;

    use super::*;

    const METRIC: &str = "http_requests_total";
    const HOST_METRICS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../web/src/assets/dashboards/host_metrics.dashboard.json"
    ));

    fn base() -> Value {
        serde_json::from_str(HOST_METRICS).unwrap()
    }

    fn into_dashboard(value: Value) -> Dashboard {
        Dashboard {
            v8: Some(serde_json::from_value::<v8::Dashboard>(value).unwrap()),
            version: 8,
            ..Default::default()
        }
    }

    /// One panel of the given query type holding `queries`, plus `variables`.
    fn dashboard_with(
        id: &str,
        panel_query_type: &str,
        queries: Vec<Value>,
        variables: Value,
    ) -> Dashboard {
        let mut value = base();
        let mut panel = value["tabs"][0]["panels"][0].clone();
        panel["queryType"] = json!(panel_query_type);
        panel["queries"] = json!(queries);
        value["dashboardId"] = json!(id);
        value["tabs"] = json!([{ "tabId": "t", "name": "t", "panels": [panel] }]);
        value["variables"]["list"] = variables;
        into_dashboard(value)
    }

    fn dashboard(panel_query_type: &str, queries: Vec<Value>) -> Dashboard {
        dashboard_with("d", panel_query_type, queries, json!([]))
    }

    fn custom(text: &str) -> Value {
        let mut query = base()["tabs"][0]["panels"][0]["queries"][0].clone();
        query["query"] = json!(text);
        query["customQuery"] = json!(true);
        query["fields"]["stream_type"] = json!("metrics");
        query
    }

    fn builder(stream: &str, stream_type: &str) -> Value {
        let mut query = custom("");
        query["customQuery"] = json!(false);
        query["fields"]["stream"] = json!(stream);
        query["fields"]["stream_type"] = json!(stream_type);
        query
    }

    fn hits_of(dashboard: &Dashboard) -> (Option<Option<MatchKind>>, usize) {
        let hits = dashboard_hits(METRIC, dashboard);
        (hits.listing(), hits.unparsed)
    }

    fn promql(query: &str) -> Outcome {
        promql_outcome(METRIC, Some(query))
    }

    fn promql_alert(name: &str, promql: &str) -> Alert {
        let mut alert = Alert::default();
        alert.name = name.to_string();
        alert.query_condition.query_type = QueryType::PromQL;
        alert.query_condition.promql = Some(promql.to_string());
        alert
    }

    fn sql_alert(stream_type: StreamType, stream_name: &str) -> Alert {
        let mut alert = Alert::default();
        alert.name = "s".to_string();
        alert.query_condition.query_type = QueryType::SQL;
        alert.stream_type = stream_type;
        alert.stream_name = stream_name.to_string();
        alert
    }

    fn slo(folder_id: &str, sli: Value) -> Slo {
        let mut value = json!({
            "id": "slo1", "name": "slo", "folder_id": folder_id, "target": 99.0,
            "window_secs": 86400, "slice_interval_secs": 300
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(sli.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn promql_slo(folder_id: &str) -> Slo {
        slo(
            folder_id,
            json!({"sli_type": "count", "config": {"source": {
                "mode": "prom_ql",
                "query": {"good": "sum(rate(ok[5m]))", "total": "sum(rate(http_requests_total[5m]))"}
            }}}),
        )
    }

    fn pipeline(id: &str, source: Value) -> Pipeline {
        serde_json::from_value(json!({
            "pipeline_id": id, "name": "p", "source": source, "nodes": [], "edges": []
        }))
        .unwrap()
    }

    fn scheduled(id: &str, promql: &str) -> Pipeline {
        pipeline(
            id,
            json!({
                "source_type": "scheduled", "org_id": "o", "stream_type": "metrics",
                "query_condition": {"type": "promql", "promql": promql},
                "trigger_condition": {"period": 5, "frequency": 5}
            }),
        )
    }

    fn folder(id: &str) -> Folder {
        Folder {
            folder_id: id.to_string(),
            ..Default::default()
        }
    }

    fn folders(entries: &[(&str, bool, bool)]) -> HashMap<String, FolderAccess> {
        entries
            .iter()
            .map(|(id, list, get)| {
                (
                    id.to_string(),
                    FolderAccess {
                        list: *list,
                        get: *get,
                    },
                )
            })
            .collect()
    }

    #[test]
    fn neutralises_template_tokens_by_position() {
        assert_eq!(
            neutralise_tokens(
                r#"sum(rate(m{job="$job"}[$__rate_interval]))"#,
                VALUE_PLACEHOLDER
            ),
            r#"sum(rate(m{job="__o2_var__"}[1m]))"#
        );
        assert_eq!(
            neutralise_tokens(
                "max_over_time(m[${__range}:$__interval]) * ${k:csv}",
                VALUE_PLACEHOLDER
            ),
            "max_over_time(m[1m:1m]) * __o2_var__"
        );
        assert_eq!(
            neutralise_tokens("m OFFSET $__interval", VALUE_PLACEHOLDER),
            "m OFFSET 1m"
        );
    }

    #[test]
    fn template_tokens_parse_where_a_duration_or_a_scalar_is_expected() {
        assert_eq!(
            promql("http_requests_total offset $__interval"),
            Outcome::Match
        );
        assert_eq!(promql("topk($k, http_requests_total)"), Outcome::Match);
        assert_eq!(
            promql("quantile_over_time($q, http_requests_total[5m])"),
            Outcome::Match
        );
    }

    #[test]
    fn a_multibyte_character_before_a_template_token_is_read_safely() {
        assert_eq!(
            promql(r#"http_requests_total{job="é"}  +$k"#),
            Outcome::Match
        );
    }

    #[test]
    fn a_selector_without_an_exact_name_does_not_make_the_query_unparsed() {
        assert_eq!(promql(r#"count({job="api"})"#), Outcome::NoMatch);
        assert_eq!(
            promql(r#"count({job="api"}) + sum(http_requests_total)"#),
            Outcome::Match
        );
    }

    #[test]
    fn a_dashboard_panel_using_the_metric_through_template_tokens_is_listed() {
        let d = dashboard(
            "promql",
            vec![custom("sum(rate(http_requests_total[$__rate_interval]))")],
        );
        assert_eq!(hits_of(&d), (Some(None), 0));
    }

    #[test]
    fn a_longer_metric_with_the_same_prefix_is_not_the_metric() {
        let d = dashboard(
            "promql",
            vec![custom("sum(rate(http_requests_total_bucket[5m]))")],
        );
        assert_eq!(hits_of(&d), (None, 0));
    }

    #[test]
    fn builder_queries_match_on_a_metrics_stream_only() {
        let metrics = dashboard("promql", vec![builder(METRIC, "metrics")]);
        assert_eq!(hits_of(&metrics), (Some(None), 0));
        let sql_builder = dashboard("sql", vec![builder(METRIC, "metrics")]);
        assert_eq!(hits_of(&sql_builder), (Some(None), 0));
        let logs = dashboard("sql", vec![builder(METRIC, "logs")]);
        assert_eq!(hits_of(&logs), (None, 0));
    }

    #[test]
    fn a_custom_sql_panel_matches_its_source_streams_only() {
        let source = dashboard(
            "sql",
            vec![custom(r#"SELECT * FROM "http_requests_total""#)],
        );
        assert_eq!(hits_of(&source), (Some(None), 0));
        let literal = dashboard(
            "sql",
            vec![custom(
                "SELECT * FROM \"other\" WHERE name = 'http_requests_total'",
            )],
        );
        assert_eq!(hits_of(&literal), (None, 0));
        let mut logs = custom(r#"SELECT * FROM "http_requests_total""#);
        logs["fields"]["stream_type"] = json!("logs");
        assert_eq!(hits_of(&dashboard("sql", vec![logs])), (None, 0));
    }

    #[test]
    fn an_explicit_stream_type_in_custom_sql_wins_over_the_panel_type() {
        let mut qualified = custom(r#"SELECT * FROM "metrics"."http_requests_total""#);
        qualified["fields"]["stream_type"] = json!("logs");
        assert_eq!(hits_of(&dashboard("sql", vec![qualified])), (Some(None), 0));
        let logs = custom(r#"SELECT * FROM "logs"."http_requests_total""#);
        assert_eq!(hits_of(&dashboard("sql", vec![logs])), (None, 0));
    }

    #[test]
    fn only_unparseable_queries_that_name_the_metric_are_counted() {
        let promql = dashboard("promql", vec![custom("sum(http_requests_total[5m]")]);
        assert_eq!(hits_of(&promql), (Some(Some(MatchKind::Text)), 1));
        let sql = dashboard("sql", vec![custom("SELEC x FROM http_requests_total")]);
        assert_eq!(hits_of(&sql), (Some(Some(MatchKind::Text)), 1));
        let other = dashboard("promql", vec![custom("sum(up[5m]")]);
        assert_eq!(hits_of(&other), (None, 0));
    }

    #[test]
    fn a_parsed_match_wins_over_a_text_match_in_the_same_object() {
        let d = dashboard(
            "promql",
            vec![
                custom("http_requests_total"),
                custom("sum(http_requests_total[5m]"),
            ],
        );
        assert_eq!(hits_of(&d), (Some(None), 1));
    }

    #[test]
    fn formula_queries_are_skipped() {
        let mut formula = custom("http_requests_total");
        formula["config"]["formula"] = json!("http_requests_total");
        assert_eq!(hits_of(&dashboard("promql", vec![formula])), (None, 0));
    }

    #[test]
    fn a_variable_reading_the_metric_stream_is_a_use() {
        let variable = json!([{
            "type": "query_values", "name": "job", "label": "Job",
            "query_data": {"stream_type": "metrics", "stream": METRIC, "field": "job"}
        }]);
        let d = dashboard_with("d", "promql", vec![custom("up")], variable);
        assert_eq!(hits_of(&d), (Some(None), 0));
        assert_eq!(hits_of(&dashboard("promql", vec![custom("up")])), (None, 0));
    }

    fn with_query_variable(stream: &str, query_type: &str, query: &str) -> Dashboard {
        let variable = json!([{
            "type": "query_values", "name": "v", "label": "V",
            "query_data": {
                "stream_type": "metrics", "stream": stream, "field": "job",
                "query_type": query_type, "query": query
            }
        }]);
        dashboard_with("d", "promql", vec![custom("up")], variable)
    }

    #[test]
    fn a_query_variable_reading_the_metric_is_a_use() {
        let used = [
            (
                "promql",
                r#"label_values(http_requests_total{a="1,2", b="$b"}, path)"#,
            ),
            ("promql", "label_names(http_requests_total)"),
            ("promql", "query_result(sum(rate(http_requests_total[5m])))"),
            ("sql", r#"SELECT DISTINCT path FROM "http_requests_total""#),
        ];
        for (query_type, query) in used {
            let d = with_query_variable("up", query_type, query);
            assert_eq!(hits_of(&d), (Some(None), 0), "{query}");
        }
        let d = with_query_variable(METRIC, "promql", "label_values(up, job)");
        let names = dashboard_queries(&dashboard_json(&d)).iter().fold(
            HashSet::new(),
            |mut names, query| {
                query.add_names(&mut names);
                names
            },
        );
        assert!(names.contains("up") && !names.contains(METRIC));
    }

    #[test]
    fn a_label_values_variable_is_saved_as_grouping_its_series_by_the_label() {
        let queries = |dashboard: &Dashboard| -> Vec<SavedObjectQuery> {
            dashboard_queries(&dashboard_json(dashboard))
                .into_iter()
                .map(Query::saved)
                .collect()
        };
        let promql = with_query_variable("up", "promql", r#"label_values(up{job="a"}, pod)"#);
        assert!(queries(&promql).contains(&SavedObjectQuery::PromQl(
            r#"group by (pod) (up{job="a"})"#.to_string()
        )));
        let builder = with_query_variable("up", "promql", "");
        assert!(
            queries(&builder)
                .contains(&SavedObjectQuery::PromQl("group by (job) (up)".to_string()))
        );
        let filtered = dashboard_with(
            "d",
            "promql",
            vec![custom("up")],
            json!([{
                "type": "query_values", "name": "v", "label": "V",
                "query_data": {
                    "stream_type": "metrics", "stream": "up", "field": "pod",
                    "filter": [{"name": "job", "operator": "=", "value": "$job"}]
                }
            }]),
        );
        assert!(
            queries(&filtered)
                .iter()
                .any(|q| matches!(q, SavedObjectQuery::Stream { .. }))
        );
        let grouped = dashboard_with(
            "d",
            "promql",
            vec![custom("up")],
            json!([{
                "type": "query_values", "name": "v", "label": "V",
                "query_data": {
                    "stream_type": "metrics", "stream": "up", "field": "pod",
                    "filter_group": {
                        "filterType": "group",
                        "logicalOperator": "OR",
                        "conditions": [{
                            "type": "condition", "values": [], "operator": "=", "value": "a",
                            "column": {"field": "zone", "streamAlias": null},
                            "logicalOperator": "OR", "filterType": "condition"
                        }]
                    }
                }
            }]),
        );
        assert!(
            queries(&grouped)
                .iter()
                .any(|q| matches!(q, SavedObjectQuery::Stream { .. }))
        );
    }

    #[test]
    fn a_query_variable_reads_only_its_query_not_its_saved_stream() {
        let not_used = [
            ("promql", "label_values(path)"),
            ("promql", "metrics(http_requests_.*)"),
            (
                "promql",
                r#"label_values(up{path="http_requests_total"}, job)"#,
            ),
            ("sql", r#"SELECT DISTINCT job FROM "up""#),
        ];
        for (query_type, query) in not_used {
            let d = with_query_variable(METRIC, query_type, query);
            assert_eq!(hits_of(&d), (None, 0), "{query}");
        }
    }

    #[test]
    fn a_promql_variable_the_dashboard_cannot_run_is_scanned_as_written() {
        let d = with_query_variable("up", "promql", "rate(http_requests_total[5m])");
        assert_eq!(hits_of(&d), (Some(None), 0));
        for query in [
            "label_values(http_requests_total, a, b)",
            r#"label_values(http_requests_total, "path")"#,
        ] {
            let d = with_query_variable("up", "promql", query);
            assert_eq!(hits_of(&d).0, Some(Some(MatchKind::Text)), "{query}");
        }
    }

    #[test]
    fn a_v1_dashboard_panel_is_its_own_query() {
        let v1: v1::Dashboard = serde_json::from_value(json!({
            "dashboardId": "old", "title": "Old", "description": "",
            "panels": [{
                "id": "p", "type": "line", "query": "sum(rate(http_requests_total[5m]))",
                "queryType": "promql", "customQuery": true,
                "fields": {"stream": "x", "stream_type": "metrics", "x": [], "y": [], "filter": []},
                "config": {"title": "", "description": "", "show_legends": false}
            }],
            "variables": null
        }))
        .unwrap();
        let d = Dashboard {
            v1: Some(v1),
            version: 1,
            ..Default::default()
        };
        assert_eq!(hits_of(&d), (Some(None), 0));
    }

    #[test]
    fn alerts_match_by_promql_or_by_metrics_stream() {
        assert_eq!(
            alert_outcome(METRIC, &promql_alert("a", "http_requests_total > 0")),
            Outcome::Match
        );
        assert_eq!(
            alert_outcome(METRIC, &promql_alert("a", "up > 0")),
            Outcome::NoMatch
        );
        assert_eq!(
            alert_outcome(METRIC, &sql_alert(StreamType::Metrics, METRIC)),
            Outcome::Match
        );
        assert_eq!(
            alert_outcome(METRIC, &sql_alert(StreamType::Logs, METRIC)),
            Outcome::NoMatch
        );
    }

    #[test]
    fn slos_match_on_their_promql_queries() {
        assert!(slo_hits(METRIC, &promql_slo("f")).listing().is_some());
        let slice = slo(
            "f",
            json!({"sli_type": "time_slice", "config": {
                "stream": "x", "stream_type": "metrics", "query_language": "prom_ql",
                "query": "max(http_requests_total)", "comparator": "<", "threshold": 1.0
            }}),
        );
        assert!(slo_hits(METRIC, &slice).listing().is_some());
        assert!(slo_hits("other", &slice).listing().is_none());
    }

    #[test]
    fn an_sql_alert_matches_a_metric_its_query_joins() {
        let mut alert = sql_alert(StreamType::Logs, "app_logs");
        alert.query_condition.sql = Some(
            r#"SELECT a.k FROM "app_logs" a JOIN "metrics"."http_requests_total" m ON a.k = m.k"#
                .to_string(),
        );
        assert_eq!(alert_outcome(METRIC, &alert), Outcome::Match);
        alert.query_condition.sql = Some(r#"SELECT * FROM "app_logs""#.to_string());
        assert_eq!(alert_outcome(METRIC, &alert), Outcome::NoMatch);
    }

    #[test]
    fn sql_slos_match_on_their_declared_metrics_stream() {
        let single = |stream_type: &str| {
            slo(
                "f",
                json!({"sli_type": "count", "config": {"source": {"mode": "single_query", "query": {
                    "stream": METRIC, "stream_type": stream_type, "good_expr": "code < 500"
                }}}}),
            )
        };
        let dual = slo(
            "f",
            json!({"sli_type": "count", "config": {"source": {"mode": "dual_query", "query": {
                "good": {"stream": "other", "stream_type": "metrics", "sql": "SELECT 1"},
                "total": {"stream": METRIC, "stream_type": "metrics", "sql": "SELECT 1"}
            }}}}),
        );
        let slice = slo(
            "f",
            json!({"sli_type": "time_slice", "config": {
                "stream": METRIC, "stream_type": "metrics", "query_language": "sql",
                "query": "SELECT p95(v) AS zo_slo_value", "comparator": "<", "threshold": 1.0
            }}),
        );
        for found in [single("metrics"), dual, slice] {
            assert!(slo_hits(METRIC, &found).listing().is_some());
        }
        assert!(slo_hits(METRIC, &single("logs")).listing().is_none());
    }

    #[test]
    fn scheduled_pipelines_match_on_their_query() {
        assert_eq!(
            pipeline_outcome(METRIC, &scheduled("p1", "rate(http_requests_total[5m])")),
            Outcome::Match
        );
        assert_eq!(
            pipeline_outcome(METRIC, &scheduled("p1", "   ")),
            Outcome::NoMatch
        );
        let realtime = pipeline(
            "p2",
            json!({
                "source_type": "realtime", "org_id": "o", "stream_name": METRIC, "stream_type": "metrics"
            }),
        );
        assert_eq!(pipeline_outcome(METRIC, &realtime), Outcome::NoMatch);
    }

    #[test]
    fn scan_lists_each_kind_and_omits_match_for_parsed_hits() {
        let usage = scan(
            METRIC,
            UsageSources {
                dashboards: vec![(
                    folder("f1"),
                    dashboard("promql", vec![custom("sum(http_requests_total[5m]")]),
                )],
                alerts: vec![(folder("f2"), promql_alert("a", "http_requests_total > 0"))],
                slos: vec![],
                pipelines: vec![],
            },
        );
        let body = serde_json::to_value(&usage).unwrap();
        assert_eq!(body["unparsed"], json!(1));
        assert_eq!(body["dashboards"][0]["folder_id"], json!("f1"));
        assert_eq!(body["dashboards"][0]["match"], json!("text"));
        assert_eq!(body["alerts"][0]["name"], json!("a"));
        assert_eq!(body["alerts"][0]["folder_id"], json!("f2"));
        assert!(body["alerts"][0].get("match").is_none());
        assert_eq!(body["slos"], json!([]));
        assert_eq!(body["pipelines"], json!([]));
    }

    #[test]
    fn dashboards_follow_the_folder_list_check_then_folder_or_individual_grants() {
        let unparsed = || vec![custom("sum(http_requests_total[5m]")];
        let sources = UsageSources {
            dashboards: vec![
                (
                    folder("hidden"),
                    dashboard_with("d0", "promql", unparsed(), json!([])),
                ),
                (
                    folder("open"),
                    dashboard_with("d1", "promql", unparsed(), json!([])),
                ),
                (
                    folder("shared"),
                    dashboard_with("d2", "promql", unparsed(), json!([])),
                ),
                (
                    folder("shared"),
                    dashboard_with("d3", "promql", unparsed(), json!([])),
                ),
                (
                    folder("shared"),
                    dashboard_with("d4", "promql", unparsed(), json!([])),
                ),
            ],
            ..Default::default()
        };
        let access = Access {
            dashboard_folders: folders(&[
                ("hidden", false, false),
                ("open", true, true),
                ("shared", true, false),
            ]),
            dashboards: Some(vec![
                "dashboard:d0".to_string(),
                "dashboard:d2".to_string(),
                "dashboard:shared/d3".to_string(),
            ]),
            ..Default::default()
        };
        let usage = scan(METRIC, visible("org", sources, &access));
        let ids: Vec<_> = usage.dashboards.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, vec!["d1", "d2", "d3"]);
        assert_eq!(usage.unparsed, 3);
    }

    #[test]
    fn without_individual_grants_a_listable_folder_shows_everything() {
        let sources = UsageSources {
            dashboards: vec![(
                folder("shared"),
                dashboard_with("d1", "promql", vec![custom(METRIC)], json!([])),
            )],
            ..Default::default()
        };
        let access = Access {
            dashboard_folders: folders(&[("shared", true, false)]),
            ..Default::default()
        };
        assert_eq!(visible("org", sources, &access).dashboards.len(), 1);
    }

    #[test]
    fn alerts_follow_the_folder_list_check_then_folder_or_individual_grants() {
        let alert = |name: &str| promql_alert(name, "http_requests_total > 0");
        let sources = UsageSources {
            alerts: vec![
                (folder("hidden"), alert("a0")),
                (folder("open"), alert("a1")),
                (folder("shared"), alert("a2")),
                (folder("shared"), alert("a3")),
            ],
            ..Default::default()
        };
        let mut access = Access {
            alert_folders: folders(&[
                ("hidden", false, false),
                ("open", true, true),
                ("shared", true, false),
            ]),
            alerts: Some(vec!["alert:a0".to_string(), "alert:a2".to_string()]),
            ..Default::default()
        };
        let names = |access: &Access| -> Vec<String> {
            visible(
                "org",
                UsageSources {
                    alerts: sources.alerts.clone(),
                    ..Default::default()
                },
                access,
            )
            .alerts
            .into_iter()
            .map(|(_, a)| a.name)
            .collect()
        };
        assert_eq!(names(&access), vec!["a1", "a2"]);
        access.alerts = Some(vec!["alert:_all_org".to_string()]);
        assert_eq!(names(&access), vec!["a1", "a2", "a3"]);
    }

    #[test]
    fn an_slo_in_a_folder_the_caller_cannot_list_is_not_listed() {
        let sources = UsageSources {
            slos: vec![promql_slo("hidden"), promql_slo("open")],
            ..Default::default()
        };
        let access = Access {
            alert_folders: folders(&[("hidden", false, true), ("open", true, false)]),
            ..Default::default()
        };
        let slos = visible("org", sources, &access).slos;
        assert_eq!(slos.len(), 1);
        assert_eq!(slos[0].folder_id, "open");
    }

    #[test]
    fn slos_in_a_list_only_folder_need_an_alert_grant() {
        let visible_slos = |alerts: Option<Vec<String>>| {
            let access = Access {
                alert_folders: folders(&[("shared", true, false)]),
                alerts,
                ..Default::default()
            };
            let sources = UsageSources {
                slos: vec![promql_slo("shared")],
                ..Default::default()
            };
            visible("org", sources, &access).slos.len()
        };
        assert_eq!(visible_slos(Some(vec!["alert:other".to_string()])), 0);
        assert_eq!(visible_slos(Some(vec!["alert:slo1".to_string()])), 1);
        assert_eq!(visible_slos(Some(vec!["alert:shared/slo1".to_string()])), 1);
        assert_eq!(visible_slos(Some(vec!["alert:_all_org".to_string()])), 1);
        assert_eq!(visible_slos(None), 1);
    }

    #[test]
    fn pipelines_follow_the_list_route_and_the_individual_grants() {
        let sources = || UsageSources {
            pipelines: vec![
                scheduled("p1", "rate(http_requests_total[5m])"),
                scheduled("p2", "rate(http_requests_total[5m])"),
            ],
            ..Default::default()
        };
        let ids = |access: &Access| -> Vec<String> {
            visible("org", sources(), access)
                .pipelines
                .into_iter()
                .map(|p| p.id)
                .collect()
        };
        let mut access = Access {
            pipelines_listable: true,
            pipelines: Some(vec!["pipeline:p2".to_string()]),
            ..Default::default()
        };
        assert_eq!(ids(&access), vec!["p2"]);
        access.pipelines = None;
        assert_eq!(ids(&access), vec!["p1", "p2"]);
        access.pipelines_listable = false;
        assert!(ids(&access).is_empty());
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn without_fine_grained_permissions_everything_is_visible() {
        let sources = UsageSources {
            dashboards: vec![(folder("f"), dashboard("promql", vec![custom(METRIC)]))],
            alerts: vec![(folder("g"), promql_alert("a", "http_requests_total > 0"))],
            slos: vec![promql_slo("h")],
            pipelines: vec![scheduled("p1", "rate(http_requests_total[5m])")],
        };
        let access = load_access("org", "user", &sources).await.unwrap();
        let usage = scan(METRIC, visible("org", sources, &access));
        assert_eq!(
            (
                usage.dashboards.len(),
                usage.alerts.len(),
                usage.slos.len(),
                usage.pipelines.len()
            ),
            (1, 1, 1, 1)
        );
    }

    fn mixed_sources() -> UsageSources {
        let mut joined = sql_alert(StreamType::Logs, "app");
        joined.query_condition.sql = Some(r#"SELECT * FROM "metrics"."node_load1""#.to_string());
        UsageSources {
            dashboards: vec![
                (
                    folder("f"),
                    dashboard(
                        "promql",
                        vec![
                            custom("sum(rate(http_requests_total[5m])) / sum(rate(up[5m]))"),
                            custom("http_requests_total"),
                        ],
                    ),
                ),
                (
                    folder("f"),
                    dashboard("promql", vec![custom("sum(http_requests_total[5m]")]),
                ),
                (
                    folder("f"),
                    dashboard_with(
                        "d3",
                        "sql",
                        vec![builder("node_load1", "metrics"), builder("app", "logs")],
                        json!([]),
                    ),
                ),
            ],
            alerts: vec![
                (folder("g"), promql_alert("a", "up > 0")),
                (folder("g"), sql_alert(StreamType::Metrics, METRIC)),
                (folder("g"), joined),
            ],
            slos: vec![promql_slo("h")],
            pipelines: vec![scheduled("p1", "rate(http_requests_total[5m])")],
        }
    }

    #[test]
    fn org_counts_match_what_each_metric_lists() {
        let counts = count_usage(&mixed_sources());
        assert_eq!(
            counts[METRIC],
            UsageCounts {
                dashboards: 2,
                alerts: 1,
                slos: 1,
                pipelines: 1
            }
        );
        assert_eq!(counts["up"].dashboards, 1);
        assert_eq!(counts["node_load1"].alerts, 1);
        assert!(!counts.contains_key("app"));
        for metric in ["http_requests_total", "up", "ok", "node_load1", "missing"] {
            let usage = scan(metric, mixed_sources());
            let listed = UsageCounts {
                dashboards: usage.dashboards.len(),
                alerts: usage.alerts.len(),
                slos: usage.slos.len(),
                pipelines: usage.pipelines.len(),
            };
            assert_eq!(
                counts.get(metric).copied().unwrap_or_default(),
                listed,
                "{metric}"
            );
        }
    }

    #[test]
    fn every_object_is_handed_over_with_its_queries_and_logs_streams_too() {
        let objects = object_queries(&mixed_sources());
        let kinds: Vec<&str> = objects.iter().map(|object| object.kind).collect();
        assert_eq!(kinds.iter().filter(|kind| **kind == "dashboard").count(), 3);
        assert!(kinds.contains(&"alert") && kinds.contains(&"slo") && kinds.contains(&"pipeline"));
        let builder = objects
            .iter()
            .find(|object| object.id == "d3")
            .expect("the builder dashboard");
        assert!(builder.queries.iter().any(|query| matches!(
            query,
            SavedObjectQuery::Stream { stream_type, stream, fields: Some(_) }
                if stream_type == "logs" && stream == "app"
        )));
        let joined = objects
            .iter()
            .flat_map(|object| &object.queries)
            .any(|query| matches!(query, SavedObjectQuery::Sql { sql, default_type } if sql.contains("node_load1") && default_type == "logs"));
        assert!(joined);
        assert_eq!(
            parseable_promql("rate(x{a=\"$v\"}[$__interval])"),
            "rate(x{a=\"__o2_var__\"}[1m])"
        );
        assert_eq!(parseable_promql("sum(x"), "sum(x");
    }

    #[test]
    fn builder_settings_name_their_fields_unless_a_raw_expression_may_name_any() {
        let settings = json!({
            "stream": "app",
            "x": [{"column": "k8s_pod", "alias": "x_axis_1"}],
            "y": [{"alias": "y", "args": [{"type": "field", "value": {"field": "bytes"}}]}],
            "filter": {"conditions": [{"column": {"field": "level"}, "value": "e"}]},
            "aggregation": {"group_by": ["host"], "having": {"column": "count"}}
        });
        assert_eq!(
            builder_fields(&settings).unwrap(),
            ["bytes", "count", "host", "k8s_pod", "level"].map(String::from)
        );
        let raw = json!({"x": [{"column": "a", "rawQuery": "upper(msg)"}]});
        assert_eq!(builder_fields(&raw), None);
        assert_eq!(builder_fields(&Value::Null), Some(Vec::new()));
        let joined =
            json!({"fields": {"stream": "a", "x": [{"column": "k"}]}, "joins": [{"stream": "b"}]});
        assert!(matches!(
            dashboard_query(&joined, false),
            Some(Query::Stream {
                stream: "a",
                fields: None,
                ..
            })
        ));
    }

    #[test]
    fn a_realtime_pipeline_reads_its_source_stream_but_counts_for_no_metric() {
        let realtime = pipeline(
            "r1",
            json!({"source_type": "realtime", "org_id": "o", "stream_name": "app", "stream_type": "logs"}),
        );
        let sources = UsageSources {
            pipelines: vec![realtime],
            ..Default::default()
        };
        let objects = object_queries(&sources);
        assert_eq!(
            objects[0].queries,
            vec![SavedObjectQuery::Stream {
                stream_type: "logs".into(),
                stream: "app".into(),
                fields: Some(Vec::new()),
            }]
        );
        assert_eq!(count_usage(&sources).len(), 0);
    }

    #[test]
    fn org_counts_keep_only_metric_streams() {
        let counts = count_usage(&mixed_sources());
        // The unparsed `sum(http_requests_total[5m]` counts each of its words.
        assert!(counts.contains_key("sum"));
        let streams = HashSet::from([METRIC.to_string(), "up".to_string()]);
        let known = known_metrics(counts.clone(), &streams);
        assert_eq!(
            known.keys().collect::<HashSet<_>>(),
            HashSet::from([&METRIC.to_string(), &"up".to_string()])
        );
        assert_eq!(known[METRIC], counts[METRIC]);
        assert_eq!(known["up"], counts["up"]);
    }

    #[test]
    fn an_object_reading_a_metric_twice_counts_once() {
        let sources = UsageSources {
            dashboards: vec![(
                folder("f"),
                dashboard(
                    "promql",
                    vec![
                        custom("http_requests_total"),
                        custom("rate(http_requests_total[1m])"),
                    ],
                ),
            )],
            ..Default::default()
        };
        assert_eq!(count_usage(&sources)[METRIC].dashboards, 1);
    }

    #[test]
    fn org_usage_serializes_counts_under_metrics() {
        let usage = OrgMetricUsage {
            metrics: count_usage(&mixed_sources()),
        };
        let body = serde_json::to_value(&usage).unwrap();
        assert_eq!(
            body["metrics"][METRIC],
            json!({"dashboards": 2, "alerts": 1, "slos": 1, "pipelines": 1})
        );
    }
}
