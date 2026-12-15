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

use axum::{
    extract::{Path, Query},
    response::Response,
};
use hashbrown::HashMap;
use o2_enterprise::enterprise::cloud::billings::MeteringProvider;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

pub async fn get_org_usage(
    Path((org_id, query_range)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Ok(billings) =
        o2_enterprise::enterprise::cloud::customer_billings::get_by_org_id(&org_id).await
    {
        // if subscription is present, and stripe is provider , and range is cycle and subscription
        // id is present, we will try to get the cycle based usage
        if let Some(b) = billings.first()
            && b.provider == MeteringProvider::Stripe
            && let Some(id) = &b.customer_id
        {
            match o2_enterprise::enterprise::cloud::billings::get_metering_details(&org_id, id)
                .await
            {
                Ok(v) => {
                    return MetaHttpResponse::json(serde_json::json!({
                        "price_details":v
                    }));
                }
                Err(e) => {
                    return MetaHttpResponse::internal_error(format!(
                        "error getting metering details : {e}"
                    ));
                }
            }
        }
    }
    MetaHttpResponse::json(serde_json::json!({
        "price_details": serde_json::Value::Null,
    }))
}
