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
use datafusion::{common::TableReference, sql::planner::object_name_to_table_reference};
use hashbrown::HashMap;
use infra::schema::{SchemaCache, unwrap_stream_settings};
use proto::cluster_rpc::SearchQuery;
use sqlparser::ast::{
    Expr, Ident, ObjectName, Select, SelectItem, SelectItemQualifiedWildcardKind as Star,
    Statement, TableFactor, VisitMut, VisitorMut,
};

use self::{
    add_o2_id::AddO2IdVisitor, add_timestamp::AddTimestampVisitor,
    custom_value::CustomValueVisitor, match_all_raw::MatchAllRawVisitor,
    remove_dashboard_placeholder::RemoveDashboardAllVisitor,
    track_total_hits::TrackTotalHitsVisitor,
};

/// Function names that are valid user-facing SQL but appear in NO registry,
/// because a rewriter desugars them before planning.
///
/// Exported so the function catalog served to the query editor can union them
/// in. Built from `registered_function_names()` alone, the catalog would
/// silently drop functions users rely on today.
pub const REWRITER_FUNCTION_ALIASES: &[&str] = &["match_all_raw", "match_all_raw_ignore_case"];

// An explicit reference keeps _original bindable. Only stars on its base stream must omit it.
pub(super) struct StreamWildcards<'a>(pub &'a HashMap<TableReference, Arc<SchemaCache>>);

impl StreamWildcards<'_> {
    fn expand(
        &self,
        source: &TableFactor,
        qualifier: Option<&ObjectName>,
        out: &mut Vec<SelectItem>,
    ) {
        let (name, schema) = match source {
            TableFactor::Table { name, alias, .. } => {
                let table = object_name_to_table_reference(name.clone(), true);
                let schema = table.as_ref().ok().and_then(|t| self.0.get(t));
                let qualifier = alias
                    .as_ref()
                    .map_or_else(|| name.clone(), |a| ObjectName::from(a.name.clone()));
                (qualifier, schema)
            }
            TableFactor::Derived {
                alias: Some(alias), ..
            } => (ObjectName::from(alias.name.clone()), None),
            _ => return,
        };
        if qualifier.is_some_and(|q| !same_relation(&name, q)) {
            return;
        }
        let Some(schema) = schema.filter(|s| s.contains_field(ORIGINAL_DATA_COL_NAME)) else {
            out.push(SelectItem::QualifiedWildcard(
                Star::ObjectName(name),
                Default::default(),
            ));
            return;
        };
        let prefix = name
            .0
            .iter()
            .filter_map(|p| p.as_ident().cloned())
            .collect::<Vec<_>>();
        for field in schema.schema().fields() {
            if matches!(
                field.name().as_str(),
                ORIGINAL_DATA_COL_NAME | ALL_VALUES_COL_NAME
            ) {
                continue;
            }
            let mut idents = prefix.clone();
            idents.push(Ident::with_quote('"', field.name()));
            out.push(SelectItem::UnnamedExpr(Expr::CompoundIdentifier(idents)));
        }
    }
}

impl VisitorMut for StreamWildcards<'_> {
    type Break = ();

    fn pre_visit_select(&mut self, select: &mut Select) -> ControlFlow<Self::Break> {
        let mut projection = Vec::new();
        for item in std::mem::take(&mut select.projection) {
            let qualifier = match &item {
                SelectItem::Wildcard(_) => None,
                SelectItem::QualifiedWildcard(Star::ObjectName(name), _) => Some(name),
                _ => {
                    projection.push(item);
                    continue;
                }
            };
            let start = projection.len();
            for from in &select.from {
                self.expand(&from.relation, qualifier, &mut projection);
                for join in &from.joins {
                    self.expand(&join.relation, qualifier, &mut projection);
                }
            }
            if projection.len() == start {
                projection.push(item);
            }
        }
        select.projection = projection;
        ControlFlow::Continue(())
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

fn same_relation(name: &ObjectName, qualifier: &ObjectName) -> bool {
    let Ok(name) = object_name_to_table_reference(name.clone(), true) else {
        return false;
    };
    let Ok(qualifier) = object_name_to_table_reference(qualifier.clone(), true) else {
        return false;
    };
    name.resolved_eq(&qualifier)
}
