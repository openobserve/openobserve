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

pub mod add_new_filter;
pub mod add_o2_id;
pub mod add_ordering_term;
pub mod add_timestamp;
pub mod custom_value;
pub mod match_all_raw;
pub mod remove_dashboard_placeholder;
pub mod track_total_hits;

use std::{ops::ControlFlow, sync::Arc};

use config::{ORIGINAL_DATA_COL_NAME, meta::search::SearchEventType};
use datafusion::{
    common::{Column, DFSchema, DataFusionError, Result as DFResult, TableReference},
    logical_expr::{
        EmptyRelation, LogicalPlan, Projection,
        planner::{PlannedRelation, RelationPlanner, RelationPlannerContext, RelationPlanning},
    },
    prelude::SessionContext,
    sql::{
        parser::Statement as DFStatement,
        planner::{IdentNormalizer, object_name_to_table_reference},
        unparser::{Unparser, dialect::CustomDialectBuilder},
    },
};
use hashbrown::HashMap;
use infra::{
    errors::Result,
    schema::{SchemaCache, unwrap_stream_settings},
};
use parking_lot::Mutex;
use proto::cluster_rpc::SearchQuery;
use sqlparser::{
    ast::{
        Expr, Join as SqlJoin, OrderBy, Query, Select, SelectItem, SetExpr, SetOperator, Statement,
        TableFactor, TableWithJoins, VisitMut, VisitorMut, With,
    },
    dialect::PostgreSqlDialect,
    parser::Parser,
    tokenizer::Span,
};

use self::{
    add_o2_id::AddO2IdVisitor, add_timestamp::AddTimestampVisitor,
    custom_value::CustomValueVisitor, match_all_raw::MatchAllRawVisitor,
    remove_dashboard_placeholder::RemoveDashboardAllVisitor,
    track_total_hits::TrackTotalHitsVisitor,
};
use crate::{
    datafusion::{
        context::register_table,
        exec::{create_session_config, register_udf},
        sort_order::FileSortOrder,
    },
    sql::Sql,
};

/// Function names that are valid user-facing SQL but appear in NO registry,
/// because a rewriter desugars them before planning.
///
/// Exported so the function catalog served to the query editor can union them
/// in. Built from `registered_function_names()` alone, the catalog would
/// silently drop functions users rely on today.
pub const REWRITER_FUNCTION_ALIASES: &[&str] = &["match_all_raw", "match_all_raw_ignore_case"];

#[derive(Debug)]
struct StreamWildcards {
    template: Box<Query>,
    expanded: Mutex<HashMap<Span, Vec<SelectItem>>>,
}

impl StreamWildcards {
    fn new() -> DFResult<Self> {
        let template = Parser::new(&PostgreSqlDialect {})
            .try_with_sql("SELECT *")?
            .parse_query()?;
        Ok(Self {
            template,
            expanded: Mutex::default(),
        })
    }

    fn wrap(&self, body: &mut Box<SetExpr>, order: &mut Option<OrderBy>, with: Option<&With>) {
        if !prepare_set(body, with) {
            return;
        }
        let mut inner = self.template.clone();
        std::mem::swap(body, &mut inner.body);
        inner.order_by = order.take();
        let SetExpr::Select(wrapper) = body.as_mut() else {
            unreachable!("template is SELECT *")
        };
        wrapper.from = vec![TableWithJoins {
            relation: TableFactor::TableFunction {
                expr: Expr::Subquery(inner),
                alias: None,
            },
            joins: vec![],
        }];
    }

    fn resolve(&self, body: &mut SetExpr, ctx: &mut dyn RelationPlannerContext) -> DFResult<()> {
        let select = match body {
            SetExpr::Select(select) => select,
            SetExpr::Query(query) if query.with.is_none() => {
                return self.resolve(&mut query.body, ctx);
            }
            SetExpr::SetOperation { left, right, .. } => {
                self.resolve(left, ctx)?;
                return self.resolve(right, ctx);
            }
            _ => return Ok(()),
        };
        if !needs_expansion(select, None) {
            return Ok(());
        }
        for item in &select.projection {
            let Some(span) = star_span(item) else {
                continue;
            };
            // Planning a join can re-enter this planner for its derived tables.
            if self.expanded.lock().contains_key(&span) {
                continue;
            }
            let mut query = self.template.clone();
            let SetExpr::Select(probe) = query.body.as_mut() else {
                unreachable!("template is SELECT *")
            };
            probe.from.clone_from(&select.from);
            probe.projection = vec![item.clone()];
            let LogicalPlan::Projection(plan) = ctx.plan(derived(query))? else {
                return Err(DataFusionError::Plan(
                    "Expected a wildcard projection".into(),
                ));
            };
            let hidden = hidden_columns(&select.from, &plan.input, ctx)?;
            if hidden.is_empty() {
                // An unchanged star must also stop a parent from planning its subtree twice.
                self.expanded.lock().insert(span, vec![item.clone()]);
                continue;
            }
            let dialect = CustomDialectBuilder::new()
                .with_identifier_quote_style('"')
                .with_full_qualified_col(true)
                .build();
            let unparser = Unparser::new(&dialect);
            let mut fields = Vec::new();
            for col in plan.schema.columns() {
                if !hidden.contains(&col) {
                    fields.push(SelectItem::UnnamedExpr(unparser.col_to_sql(&col)?));
                }
            }
            self.expanded.lock().insert(span, fields);
        }
        let _ = ExpandedStars(&self.expanded.lock()).post_visit_select(select);
        Ok(())
    }
}

impl RelationPlanner for StreamWildcards {
    fn plan_relation(
        &self,
        relation: TableFactor,
        ctx: &mut dyn RelationPlannerContext,
    ) -> DFResult<RelationPlanning> {
        let TableFactor::TableFunction {
            expr: Expr::Subquery(mut query),
            alias: None,
        } = relation
        else {
            return Ok(RelationPlanning::Original(Box::new(relation)));
        };
        self.resolve(&mut query.body, ctx)?;
        // The probe needs only the bound schema. Its star must not deduplicate USING keys twice.
        let schema = ctx.plan(derived(query))?.schema().clone();
        let input = LogicalPlan::EmptyRelation(EmptyRelation {
            produce_one_row: false,
            schema: schema.clone(),
        });
        let output = Projection::new_from_schema(Arc::new(input), schema);
        Ok(RelationPlanning::Planned(Box::new(PlannedRelation::new(
            LogicalPlan::Projection(output),
            None,
        ))))
    }
}

// TABLE(subquery) invokes the relation planner with the enclosing CTEs and outer columns in scope.
impl VisitorMut for StreamWildcards {
    type Break = ();

    fn post_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
        // Recursive UNION must stay at the CTE root so DataFusion installs its working table.
        if let Some(with) = &mut query.with
            && with.recursive
        {
            for cte in &mut with.cte_tables {
                unwrap_probe(&mut cte.query);
                if let SetExpr::SetOperation {
                    op: SetOperator::Union,
                    left,
                    right,
                    ..
                } = cte.query.body.as_mut()
                {
                    self.wrap(left, &mut None, cte.query.with.as_ref());
                    self.wrap(right, &mut None, cte.query.with.as_ref());
                } else {
                    self.wrap(
                        &mut cte.query.body,
                        &mut cte.query.order_by,
                        cte.query.with.as_ref(),
                    );
                }
            }
        }
        self.wrap(&mut query.body, &mut query.order_by, query.with.as_ref());
        ControlFlow::Continue(())
    }
}

struct ExpandedStars<'a>(&'a HashMap<Span, Vec<SelectItem>>);

impl VisitorMut for ExpandedStars<'_> {
    type Break = ();

    fn post_visit_select(&mut self, select: &mut Select) -> ControlFlow<Self::Break> {
        let mut projection = Vec::new();
        for item in std::mem::take(&mut select.projection) {
            if let Some(fields) = star_span(&item).and_then(|key| self.0.get(&key)) {
                projection.extend_from_slice(fields);
            } else {
                projection.push(item);
            }
        }
        select.projection = projection;
        ControlFlow::Continue(())
    }
}

pub(super) async fn expand_stream_stars(statement: &mut Statement, sql: &Sql) -> Result<()> {
    let mut probe = statement.clone();
    let mut planner = StreamWildcards::new()?;
    let _ = probe.visit(&mut planner);
    if probe == *statement {
        return Ok(());
    }
    let mut ctx = SessionContext::new_with_config(create_session_config(FileSortOrder::None, 2)?);
    register_udf(&ctx, &sql.org_id)?;
    datafusion_functions_json::register_all(&mut ctx)?;
    register_table(&ctx, sql).await?;
    let planner = Arc::new(planner);
    let mut state = ctx.state();
    state.register_relation_planner(planner.clone())?;
    state
        .statement_to_plan(DFStatement::Statement(Box::new(probe)))
        .await?;
    let _ = statement.visit(&mut ExpandedStars(&planner.expanded.lock()));
    Ok(())
}

/// The canonical function each alias is rewritten to.
pub fn rewriter_alias_target(alias: &str) -> Option<&'static str> {
    match alias {
        "match_all_raw" | "match_all_raw_ignore_case" => Some("match_all"),
        _ => None,
    }
}

/// Turns the user's query into the one that runs, before analysis reads it.
pub fn rewrite_query(statement: &mut Statement, query: &SearchQuery) {
    let _ = statement.visit(&mut CustomValueVisitor::new());
    if query.track_total_hits {
        let _ = statement.visit(&mut TrackTotalHitsVisitor::new());
    }
    let _ = statement.visit(&mut RemoveDashboardAllVisitor::new());
    let _ = statement.visit(&mut MatchAllRawVisitor::new());
}

/// Selects the columns execution needs from a plain query; runs after analysis so they never
/// count as columns the user asked for.
pub fn add_execution_columns(
    statement: &mut Statement,
    schemas: &HashMap<TableReference, Arc<SchemaCache>>,
    search_event_type: &Option<SearchEventType>,
) {
    let _ = statement.visit(&mut AddTimestampVisitor::new());
    if o2_id_is_needed(schemas, search_event_type) {
        let _ = statement.visit(&mut AddO2IdVisitor::new());
    }
}

fn o2_id_is_needed(
    schemas: &HashMap<TableReference, Arc<SchemaCache>>,
    search_event_type: &Option<SearchEventType>,
) -> bool {
    // avoid automatically adding _o2_id for pipeline queries
    !matches!(search_event_type, Some(SearchEventType::DerivedStream))
        && schemas.values().any(|schema| {
            let stream_setting = unwrap_stream_settings(schema.schema());
            stream_setting
                .is_some_and(|setting| setting.store_original_data || setting.index_original_data)
        })
}

// Parentheses alone must not separate an operand from the left projection's field names.
fn prepare_set(body: &mut SetExpr, with: Option<&With>) -> bool {
    match body {
        SetExpr::Select(select) => needs_expansion(select, with),
        SetExpr::SetOperation { left, right, .. } => {
            let left = prepare_set(left, with);
            let right = prepare_set(right, with);
            left || right
        }
        SetExpr::Query(query) if query.with.is_none() => {
            unwrap_probe(query);
            prepare_set(&mut query.body, with)
        }
        _ => false,
    }
}

fn unwrap_probe(query: &mut Query) {
    if let SetExpr::Select(wrapper) = query.body.as_mut()
        && let [source] = wrapper.from.as_mut_slice()
        && let TableFactor::TableFunction {
            expr: Expr::Subquery(inner),
            alias: None,
        } = &mut source.relation
    {
        query.order_by = inner.order_by.take();
        query.body = inner.body.clone();
    }
}

fn needs_expansion(select: &Select, with: Option<&With>) -> bool {
    select
        .projection
        .iter()
        .any(|item| star_span(item).is_some())
        && select.from.iter().any(|from| has_stream_source(from, with))
}

fn has_stream_source(from: &TableWithJoins, with: Option<&With>) -> bool {
    std::iter::once(&from.relation)
        .chain(from.joins.iter().map(|join| &join.relation))
        .any(|source| match source {
            TableFactor::Table {
                name, args: None, ..
            } => {
                // Local CTE outputs already have their visible columns. Wrapping them loses
                // set-operand names.
                let Some(with) = with else {
                    return true;
                };
                let Ok(table) = object_name_to_table_reference(name.clone(), true) else {
                    return true;
                };
                !with.cte_tables.iter().any(|cte| {
                    table
                        == TableReference::bare(
                            IdentNormalizer::default().normalize(cte.alias.name.clone()),
                        )
                })
            }
            TableFactor::NestedJoin {
                table_with_joins, ..
            } => has_stream_source(table_with_joins, with),
            _ => false,
        })
}

fn star_span(item: &SelectItem) -> Option<Span> {
    match item {
        SelectItem::Wildcard(options) | SelectItem::QualifiedWildcard(_, options) => {
            Some(options.wildcard_token.0.span)
        }
        _ => None,
    }
}

fn derived(subquery: Box<Query>) -> TableFactor {
    TableFactor::Derived {
        lateral: false,
        subquery,
        alias: None,
        sample: None,
    }
}

fn hidden_columns(
    from: &[TableWithJoins],
    mut plan: &LogicalPlan,
    ctx: &dyn RelationPlannerContext,
) -> DFResult<Vec<Column>> {
    let mut hidden = Vec::new();
    for (index, table) in from.iter().enumerate().rev() {
        // DataFusion combines comma-separated FROM items with cross joins, left to right.
        let input = if index == 0 {
            plan
        } else {
            let (left, right, _) = source_join(plan)?;
            plan = left;
            right
        };
        hidden.extend(hidden_join(&table.relation, &table.joins, input, ctx)?);
    }
    Ok(hidden)
}

fn hidden_join(
    source: &TableFactor,
    joins: &[SqlJoin],
    plan: &LogicalPlan,
    ctx: &dyn RelationPlannerContext,
) -> DFResult<Vec<Column>> {
    if let Some((last, previous)) = joins.split_last() {
        let (left, right, schema) = source_join(plan)?;
        let mut hidden = hidden_join(source, previous, left, ctx)?;
        hidden.extend(hidden_join(&last.relation, &[], right, ctx)?);
        // Each join determines which input columns survive. Aliases preserve slots but can rename
        // them.
        let mut output = Vec::new();
        for ((relation, field), slot) in schema.iter().zip(plan.schema().iter()) {
            if hidden
                .iter()
                .any(|col| col.relation.as_ref() == relation && &col.name == field.name())
            {
                output.push(Column::from(slot));
            }
        }
        return Ok(output);
    }
    match source {
        TableFactor::Table {
            name, args: None, ..
        } => {
            let table = ctx.object_name_to_table_reference(name.clone())?;
            if ctx.get_cte(&table).is_some() {
                return Ok(Vec::new());
            }
            let schema = ctx.context_provider().get_table_source(table)?.schema();
            let mut hidden = Vec::new();
            for (field, slot) in schema.fields().iter().zip(plan.schema().iter()) {
                if field.name() == ORIGINAL_DATA_COL_NAME {
                    hidden.push(Column::from(slot));
                }
            }
            Ok(hidden)
        }
        TableFactor::NestedJoin {
            table_with_joins: nested,
            ..
        } => hidden_join(&nested.relation, &nested.joins, plan, ctx),
        _ => Ok(Vec::new()),
    }
}

fn source_join(plan: &LogicalPlan) -> DFResult<(&LogicalPlan, &LogicalPlan, &DFSchema)> {
    match plan.inputs().as_slice() {
        [left, right] => Ok((left, right, plan.schema())),
        [input] => source_join(input),
        _ => Err(DataFusionError::Plan(
            "Expected a joined wildcard source".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use arrow_schema::{DataType, Field, Schema};
    use datafusion::datasource::empty::EmptyTable;

    use super::*;

    #[derive(Debug, Default)]
    struct CountTablePlans(AtomicUsize);

    impl RelationPlanner for CountTablePlans {
        fn plan_relation(
            &self,
            relation: TableFactor,
            _: &mut dyn RelationPlannerContext,
        ) -> DFResult<RelationPlanning> {
            if let TableFactor::Table { name, .. } = &relation
                && name.to_string() == "logs_a"
            {
                self.0.fetch_add(1, Ordering::Relaxed);
            }
            Ok(RelationPlanning::Original(Box::new(relation)))
        }
    }

    async fn count_base_plans(prefix: &str, star: &str, suffix: &str) -> DFResult<Vec<usize>> {
        let ctx = SessionContext::new();
        let schema = Schema::new(vec![Field::new(
            ORIGINAL_DATA_COL_NAME,
            DataType::Utf8,
            true,
        )]);
        ctx.register_table("logs_a", Arc::new(EmptyTable::new(Arc::new(schema))))?;
        let mut sql = "SELECT _original FROM logs_a".to_string();
        let mut counts = Vec::new();
        for _ in 0..=5 {
            let mut statement =
                Parser::parse_sql(&PostgreSqlDialect {}, &format!("{prefix}{sql}"))?.remove(0);
            let mut planner = StreamWildcards::new()?;
            let _ = statement.visit(&mut planner);
            let counter = Arc::new(CountTablePlans::default());
            let mut state = ctx.state();
            state.register_relation_planner(counter.clone())?;
            state.register_relation_planner(Arc::new(planner))?;
            let plan = state
                .statement_to_plan(DFStatement::Statement(Box::new(statement)))
                .await?;
            assert_eq!(plan.schema().fields()[0].name(), ORIGINAL_DATA_COL_NAME);
            counts.push(counter.0.load(Ordering::Relaxed));
            sql = format!("SELECT {star} FROM ({sql}) s{suffix}");
        }
        Ok(counts)
    }

    #[tokio::test]
    async fn derived_stars_plan_the_base_table_once() -> DFResult<()> {
        assert_eq!(count_base_plans("", "*", "").await?, [1; 6]);
        Ok(())
    }

    #[tokio::test]
    async fn unchanged_join_stars_bound_base_table_plans() -> DFResult<()> {
        let counts =
            count_base_plans("WITH v AS (SELECT 1 AS id) ", "s.*", " CROSS JOIN v").await?;
        assert!(
            counts
                .iter()
                .enumerate()
                .all(|(depth, &n)| (1..=depth + 1).contains(&n)),
            "{counts:?}"
        );
        Ok(())
    }
}
