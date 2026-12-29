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
    extract::{MatchedPath, Request},
    http::{HeaderValue, header::CACHE_CONTROL},
    middleware::Next,
    response::Response,
};

/// The route templates of the on-call API, which stand below any base URI.
const ONCALL_ROUTES: [&str; 3] = [
    "/api/{org_id}/oncall/",
    "/api/v2/{org_id}/oncall/",
    "/api/v1/mobile/",
];

/// Keeps every on-call API answer, refusals included, out of phone, browser and proxy caches.
pub async fn oncall_no_store_middleware(request: Request, next: Next) -> Response {
    // The matched route, not the path: a stream may be named `oncall`.
    let no_store = request
        .extensions()
        .get::<MatchedPath>()
        .is_some_and(|route| ONCALL_ROUTES.iter().any(|r| route.as_str().contains(r)));
    let mut response = next.run(request).await;
    if no_store {
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

#[cfg(test)]
mod tests {
    use axum::{Router, body::Body, middleware::from_fn, routing::get};
    use tower::ServiceExt;

    use super::*;

    /// O4: the matched route decides, so a stream or an org named `oncall` keeps its own header.
    #[tokio::test]
    async fn test_only_an_oncall_route_says_no_store() {
        let own = || async { ([(CACHE_CONTROL, "max-age=60")], "") };
        let app = Router::new()
            .route("/api/{org_id}/oncall/my/teams", get(own))
            .route("/api/{org_id}/{stream_name}/_values", get(own))
            .route("/api/{org_id}/{stream_name}/_around", get(async || ""))
            .route("/api/v2/{org_id}/oncall/ack", get(own))
            .route("/api/v2/{org_id}/alerts", get(own))
            .route("/api/v1/mobile/receipts", get(own))
            .layer(from_fn(oncall_no_store_middleware));
        let based = Router::new().nest("/o2", app.clone());
        for (path, want) in [
            ("/api/acme/oncall/my/teams", Some("no-store")),
            ("/api/v2/acme/oncall/ack", Some("no-store")),
            ("/api/v1/mobile/receipts", Some("no-store")),
            ("/api/acme/oncall/_values", Some("max-age=60")),
            ("/api/acme/oncall/_around", None),
            ("/api/v2/oncall/alerts", Some("max-age=60")),
        ] {
            for (app, base) in [(&app, ""), (&based, "/o2")] {
                let uri = format!("{base}{path}");
                let request = Request::builder().uri(&uri).body(Body::empty()).unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), 200, "{uri}");
                let got = response.headers().get(CACHE_CONTROL);
                assert_eq!(got.map(|v| v.to_str().unwrap()), want, "{uri}");
            }
        }
    }
}
