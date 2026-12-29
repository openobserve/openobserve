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

use config::{meta::stream::StreamParams, utils::schema::format_stream_name};
use infra::errors::Result;

// format stream name
pub async fn get_formatted_stream_name(params: StreamParams) -> Result<String> {
    let stream_name = params.stream_name.to_string();
    let schema = infra::schema::get_cache(&params.org_id, &stream_name, params.stream_type).await?;
    Ok(if schema.fields_map().is_empty() {
        format_stream_name(stream_name)
    } else {
        stream_name
    })
}
