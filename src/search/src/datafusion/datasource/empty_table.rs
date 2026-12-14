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

use async_trait::async_trait;
use config::{ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME};
use datafusion::{
    arrow::datatypes::SchemaRef,
    catalog::Session,
    common::{Result, project_schema, utils::get_at_indices},
    datasource::{TableProvider, TableType},
    logical_expr::TableProviderFilterPushDown,
    physical_plan::ExecutionPlan,
    prelude::Expr,
};

use crate::datafusion::{physical_plan::empty_exec::NewEmptyExec, sort_order::FileSortOrder};

/// An empty plan that is useful for testing and generating plans
/// without mapping them to actual data.
#[derive(Debug, Clone)]
pub struct NewEmptyTable {
    name: String,
    schema: SchemaRef,
    sql_projection: Option<(SchemaRef, Vec<usize>)>,
    partitions: usize,
    pub sort_order: FileSortOrder,
}

impl NewEmptyTable {
    /// Initialize a new `EmptyTable` from a schema.
    pub fn new(name: &str, schema: SchemaRef) -> Self {
        Self {
            name: name.to_string(),
            sql_projection: None,
            schema,
            partitions: 1,
            sort_order: FileSortOrder::None,
        }
    }

    // The follower needs full-text inputs even when SQL cannot bind them.
    pub(crate) fn with_sql_columns(
        mut self,
        columns: Option<&hashbrown::HashSet<String>>,
    ) -> Result<Self> {
        let mut hidden = Vec::new();
        if let Some((index, _)) = self.schema.fields().find(ALL_VALUES_COL_NAME) {
            hidden.push(index);
        }
        if !columns.is_some_and(|names| names.contains(ORIGINAL_DATA_COL_NAME))
            && let Some((index, _)) = self.schema.fields().find(ORIGINAL_DATA_COL_NAME)
        {
            hidden.push(index);
        }
        if !hidden.is_empty() {
            let visible = (0..self.schema.fields().len())
                .filter(|i| !hidden.contains(i))
                .collect::<Vec<_>>();
            self.sql_projection = Some((Arc::new(self.schema.project(&visible)?), visible));
        }
        Ok(self)
    }

    /// Creates a new EmptyTable with specified partition number.
    pub fn with_partitions(mut self, partitions: usize) -> Self {
        self.partitions = partitions;
        self
    }

    /// Creates a new EmptyTable with the physical sort order of the backing files.
    pub fn with_sort_order(mut self, sort_order: FileSortOrder) -> Self {
        self.sort_order = sort_order;
        self
    }
}

#[async_trait]
impl TableProvider for NewEmptyTable {
    fn schema(&self) -> SchemaRef {
        self.sql_projection
            .as_ref()
            .map_or(&self.schema, |(schema, _)| schema)
            .clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        _state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        _limit: Option<usize>, // limit is not supported for empty table
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // Follower projections index the full scan schema, including when SQL requests all fields.
        let mapped;
        let projection = match (&self.sql_projection, projection) {
            (Some((_, visible)), Some(indices)) => {
                mapped = get_at_indices(visible, indices)?;
                Some(mapped.as_slice())
            }
            (Some((_, visible)), None) => Some(visible.as_slice()),
            (None, projection) => projection,
        };
        let projected_schema = project_schema(&self.schema, projection)?;
        Ok(Arc::new(
            NewEmptyExec::new(
                &self.name,
                projected_schema,
                projection,
                filters,
                None,
                self.sort_order,
                self.schema.clone(),
            )
            .with_partitions(self.partitions),
        ))
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> Result<Vec<TableProviderFilterPushDown>> {
        Ok(vec![TableProviderFilterPushDown::Inexact; filters.len()])
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::{
        arrow::datatypes::{DataType, Field, Schema},
        datasource::{TableProvider, TableType},
        logical_expr::TableProviderFilterPushDown,
        scalar::ScalarValue,
    };

    use super::*;

    fn test_schema() -> SchemaRef {
        Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]))
    }

    #[test]
    fn test_new_defaults() {
        let table = NewEmptyTable::new("test", test_schema());
        assert_eq!(table.sort_order, FileSortOrder::None);
    }

    #[test]
    fn test_with_sort_order() {
        let table =
            NewEmptyTable::new("test", test_schema()).with_sort_order(FileSortOrder::TimestampDesc);
        assert_eq!(table.sort_order, FileSortOrder::TimestampDesc);
    }

    #[test]
    fn test_with_partitions() {
        let table = NewEmptyTable::new("test", test_schema()).with_partitions(4);
        assert_eq!(table.partitions, 4);
    }

    #[test]
    fn test_schema_returns_correct_schema() {
        let schema = test_schema();
        let table = NewEmptyTable::new("test", schema.clone());
        assert_eq!(table.schema().fields().len(), 1);
        assert_eq!(table.schema().field(0).name(), "id");
    }

    #[test]
    fn test_table_type_is_base() {
        let table = NewEmptyTable::new("test", test_schema());
        assert_eq!(table.table_type(), TableType::Base);
    }

    #[test]
    fn test_supports_filters_pushdown_inexact() {
        let table = NewEmptyTable::new("test", test_schema());
        let dummy_expr = Expr::Literal(ScalarValue::Boolean(Some(true)), None);
        let filters = vec![&dummy_expr];
        let result = table.supports_filters_pushdown(&filters).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], TableProviderFilterPushDown::Inexact);
    }

    #[test]
    fn test_supports_filters_pushdown_empty() {
        let table = NewEmptyTable::new("test", test_schema());
        let result = table.supports_filters_pushdown(&[]).unwrap();
        assert!(result.is_empty());
    }
}
