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

use config::{ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME, meta::search::SearchEventType};
use datafusion::{
    common::{Column, TableReference},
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
    joins: HashMap<String, Vec<Column>>,
    ctes: Vec<String>,
}

impl<'a> StreamWildcards<'a> {
    fn collect_streams(
        &self,
        from: &TableWithJoins,
        scope: Option<&TableAlias>,
        streams: &mut HashMap<TableReference, &'a SchemaCache>,
    ) {
        let sources = std::iter::once(&from.relation).chain(from.joins.iter().map(|j| &j.relation));
        for source in sources {
            match source {
                TableFactor::Table { name, alias, .. } => {
                    let Ok(table) = object_name_to_table_reference(name.clone(), true) else {
                        continue;
                    };
                    let Some(schema) = self.schemas.get(&table) else {
                        continue;
                    };
                    if !schema.contains_field(ORIGINAL_DATA_COL_NAME) {
                        continue;
                    }
                    let name = scope.or(alias.as_ref()).map_or(table, |a| {
                        TableReference::bare(IdentNormalizer::default().normalize(a.name.clone()))
                    });
                    streams.insert(name, schema);
                }
                TableFactor::NestedJoin {
                    table_with_joins,
                    alias,
                } => {
                    self.collect_streams(table_with_joins, scope.or(alias.as_ref()), streams);
                }
                _ => {}
            }
        }
    }

    fn join_columns(
        &self,
        item: &SelectItem,
        from: &[TableWithJoins],
    ) -> ControlFlow<String, &[Column]> {
        // DataFusion owns USING keys, join output sides and unnamed derived tables.
        let mut query = format!("SELECT {item} FROM {}", from.iter().format(", "));
        if !self.ctes.is_empty() {
            query = format!("WITH {} {query}", self.ctes.join(", "));
        }
        match self.joins.get(&query) {
            Some(columns) => ControlFlow::Continue(columns),
            None => ControlFlow::Break(query),
        }
    }
}

impl VisitorMut for StreamWildcards<'_> {
    type Break = String;

    fn pre_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
        if let Some(with) = &query.with {
            self.ctes
                .push(with.cte_tables.iter().format(", ").to_string());
        }
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
        if query.with.is_some() {
            self.ctes.pop();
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
        let mut streams = HashMap::new();
        for from in &select.from {
            self.collect_streams(from, None, &mut streams);
        }
        if streams.is_empty() {
            return ControlFlow::Continue(());
        }
        let plain = matches!(select.from.as_slice(), [TableWithJoins {relation: TableFactor::Table {..}, joins}] if joins.is_empty());
        let mut projection = Vec::new();
        for item in &select.projection {
            let source = match item {
                SelectItem::Wildcard(_) => streams.iter().next(),
                SelectItem::QualifiedWildcard(Star::ObjectName(name), _) => {
                    object_name_to_table_reference(name.clone(), true)
                        .ok()
                        .and_then(|table| streams.get_key_value(&table))
                }
                _ => None,
            };
            let Some((table, schema)) = source else {
                projection.push(item.clone());
                continue;
            };
            if plain {
                for field in schema.schema().fields() {
                    if !matches!(
                        field.name().as_str(),
                        ORIGINAL_DATA_COL_NAME | ALL_VALUES_COL_NAME
                    ) {
                        projection.push(column_item(Some(table), field.name()));
                    }
                }
                continue;
            }
            for col in self.join_columns(item, &select.from)? {
                if col.name == ORIGINAL_DATA_COL_NAME
                    && col
                        .relation
                        .as_ref()
                        .is_some_and(|t| streams.contains_key(t))
                {
                    continue;
                }
                projection.push(column_item(col.relation.as_ref(), &col.name));
            }
        }
        select.projection = projection;
        ControlFlow::Continue(())
    }
}

pub(super) async fn expand_stream_stars(statement: &mut Statement, sql: &Sql) -> Result<()> {
    let mut stars = StreamWildcards {
        schemas: &sql.schemas,
        joins: HashMap::new(),
        ctes: Vec::new(),
    };
    let ControlFlow::Break(mut query) = statement.visit(&mut stars) else {
        return Ok(());
    };
    let mut ctx = SessionContext::new_with_config(create_session_config(FileSortOrder::None, 2)?);
    register_udf(&ctx, &sql.org_id)?;
    datafusion_functions_json::register_all(&mut ctx)?;
    register_table(&ctx, sql).await?;
    loop {
        let plan = ctx.state().create_logical_plan(&query).await?;
        stars.joins.insert(query, plan.schema().columns());
        stars.ctes.clear();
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
