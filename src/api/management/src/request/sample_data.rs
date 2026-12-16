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

use axum::{Json, extract::Path, response::Response};

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    service::sample_data::{self, PutSampleDataRequest, SampleDataError, SampleDataState},
};

pub async fn get(Path(org_id): Path<String>) -> Response {
    match sample_data::get(&org_id).await {
        Ok(state) => MetaHttpResponse::json(state),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn put(Path(org_id): Path<String>, Json(req): Json<PutSampleDataRequest>) -> Response {
    match sample_data::put(&org_id, req).await {
        Ok(state) => MetaHttpResponse::json(state),
        Err(e @ SampleDataError::Invalid(_)) => MetaHttpResponse::bad_request(e),
        Err(SampleDataError::Store(e)) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn delete(Path(org_id): Path<String>) -> Response {
    match sample_data::delete(&org_id).await {
        Ok(()) => MetaHttpResponse::json(SampleDataState::default()),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::*;

    #[tokio::test]
    async fn put_with_a_window_that_does_not_move_forward_is_400() {
        for (start_time, end_time) in [(200, 100), (100, 100)] {
            let req = PutSampleDataRequest {
                start_time,
                end_time,
            };
            let resp = put(Path("default".to_string()), Json(req)).await;
            assert_eq!(
                resp.status(),
                StatusCode::BAD_REQUEST,
                "{start_time}..{end_time}"
            );
        }
    }
}
