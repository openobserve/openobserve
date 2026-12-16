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

//! Response shapes of the service identity routes, for OpenAPI; times are Unix microseconds.

use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;

/// `POST /service_identity/aliases/_bulk`.
#[derive(Serialize, ToSchema)]
pub struct AliasBulkResult {
    pub changed: usize,
    /// Pass it to `_undo` to restore the rows.
    pub batch_id: String,
    pub skipped_collisions: usize,
    /// Display-name collisions that kept rows from being accepted.
    #[schema(value_type = Vec<Object>)]
    pub collisions: Vec<Value>,
    pub env_separation: bool,
    /// The filter matched more rows than one request changes.
    pub truncated: bool,
}
