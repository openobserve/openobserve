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

pub mod bloom_pruner;
pub mod datafusion;
pub mod file_cache;
pub mod index;
pub mod inspector;
pub mod merge;
pub mod sql;
pub mod tantivy;
pub mod types;
pub mod utils;

pub use config::meta::search::CAPPED_RESULTS_MSG;
use config::meta::sql::OrderBy;

/// Audit context for search operations
#[derive(Debug, Clone)]
pub struct AuditContext {
    pub method: String,
    pub path: String,
    pub query_params: String,
    pub body: String,
}

/// Strategy for sorting search results
#[derive(Debug, Clone)]
pub enum SortStrategy {
    SqlOrderBy,
    FallbackColumn(String, OrderBy),
    AutoDetermine(String, bool), // (column, is_string)
    NoSort,
}
