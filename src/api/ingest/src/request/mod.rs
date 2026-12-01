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

pub mod clusters;
pub mod datadog;
pub mod logs;
pub mod metrics;
pub mod profiles;
pub mod rum;

/// An expired trial is the only quota answer; no other refusal should read as a quota problem.
pub(crate) fn ingestion_not_allowed_response(e: infra::errors::Error) -> axum::response::Response {
    use axum::{http::StatusCode, response::IntoResponse};

    let status = if matches!(e, infra::errors::Error::TrialPeriodExpired) {
        StatusCode::TOO_MANY_REQUESTS
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        axum::Json(crate::common::meta::http::HttpResponse::error(status, e)),
    )
        .into_response()
}

/// A logs write that failed after admission still returns `Ok`, so its status is read here:
/// the write's own status (503 overload, 400 bad batch), else 500.
pub(crate) fn failed_write_status(
    resp: &ingestion_common::IngestionResponse,
) -> Option<axum::http::StatusCode> {
    use axum::http::StatusCode;

    resp.write_failed.then(|| {
        resp.write_status
            .and_then(|status| StatusCode::from_u16(status).ok())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
    })
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use ingestion_common::IngestionResponse;

    use super::*;

    #[test]
    fn a_failed_write_answers_its_own_status_and_a_clean_one_none() {
        let written = IngestionResponse::new(200, vec![]);
        assert_eq!(failed_write_status(&written), None);
        let status =
            |s| failed_write_status(&written.clone().with_write_failed(true).with_write_status(s));
        assert_eq!(status(Some(503)), Some(StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(status(Some(400)), Some(StatusCode::BAD_REQUEST));
        assert_eq!(status(None), Some(StatusCode::INTERNAL_SERVER_ERROR));
    }
}
