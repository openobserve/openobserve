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

use std::{fmt::Display, ops::ControlFlow, sync::Arc};

use config::{ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME, meta::search::SearchEventType};
use datafusion::{
    common::{DFSchema, TableReference},
    logical_expr::{LogicalPlan, Projection},
    prelude::SessionContext,
    sql::planner::{IdentNormalizer, object_name_to_table_reference},
};
use hashbrown::HashMap;
use infra::{
    errors::Result,
    schema::{SchemaCache, unwrap_stream_settings},
};
use itertools::Itertools;
use proto::cluster_rpc::SearchQuery;
use sqlparser::ast::{
    Expr, Ident, Query, Select, SelectItem, SelectItemQualifiedWildcardKind as Star, Statement,
    TableAlias, TableFactor, TableWithJoins, VisitMut, VisitorMut,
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

struct StreamWildcards<'a> {
    schemas: &'a HashMap<TableReference, Arc<SchemaCache>>,
    projections: HashMap<String, Projection>,
    scopes: Vec<QueryScope>,
}

impl<'a> StreamWildcards<'a> {
    fn ctes(&self) -> impl Iterator<Item = &(TableReference, String)> {
        self.scopes.iter().flat_map(|scope| &scope.visible)
    }

    fn collect_streams(
        &self,
        from: &TableWithJoins,
        streams: &mut Vec<StreamBinding<'a>>,
    ) -> ControlFlow<String> {
        let sources =
            std::iter::once(&from.relation).chain(from.joins.iter().map(|join| &join.relation));
        for source in sources {
            match source {
                TableFactor::Table { name, alias, .. } => {
                    let Ok(table) = object_name_to_table_reference(name.clone(), true) else {
                        continue;
                    };
                    let Some(schema) = self.schemas.get(&table) else {
                        continue;
                    };
                    if !schema.contains_field(ORIGINAL_DATA_COL_NAME)
                        || self.ctes().any(|(name, _)| name == &table)
                    {
                        continue;
                    }
                    let mut binding = StreamBinding {
                        table,
                        original: ORIGINAL_DATA_COL_NAME.to_string(),
                        direct: Some(schema),
                    };
                    if let Some(alias) = alias {
                        if alias.columns.is_empty() {
                            binding.table = alias_table(alias);
                        } else if !binding.rename(alias, self.projection("1", name)?.input.schema())
                        {
                            continue;
                        }
                    }
                    streams.push(binding);
                }
                TableFactor::NestedJoin {
                    table_with_joins,
                    alias,
                } => {
                    let mut inner = Vec::new();
                    self.collect_streams(table_with_joins, &mut inner)?;
                    if let Some(alias) = alias
                        && !inner.is_empty()
                    {
                        let schema = self.projection("1", table_with_joins)?.input.schema();
                        inner.retain_mut(|stream| stream.rename(alias, schema));
                    }
                    streams.extend(inner);
                }
                _ => {}
            }
        }
        ControlFlow::Continue(())
    }

    fn projection(
        &self,
        item: impl Display,
        from: impl Display,
    ) -> ControlFlow<String, &Projection> {
        // DataFusion resolves positional aliases, USING keys and which sides of a join survive.
        let mut query = format!("SELECT {item} FROM {from}");
        let definitions = self.ctes().map(|(_, sql)| sql).join(", ");
        if !definitions.is_empty() {
            let recursive = if self.scopes.iter().any(|s| s.recursive) {
                "RECURSIVE "
            } else {
                ""
            };
            query = format!("WITH {recursive}{definitions} {query}");
        }
        match self.projections.get(&query) {
            Some(schema) => ControlFlow::Continue(schema),
            None => ControlFlow::Break(query),
        }
    }
}

impl VisitorMut for StreamWildcards<'_> {
    type Break = String;

    fn pre_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
        let aliases = query
            .with
            .iter()
            .flat_map(|with| &with.cte_tables)
            .map(|cte| cte.alias.clone())
            .collect();
        self.scopes.push(QueryScope {
            recursive: query.with.as_ref().is_some_and(|w| w.recursive),
            aliases,
            visible: Vec::new(),
        });
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
        self.scopes.pop();
        // sqlparser visits WITH definitions in order before the query body. A CTE can shadow its
        // input.
        if let Some(parent) = self.scopes.last_mut()
            && let Some(alias) = parent.aliases.pop_front()
        {
            let name = alias_table(&alias);
            parent.visible.push((name, format!("{alias} AS ({query})")));
        }
        ControlFlow::Continue(())
    }

    fn post_visit_select(&mut self, select: &mut Select) -> ControlFlow<Self::Break> {
        if !select.projection.iter().any(|item| {
            matches!(
                item,
                SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(..)
            )
        }) {
            return ControlFlow::Continue(());
        }
        let mut streams = Vec::new();
        for from in &select.from {
            self.collect_streams(from, &mut streams)?;
        }
        if streams.is_empty() {
            return ControlFlow::Continue(());
        }
        let single = matches!(select.from.as_slice(), [from] if from.joins.is_empty() && matches!(from.relation, TableFactor::Table {..}));
        let mut projection = Vec::new();
        for item in &select.projection {
            let source = match item {
                SelectItem::Wildcard(_) => streams.first(),
                SelectItem::QualifiedWildcard(Star::ObjectName(name), _) => {
                    object_name_to_table_reference(name.clone(), true)
                        .ok()
                        .and_then(|table| streams.iter().find(|s| s.table == table))
                }
                _ => None,
            };
            let Some(source) = source else {
                projection.push(item.clone());
                continue;
            };
            if let Some(schema) = source.direct
                && (single || matches!(item, SelectItem::QualifiedWildcard(..)))
            {
                for field in schema.schema().fields() {
                    if !matches!(
                        field.name().as_str(),
                        ORIGINAL_DATA_COL_NAME | ALL_VALUES_COL_NAME
                    ) {
                        projection.push(column_item(Some(&source.table), field.name()));
                    }
                }
                continue;
            }
            let plan = self.projection(item, select.from.iter().format(", "))?;
            for (relation, field) in plan.schema.iter() {
                if !streams
                    .iter()
                    .any(|s| relation == Some(&s.table) && field.name() == &s.original)
                {
                    projection.push(column_item(relation, field.name()));
                }
            }
        }
        select.projection = projection;
        ControlFlow::Continue(())
    }
}

struct StreamBinding<'a> {
    table: TableReference,
    original: String,
    direct: Option<&'a SchemaCache>,
}

impl StreamBinding<'_> {
    // An alias binds positions before wildcard expansion. A semi or anti join can discard the
    // source.
    fn rename(&mut self, alias: &TableAlias, input: &DFSchema) -> bool {
        let Some(index) = input.index_of_column_by_name(Some(&self.table), &self.original) else {
            return false;
        };
        if let Some(column) = alias.columns.get(index) {
            self.original = IdentNormalizer::default().normalize(column.name.clone());
        }
        self.table = alias_table(alias);
        self.direct = None;
        true
    }
}

struct QueryScope {
    recursive: bool,
    aliases: std::collections::VecDeque<TableAlias>,
    visible: Vec<(TableReference, String)>,
}

pub(super) async fn expand_stream_stars(statement: &mut Statement, sql: &Sql) -> Result<()> {
    let mut stars = StreamWildcards {
        schemas: &sql.schemas,
        projections: HashMap::new(),
        scopes: Vec::new(),
    };
    let ControlFlow::Break(mut query) = statement.visit(&mut stars) else {
        return Ok(());
    };
    let mut ctx = SessionContext::new_with_config(create_session_config(FileSortOrder::None, 2)?);
    register_udf(&ctx, &sql.org_id)?;
    datafusion_functions_json::register_all(&mut ctx)?;
    register_table(&ctx, sql).await?;
    loop {
        let LogicalPlan::Projection(projection) = ctx.state().create_logical_plan(&query).await?
        else {
            return Err(datafusion::error::DataFusionError::Plan(
                "Expected a SELECT projection".into(),
            )
            .into());
        };
        stars.projections.insert(query, projection);
        stars.scopes.clear();
        match statement.visit(&mut stars) {
            ControlFlow::Break(next) => query = next,
            ControlFlow::Continue(()) => return Ok(()),
        }
    }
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

fn alias_table(alias: &TableAlias) -> TableReference {
    TableReference::bare(IdentNormalizer::default().normalize(alias.name.clone()))
}

fn column_item(table: Option<&TableReference>, name: &str) -> SelectItem {
    let field = Ident::with_quote('"', name);
    let Some(table) = table else {
        return SelectItem::UnnamedExpr(Expr::Identifier(field));
    };
    let mut idents = [table.catalog(), table.schema(), Some(table.table())]
        .into_iter()
        .flatten()
        .map(|part| Ident::with_quote('"', part))
        .collect::<Vec<_>>();
    idents.push(field);
    SelectItem::UnnamedExpr(Expr::CompoundIdentifier(idents))
}
