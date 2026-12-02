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

use std::sync::Arc;

use datafusion::{
    common::tree_node::{TreeNode, TreeNodeRecursion},
    datasource::source::DataSourceExec,
    logical_expr::{Expr, LogicalPlan, ScalarUDF, Volatility, expr::ScalarFunction},
    physical_expr::utils::collect_columns,
    physical_plan::{
        ExecutionPlan,
        aggregates::{AggregateExec, AggregateMode, GroupClusteringMode},
        coalesce_partitions::CoalescePartitionsExec,
        coop::CooperativeExec,
        filter::FilterExec,
        projection::ProjectionExec,
        repartition::RepartitionExec,
        sorts::sort::SortExec,
    },
};
use hashbrown::HashSet;

use crate::datafusion::{
    distributed::remote_scan::remote_scan_exec::RemoteScanExec,
    physical_plan::{
        empty_exec::NewEmptyExec,
        shared_subplan_exec::{
            SharedSubplanExec, SharedSubplanMarkerExec, SharedSubplanReaderExec,
        },
    },
};

/// Stable builtins whose value depends on when the query runs, with their DataFusion aliases.
const TIME_DEPENDENT_FUNCTIONS: [&str; 5] = [
    "now",
    "current_timestamp",
    "current_date",
    "today",
    "current_time",
];

/// Where the aggregation cache stores per-slice state: `node` yields the Partial state that
/// `final_aggregate` merges.
#[derive(Debug, Clone)]
pub struct CachePoint {
    pub node: Arc<dyn ExecutionPlan>,
    pub final_aggregate: Arc<AggregateExec>,
    pub group_by_fields: Vec<String>,
}

/// The role a node plays on the path from the scan up to the Final aggregate.
enum NodeKind {
    Scan,
    /// Moves rows between partitions without combining them.
    Exchange,
    /// Filters, projects or sorts rows one input partition at a time.
    RowWise,
    RemoteScan,
    Aggregate(AggregateMode),
    Other,
}

impl NodeKind {
    fn of(node: &Arc<dyn ExecutionPlan>) -> Self {
        if let Some(aggregate) = node.downcast_ref::<AggregateExec>() {
            Self::Aggregate(*aggregate.mode())
        } else if is_scan(node) {
            Self::Scan
        } else if node.is::<RemoteScanExec>() {
            Self::RemoteScan
        } else if node.is::<RepartitionExec>() || node.is::<CoalescePartitionsExec>() {
            Self::Exchange
        } else if node.is::<FilterExec>()
            || node.is::<ProjectionExec>()
            || node.is::<CooperativeExec>()
            || node.is::<SortExec>()
        {
            Self::RowWise
        } else {
            Self::Other
        }
    }

    /// Whether a node below the Partial keeps the plan cacheable. An Exchange there would let
    /// RemoteScanRule put the RemoteScan below the Partial, which admission never plans.
    fn is_slice_local(node: &Arc<dyn ExecutionPlan>) -> bool {
        node.fetch().is_none() && matches!(Self::of(node), Self::Scan | Self::RowWise)
    }
}

/// The bottom-most Partial aggregate's cache point, when its state per time slice merges into the
/// same result as one run over all slices.
pub fn find_cache_point(plan: &Arc<dyn ExecutionPlan>) -> Option<CachePoint> {
    // A second scan above the Final would read only the current slice.
    if !has_one_scan(plan) {
        return None;
    }
    let path = scan_path(plan);
    let mut upward = path
        .iter()
        .skip_while(|node| NodeKind::is_slice_local(node));
    let partial_node = upward.next()?;
    let partial = partial_node
        .downcast_ref::<AggregateExec>()
        .filter(|aggregate| aggregate.mode() == &AggregateMode::Partial)?;

    let mut state_top = partial_node;
    let mut remote_scan = None;
    for node in upward {
        match NodeKind::of(node) {
            NodeKind::Aggregate(AggregateMode::Final | AggregateMode::FinalPartitioned) => {
                let final_aggregate = node.downcast_ref::<AggregateExec>()?;
                // StreamingAggsExec emits cached states unordered, so the Final cannot stream
                // sorted groups.
                if final_aggregate.group_clustering_mode() != &GroupClusteringMode::None {
                    return None;
                }
                return Some(CachePoint {
                    node: Arc::clone(remote_scan.unwrap_or(state_top)),
                    final_aggregate: Arc::new(final_aggregate.clone()),
                    group_by_fields: group_by_fields(partial),
                });
            }
            NodeKind::Aggregate(AggregateMode::PartialReduce) => state_top = node,
            NodeKind::RemoteScan => {
                remote_scan.get_or_insert(node);
            }
            NodeKind::Exchange => {}
            _ => return None,
        }
    }
    None
}

/// Whether `plan` calls a volatile or clock-reading function, which makes a cached slice differ
/// from a fresh run. Check the unoptimized plan: the optimizer folds `now()` into a literal.
pub fn has_time_dependent_function(plan: &LogicalPlan) -> bool {
    let mut found = false;
    let visited = plan.apply_with_subqueries(|node| {
        node.apply_expressions(|expr| {
            expr.apply(|expr| {
                if let Expr::ScalarFunction(ScalarFunction { func, .. }) = expr
                    && is_time_dependent(func.as_ref())
                {
                    found = true;
                    return Ok(TreeNodeRecursion::Stop);
                }
                Ok(TreeNodeRecursion::Continue)
            })
        })
    });
    visited.is_err() || found
}

fn is_time_dependent(func: &ScalarUDF) -> bool {
    func.signature().volatility == Volatility::Volatile
        || TIME_DEPENDENT_FUNCTIONS.contains(&func.name())
        || func
            .aliases()
            .iter()
            .any(|alias| TIME_DEPENDENT_FUNCTIONS.contains(&alias.as_str()))
}

fn is_scan(node: &Arc<dyn ExecutionPlan>) -> bool {
    (node.is::<NewEmptyExec>() || node.is::<DataSourceExec>()) && node.children().is_empty()
}

// The rule runs before SharedSubplanRule, which merges copies the rule saw as separate scans.
fn has_one_scan(plan: &Arc<dyn ExecutionPlan>) -> bool {
    let mut scans = 0;
    let mut shared = false;
    let _ = plan.apply(|node| {
        scans += usize::from(is_scan(node));
        shared |= node.is::<SharedSubplanMarkerExec>()
            || node.is::<SharedSubplanExec>()
            || node.is::<SharedSubplanReaderExec>();
        Ok(TreeNodeRecursion::Continue)
    });
    scans == 1 && !shared
}

/// The nodes from the plan's only scan up to its root, scan first.
fn scan_path(plan: &Arc<dyn ExecutionPlan>) -> Vec<Arc<dyn ExecutionPlan>> {
    if is_scan(plan) {
        return vec![Arc::clone(plan)];
    }
    for child in plan.children() {
        let mut path = scan_path(child);
        if !path.is_empty() {
            path.push(Arc::clone(plan));
            return path;
        }
    }
    Vec::new()
}

fn group_by_fields(aggregate: &AggregateExec) -> Vec<String> {
    let mut fields = aggregate
        .group_expr()
        .expr()
        .iter()
        .flat_map(|(expr, _)| collect_columns(expr))
        .map(|column| column.name().to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    fields.sort();
    fields
}

#[cfg(test)]
pub(crate) mod tests {
    use arrow::{
        array::{Int64Array, RecordBatch, StringArray},
        util::pretty::pretty_format_batches,
    };
    use arrow_schema::{DataType, Field, Schema};
    use config::datafusion::request::Request;
    use datafusion::{
        common::tree_node::Transformed,
        datasource::{MemTable, memory::MemorySourceConfig},
        physical_expr::{LexOrdering, PhysicalSortExpr, expressions::col},
        physical_plan::{ExecutionPlanProperties, collect},
        prelude::SessionContext,
    };

    use super::*;
    use crate::{datafusion::context::SearchContextBuilder, sql::Sql};

    // ── cache point ───────────────────────────────────────────────────────────

    const INT_COLUMNS: [&str; 24] = [
        "_timestamp",
        "val",
        "cpu_usage",
        "memory_usage",
        "sale_amount",
        "cost_amount",
        "sales_amount",
        "status_code",
        "x_coordinate",
        "y_coordinate",
        "volume",
        "angle_radians",
        "value",
        "value1",
        "value2",
        "request_count",
        "error_count",
        "amount",
        "price",
        "active",
        "created_at",
        "revenue",
        "conversions",
        "impressions",
    ];
    const STR_COLUMNS: [&str; 16] = [
        "k8s_namespace_name",
        "x",
        "edgeresponsebytes",
        "testhash",
        "source",
        "clientip",
        "clientuseragent",
        "event_type",
        "region",
        "user_id",
        "session_id",
        "category",
        "product_id",
        "event",
        "userid",
        "campaign",
    ];
    const TABLES: [&str; 17] = [
        "default",
        "t",
        "dummy",
        "marketing_events",
        "transactions",
        "access_logs",
        "coordinates",
        "measurements",
        "events",
        "metrics",
        "data",
        "orders",
        "products",
        "sales",
        "purchases",
        "segment",
        "t2",
    ];

    fn wide_schema() -> Arc<Schema> {
        let ints = INT_COLUMNS
            .iter()
            .map(|name| Field::new(*name, DataType::Int64, *name != "_timestamp"));
        let strs = STR_COLUMNS
            .iter()
            .map(|name| Field::new(*name, DataType::Utf8, true));
        Arc::new(Schema::new(ints.chain(strs).collect::<Vec<_>>()))
    }

    fn admission_sql() -> Arc<Sql> {
        Arc::new(Sql {
            sql: String::new(),
            is_complex: true,
            org_id: "default".to_string(),
            stream_type: config::meta::stream::StreamType::Logs,
            stream_names: vec![],
            has_match_all: false,
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit: 0,
            offset: 0,
            time_range: (0, 86_400_000_000),
            group_by: vec![],
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: false,
            raw_streams: Default::default(),
        })
    }

    pub(crate) async fn admission_ctx() -> SessionContext {
        let ctx = SearchContextBuilder::new()
            .build(&Request::default(), &admission_sql())
            .await
            .unwrap();
        let partitions = ctx.state().config().target_partitions();
        for table in TABLES {
            let table_scan = crate::datafusion::datasource::empty_table::NewEmptyTable::new(
                table,
                wide_schema(),
            )
            .with_partitions(partitions);
            ctx.register_table(table, Arc::new(table_scan)).unwrap();
        }
        ctx
    }

    /// Admits `sql` the way the partition stage does.
    pub(crate) async fn plan_cache_point(ctx: &SessionContext, sql: &str) -> Option<CachePoint> {
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        if has_time_dependent_function(&plan) {
            return None;
        }
        find_cache_point(&ctx.state().create_physical_plan(&plan).await.unwrap())
    }

    async fn admit(sql: &str) -> Option<CachePoint> {
        plan_cache_point(&admission_ctx().await, sql).await
    }

    const CTE_HAVING: &str = "WITH selected AS (SELECT histogram(_timestamp, '1 day') AS day, userid, \
        COUNT(userid) AS c FROM segment WHERE event = 'x' GROUP BY day, userid HAVING c > 40) \
        SELECT day, count(userid) FROM selected GROUP BY day ORDER BY day DESC";

    pub(crate) async fn physical_plan(ctx: &SessionContext, sql: &str) -> Arc<dyn ExecutionPlan> {
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        ctx.state().create_physical_plan(&plan).await.unwrap()
    }

    #[tokio::test]
    async fn test_cache_point_accepts_every_query_the_sql_gate_accepted() {
        let queries = [
            // is_simple_aggregate_query
            "SELECT COUNT(*) FROM events",
            "SELECT user_id, SUM(amount) FROM orders GROUP BY user_id",
            "SELECT COUNT(*), AVG(price), MAX(created_at) FROM products WHERE active = 1",
            "SELECT category, COUNT(*), AVG(price) FROM products GROUP BY category HAVING COUNT(*) > 5",
            "SELECT DISTINCT user_id, COUNT(*) FROM events GROUP BY user_id",
            "SELECT DISTINCT region, SUM(amount) as total FROM sales GROUP BY region",
            "SELECT DISTINCT user_id, product_id, COUNT(*) as purchase_count FROM purchases \
                GROUP BY user_id, product_id",
            "SELECT COUNT(DISTINCT user_id) as unique_users, SUM(amount) as total_amount FROM orders",
            "SELECT DISTINCT user_id FROM orders",
            "SELECT count(*) FROM t",
            "SELECT sum(val) FROM t GROUP BY x",
            // matches_streaming_aggregate_pattern
            r#"SELECT k8s_namespace_name, SUM(request_count) as total_requests FROM (
                SELECT k8s_namespace_name, count(_timestamp) as request_count FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY total_requests DESC LIMIT 10"#,
            r#"SELECT SUM(a) as total FROM (
                SELECT SUM(CAST(edgeresponsebytes AS Int)) as a FROM "default")"#,
            r#"SELECT k8s_namespace_name, MAX(max_value) as highest_value FROM (
                SELECT k8s_namespace_name, MAX(cpu_usage) as max_value FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY highest_value DESC LIMIT 10"#,
            r#"SELECT k8s_namespace_name, MIN(min_value) as lowest_value FROM (
                SELECT k8s_namespace_name, MIN(memory_usage) as min_value FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY lowest_value ASC LIMIT 10"#,
            r#"SELECT item.value as ja3hash, item.count as request_count from (
                SELECT unnest(approx_topk(testhash, 10)) as item FROM "dummy"
                WHERE source = 'abcd') order by request_count desc"#,
            r#"SELECT item.value as clientuseragent, item.count as cnt from (
                SELECT unnest(approx_topk_distinct(clientuseragent, clientip, 10)) as item
                FROM "default") order by cnt desc"#,
            r#"SELECT approx_topk_distinct(clientuseragent, clientip, 10) FROM "default""#,
            r#"SELECT conversions / impressions as conversion_rate FROM (
                SELECT SUM(CASE WHEN event_type = 'conversion' THEN 1 ELSE 0 END) as conversions,
                SUM(CASE WHEN event_type = 'impression' THEN 1 ELSE 0 END) as impressions
                FROM "marketing_events")"#,
            r#"SELECT (revenue - costs) / revenue * 100 as profit_margin_percent FROM (
                SELECT SUM(sale_amount) as revenue, SUM(cost_amount) as costs
                FROM "transactions")"#,
            r#"SELECT region, errors / total_requests as error_rate FROM (
                SELECT region, SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) as errors,
                COUNT(*) as total_requests FROM "access_logs" GROUP BY region) GROUP BY region"#,
            r#"SELECT SQRT(x_sum * x_sum + y_sum * y_sum) as magnitude FROM (
                SELECT SUM(x_coordinate) as x_sum, SUM(y_coordinate) as y_sum FROM "coordinates")"#,
            r#"SELECT LOG10(total_count) as log_count, CBRT(volume_sum) as cube_root_volume,
                DEGREES(angle_sum) as angle_degrees,
                GREATEST(max_val, min_val, avg_val) as highest_value FROM (
                SELECT COUNT(*) as total_count, SUM(volume) as volume_sum,
                SUM(angle_radians) as angle_sum, MAX(value) as max_val, MIN(value) as min_val,
                AVG(value) as avg_val FROM "measurements")"#,
            r#"SELECT total_count & 255 as masked_count, total_count | status_sum as combined_flags,
                MD5(CAST(user_count AS TEXT)) as user_hash, TO_HEX(session_count) as session_hex
                FROM (SELECT COUNT(*) as total_count, SUM(status_code) as status_sum,
                COUNT(DISTINCT user_id) as user_count, COUNT(DISTINCT session_id) as session_count
                FROM "events")"#,
            r#"SELECT CASE WHEN total_requests > 0 THEN errors / total_requests * 100 ELSE 0 END
                as error_percentage FROM (SELECT SUM(error_count) as errors,
                SUM(request_count) as total_requests FROM "metrics")"#,
            r#"SELECT a + b as sum_val, a - b as diff_val, a * b as product_val,
                CASE WHEN b > 0 THEN a / b ELSE 0 END as ratio_val
                FROM (SELECT SUM(value1) as a, SUM(value2) as b FROM "data")"#,
            r#"WITH namespace_totals AS (SELECT
                COUNT(CASE WHEN k8s_namespace_name = 'ingress-nginx' THEN 1 END) as nginx_count,
                COUNT(CASE WHEN k8s_namespace_name = 'ziox' THEN 1 END) as prod_count,
                COUNT(CASE WHEN k8s_namespace_name NOT IN ('ingress-nginx', 'ziox') THEN 1 END)
                as others_count FROM default)
                SELECT ROUND(nginx_count * 1.0 / prod_count, 4) as nginx_to_prod_ratio,
                ROUND(prod_count * 1.0 / others_count, 4) as prod_to_others_ratio,
                nginx_count, prod_count, others_count FROM namespace_totals"#,
            "SELECT region, max(amount) AS m FROM sales GROUP BY region ORDER BY m DESC LIMIT 10",
            "SELECT region FROM sales GROUP BY region ORDER BY region LIMIT 10",
            // only the plan above the cached Final reads the merged state
            CTE_HAVING,
            "SELECT max(c) FROM (SELECT userid, count(*) c FROM segment GROUP BY userid)",
            "SELECT region, count(*) AS c, rank() OVER (ORDER BY count(*) DESC) AS r FROM sales \
                GROUP BY region",
        ];
        for sql in queries {
            assert!(admit(sql).await.is_some(), "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_rejects_queries_a_slice_cannot_cache() {
        let queries = [
            "SELECT * FROM events",
            "SELECT user_id FROM events WHERE amount > 1 ORDER BY _timestamp DESC",
            "SELECT count(*) FROM t JOIN t2 ON t.x = t2.x",
            "SELECT count(*) FROM (SELECT user_id FROM events UNION ALL SELECT user_id FROM orders)",
            "SELECT count(*) FROM (SELECT user_id FROM events LIMIT 10)",
            "SELECT count(*) FROM (SELECT user_id FROM events ORDER BY _timestamp LIMIT 10)",
            "SELECT max(rn) FROM (SELECT ROW_NUMBER() OVER (ORDER BY _timestamp) AS rn FROM events)",
            "WITH c AS (SELECT region, count(*) AS n FROM sales GROUP BY region) \
                SELECT a.region, b.n FROM c a JOIN c b ON a.region = b.region",
            "SELECT count(*) FROM events WHERE user_id IN (SELECT user_id FROM orders)",
        ];
        for sql in queries {
            assert!(admit(sql).await.is_none(), "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_rejects_single_mode_aggregate() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT region, count(*) FROM sales GROUP BY region").await;
        let partial_node = find_cache_point(&plan).unwrap().node;
        let partial = partial_node.downcast_ref::<AggregateExec>().unwrap();
        let single: Arc<dyn ExecutionPlan> = Arc::new(
            AggregateExec::try_new(
                AggregateMode::Single,
                partial.group_expr().clone(),
                partial.aggr_expr().to_vec(),
                partial.filter_expr().to_vec(),
                Arc::clone(partial.input()),
                partial.input_schema(),
            )
            .unwrap(),
        );
        // Keeps the Final above, so only the mode check can reject the plan.
        let plan = plan
            .transform_up(|node| {
                if Arc::ptr_eq(&node, &partial_node) {
                    Ok(Transformed::yes(Arc::clone(&single)))
                } else {
                    Ok(Transformed::no(node))
                }
            })
            .unwrap()
            .data;
        let mut modes = vec![];
        plan.apply(|node| {
            if let Some(aggregate) = node.downcast_ref::<AggregateExec>() {
                modes.push(*aggregate.mode());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert_eq!(
            modes,
            vec![AggregateMode::FinalPartitioned, AggregateMode::Single]
        );
        assert!(find_cache_point(&plan).is_none());
    }

    #[tokio::test]
    async fn test_cache_point_rejects_an_exchange_below_the_partial() {
        let ctx = admission_ctx().await;
        let table = crate::datafusion::datasource::empty_table::NewEmptyTable::new(
            "one_partition",
            wide_schema(),
        )
        .with_partitions(1);
        ctx.register_table("one_partition", Arc::new(table))
            .unwrap();
        let plan = physical_plan(
            &ctx,
            "SELECT region, count(*) FROM one_partition GROUP BY region",
        )
        .await;
        let mut below_partial = vec![];
        plan.apply(|node| {
            if node
                .downcast_ref::<AggregateExec>()
                .is_some_and(|aggregate| aggregate.mode() == &AggregateMode::Partial)
            {
                below_partial.push(node.children()[0].name().to_string());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert_eq!(below_partial, vec!["RepartitionExec"]);
        assert!(find_cache_point(&plan).is_none());
    }

    #[tokio::test]
    async fn test_cache_point_rejects_a_final_that_needs_sorted_input() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT region, count(*) FROM sales GROUP BY region").await;
        let point = find_cache_point(&plan).unwrap();
        let partial = point.node.downcast_ref::<AggregateExec>().unwrap();
        let region = col("region", &partial.input().schema()).unwrap();
        let ordering = LexOrdering::new(vec![PhysicalSortExpr::new_default(region)]).unwrap();
        let sorted_input = Arc::new(
            SortExec::new(ordering, Arc::clone(partial.input())).with_preserve_partitioning(true),
        );
        let partial = Arc::new(
            AggregateExec::try_new(
                AggregateMode::Partial,
                partial.group_expr().clone(),
                partial.aggr_expr().to_vec(),
                partial.filter_expr().to_vec(),
                sorted_input,
                partial.input_schema(),
            )
            .unwrap(),
        );
        let final_aggregate = &point.final_aggregate;
        let exchange = Arc::new(
            RepartitionExec::try_new(
                partial,
                final_aggregate.input().output_partitioning().clone(),
            )
            .unwrap()
            .with_preserve_order(),
        );
        let sorted_final = AggregateExec::try_new(
            *final_aggregate.mode(),
            final_aggregate.group_expr().clone(),
            final_aggregate.aggr_expr().to_vec(),
            final_aggregate.filter_expr().to_vec(),
            exchange,
            final_aggregate.input_schema(),
        )
        .unwrap();
        assert_ne!(
            sorted_final.group_clustering_mode(),
            &GroupClusteringMode::None
        );
        assert!(find_cache_point(&(Arc::new(sorted_final) as _)).is_none());
    }

    #[tokio::test]
    async fn test_cache_point_accepts_a_top_k_partial() {
        let sql = "SELECT region FROM sales GROUP BY region ORDER BY region LIMIT 10";
        let point = admit(sql).await.unwrap();
        let partial = point.node.downcast_ref::<AggregateExec>().unwrap();
        let limit = partial.limit_options().unwrap();
        assert!(limit.descending().is_some(), "{sql}");
    }

    #[tokio::test]
    async fn test_time_dependent_functions_reject_and_other_stable_functions_accept() {
        let cases = [
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > to_unixtime(now()) GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > to_unixtime(current_timestamp) GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) * random() FROM sales GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE str_match(region, 'eu') GROUP BY region",
                true,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE re_match(region, 'eu.*') GROUP BY region",
                true,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > 0 GROUP BY region",
                true,
            ),
            ("SELECT region, count(*) FROM sales GROUP BY region", true),
        ];
        for (sql, admitted) in cases {
            assert_eq!(admit(sql).await.is_some(), admitted, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_pairs_the_inner_final_and_reports_its_group_by() {
        let point = admit(CTE_HAVING).await.unwrap();
        assert_eq!(point.group_by_fields, vec!["_timestamp", "userid"]);
        assert_eq!(point.node.name(), "AggregateExec");
        assert!(matches!(
            point.final_aggregate.mode(),
            AggregateMode::Final | AggregateMode::FinalPartitioned
        ));
        let final_groups = point
            .final_aggregate
            .group_expr()
            .expr()
            .iter()
            .map(|(_, name)| name.as_str())
            .collect::<Vec<_>>();
        assert!(final_groups.contains(&"userid"), "{final_groups:?}");

        let point = admit("SELECT count(*) FROM events").await.unwrap();
        assert!(point.group_by_fields.is_empty());
    }

    fn segment_batch(rows: &[(i64, &str, &str)]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("userid", DataType::Utf8, true),
            Field::new("event", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.0))),
                Arc::new(StringArray::from_iter_values(rows.iter().map(|r| r.1))),
                Arc::new(StringArray::from_iter_values(rows.iter().map(|r| r.2))),
            ],
        )
        .unwrap()
    }

    async fn segment_ctx(rows: &[(i64, &str, &str)]) -> SessionContext {
        let ctx = SearchContextBuilder::new()
            .build(&Request::default(), &admission_sql())
            .await
            .unwrap();
        let batch = segment_batch(rows);
        // As many partitions as the search table, so no round-robin exchange lands below the
        // Partial.
        let count = ctx.state().config().target_partitions();
        let chunk = batch.num_rows().div_ceil(count);
        let partitions = (0..count)
            .map(|i| {
                let offset = (i * chunk).min(batch.num_rows());
                vec![batch.slice(offset, chunk.min(batch.num_rows() - offset))]
            })
            .collect::<Vec<_>>();
        let table = MemTable::try_new(batch.schema(), partitions).unwrap();
        ctx.register_table("segment", Arc::new(table)).unwrap();
        ctx
    }

    fn sorted_rows(batches: &[RecordBatch]) -> Vec<String> {
        let mut rows = pretty_format_batches(batches)
            .unwrap()
            .to_string()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>();
        rows.sort();
        rows
    }

    #[tokio::test]
    async fn test_merged_slice_states_match_the_unsplit_cte_having_query() {
        const DAY: i64 = 86_400_000_000;
        const HOUR: i64 = 3_600_000_000;
        let mut rows = vec![];
        // u1 has 30 + 15 events across the two slices of day 0: only the merged count passes
        // HAVING.
        rows.extend((0..30).map(|i| (HOUR + i, "u1", "x")));
        rows.extend((0..15).map(|i| (13 * HOUR + i, "u1", "x")));
        rows.extend((0..41).map(|i| (2 * HOUR + i, "u2", "x")));
        rows.extend((0..10).map(|i| (14 * HOUR + i, "u3", "x")));
        rows.extend((0..50).map(|i| (15 * HOUR + i, "u3", "y")));
        rows.extend((0..50).map(|i| (DAY + HOUR + i, "u4", "x")));
        let slices = [
            rows.iter()
                .filter(|r| r.0 < 12 * HOUR)
                .copied()
                .collect::<Vec<_>>(),
            rows.iter()
                .filter(|r| r.0 >= 12 * HOUR)
                .copied()
                .collect::<Vec<_>>(),
        ];

        let ctx = segment_ctx(&rows).await;
        let plan = physical_plan(&ctx, CTE_HAVING).await;
        let expected = collect(Arc::clone(&plan), ctx.task_ctx()).await.unwrap();
        let point = find_cache_point(&plan).unwrap();

        let mut states = vec![];
        for slice in &slices {
            let slice_ctx = segment_ctx(slice).await;
            let slice_plan = physical_plan(&slice_ctx, CTE_HAVING).await;
            let slice_point = find_cache_point(&slice_plan).unwrap();
            states.extend(
                collect(slice_point.node, slice_ctx.task_ctx())
                    .await
                    .unwrap(),
            );
        }
        let cached =
            MemorySourceConfig::try_new_exec(&[states], point.node.schema(), None).unwrap();
        let merged = Arc::clone(&plan)
            .transform_up(|node| {
                if Arc::ptr_eq(&node, &point.node) {
                    Ok(Transformed::yes(
                        Arc::clone(&cached) as Arc<dyn ExecutionPlan>
                    ))
                } else {
                    Ok(Transformed::no(node))
                }
            })
            .unwrap()
            .data;
        let actual = collect(merged, ctx.task_ctx()).await.unwrap();

        assert_eq!(sorted_rows(&actual), sorted_rows(&expected));
        let expected = sorted_rows(&expected);
        assert!(
            expected.iter().any(|row| row.contains("| 2 ")),
            "{expected:?}"
        );
    }
}
