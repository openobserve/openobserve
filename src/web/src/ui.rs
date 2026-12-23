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

use std::io::Read;

use axum::{
    Router,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use flate2::read::GzDecoder;

use crate::{UiFile, asset};

/// Serve static files from embedded web assets
pub async fn serve(Path(path): Path<String>, headers: HeaderMap) -> impl IntoResponse {
    let mut resp = serve_file(&path, accepts_gzip(&headers));
    // The viewer page's URL holds the link's slug, a bearer secret, as the data routes' URLs do.
    if path.starts_with("public/dashboards/") {
        let headers = resp.headers_mut();
        headers.insert(
            "x-robots-tag",
            HeaderValue::from_static("noindex, nofollow"),
        );
        headers.insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
    }
    // The OAuth consent pages must never render inside another site's frame (clickjacking).
    if path.starts_with("oauth/") {
        let headers = resp.headers_mut();
        headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("frame-ancestors 'none'"),
        );
    }
    resp
}

/// Whether the client takes gzip: `gzip` or `*` is listed and not refused with `q=0`.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    let mut any = false;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        for item in value.to_str().unwrap_or_default().split(',') {
            let mut parts = item.split(';').map(str::trim);
            let name = parts.next().unwrap_or_default();
            let allowed = !parts
                .filter_map(|p| p.strip_prefix("q=").or_else(|| p.strip_prefix("Q=")))
                .any(|q| q.parse::<f32>().is_ok_and(|q| q == 0.0));
            if name.eq_ignore_ascii_case("gzip") {
                return allowed;
            }
            any |= name == "*" && allowed;
        }
    }
    any
}

fn gunzip(data: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut plain = Vec::new();
    GzDecoder::new(data).read_to_end(&mut plain)?;
    Ok(plain)
}

fn serve_file(path: &str, gzip_ok: bool) -> Response {
    let mut file_path = path;

    // For SPA routing, serve index.html for non-asset paths
    if !file_path.starts_with("src/")
        && !file_path.starts_with("assets/")
        && !file_path.starts_with("monacoeditorwork/")
        && !file_path.eq("favicon.ico")
    {
        file_path = "index.html";
    }

    match asset(file_path) {
        Some(file) => file_response(file_path, file, gzip_ok),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("Not Found"))
            .unwrap(),
    }
}

fn file_response(file_path: &str, file: UiFile, gzip_ok: bool) -> Response {
    let mime = mime_guess::from_path(file_path).first_or_octet_stream();

    // Vite emits content-hashed filenames under assets/ and monacoeditorwork/,
    // so those URLs are safe to cache forever. index.html must revalidate so
    // users pick up new deploys. Everything else gets a short TTL.
    let cache_control =
        if file_path.starts_with("assets/") || file_path.starts_with("monacoeditorwork/") {
            "public, max-age=31536000, immutable"
        } else if file_path == "index.html" {
            "no-cache"
        } else {
            "public, max-age=3600"
        };
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, cache_control)
        .header("X-Content-Type-Options", "nosniff");
    let mut data = file.data;
    if file.gzipped {
        response = response.header(header::VARY, "accept-encoding");
        if gzip_ok {
            // The compression layer leaves a response alone once it has an encoding.
            response = response.header(header::CONTENT_ENCODING, "gzip");
        } else {
            match gunzip(&data) {
                Ok(plain) => data = plain.into(),
                Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            }
        }
    }
    response.body(Body::from(data)).unwrap()
}

/// Middleware to rewrite base href in HTML responses
///
/// `base_href` is resolved once by the caller. Keeping it as middleware state is
/// what lets this crate stay free of a `config` dependency — see the module docs
/// on [`crate`].
async fn base_href_middleware(
    State(base_href): State<String>,
    request: axum::http::Request<Body>,
    next: Next,
) -> Response {
    let path = request
        .uri()
        .path()
        .strip_prefix("/")
        .unwrap_or("")
        .to_string();

    let response = next.run(request).await;

    // Only modify HTML responses for non-asset paths
    if path.starts_with("src/")
        || path.starts_with("assets/")
        || path.starts_with("monacoeditorwork/")
        || path.eq("favicon.ico")
    {
        return response;
    }

    // Check if this is an HTML response
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if !content_type.contains("text/html") {
        return response;
    }

    // Extract and modify the body
    let (parts, body) = response.into_parts();
    match axum::body::to_bytes(body, usize::MAX).await {
        Ok(bytes) => {
            let body_str = String::from_utf8_lossy(&bytes);
            let modified_body = body_str.replace(
                r#"<base href="/" />"#,
                &format!(r#"<base href="{base_href}" />"#),
            );
            Response::from_parts(parts, Body::from(modified_body))
        }
        Err(_) => Response::from_parts(parts, Body::empty()),
    }
}

/// Create UI routes
///
/// `base_href` is the `<base href>` rewritten into the served HTML — the mount
/// point of these routes, `"{ZO_BASE_URI}/web/"`. The caller resolves it so this
/// crate does not have to depend on `config`.
pub fn ui_routes(base_href: &str) -> Router {
    Router::new()
        .route(
            "/",
            get(|headers: HeaderMap| serve(Path("".to_string()), headers)),
        )
        .route("/{*path}", get(serve))
        .layer(middleware::from_fn_with_state(
            base_href.to_string(),
            base_href_middleware,
        ))
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use axum::http::Request;
    use tower::ServiceExt;

    use super::*;

    #[test]
    fn gzip_is_used_only_when_the_client_takes_it() {
        for (value, expected) in [
            (Some("gzip, deflate, br, zstd"), true),
            (Some("GZIP;q=0.5"), true),
            (Some("*"), true),
            (Some("*, gzip;q=0"), false),
            (Some("gzip;Q=0"), false),
            (Some("br"), false),
            (Some("identity"), false),
            (Some(""), false),
            (None, false),
        ] {
            let mut headers = HeaderMap::new();
            if let Some(value) = value {
                headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(value));
            }
            assert_eq!(accepts_gzip(&headers), expected, "{value:?}");
        }
    }

    #[tokio::test]
    async fn a_gzipped_file_reaches_every_client_with_the_same_content() {
        let plain = b"console.log('ui');".repeat(50);
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        encoder.write_all(&plain).unwrap();
        let packed = encoder.finish().unwrap();

        for (gzip_ok, encoding, body) in [(true, Some("gzip"), &packed), (false, None, &plain)] {
            let file = UiFile {
                gzipped: true,
                data: packed.clone().into(),
            };
            let resp = file_response("assets/app.js", file, gzip_ok);
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()[header::VARY], "accept-encoding");
            assert_eq!(resp.headers()[header::CONTENT_TYPE], "text/javascript");
            let sent = resp.headers().get(header::CONTENT_ENCODING);
            assert_eq!(sent.map(|v| v.to_str().unwrap()), encoding);
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(&bytes[..], &body[..]);
        }
    }

    #[tokio::test]
    async fn test_index_ok() {
        let app = ui_routes("/web/");
        let req = Request::builder()
            .uri("/index.html")
            .body(Body::empty())
            .unwrap();

        let resp = app.oneshot(req).await.unwrap();
        // In test environment, web assets might not be present
        // so we just check the route is reachable
        assert!(resp.status() == StatusCode::OK || resp.status() == StatusCode::NOT_FOUND);
    }

    /// The `<base href>` rewrite is the only reason `ui_routes` takes an
    /// argument, so pin it: whatever mount point the caller passes must come
    /// back out in the served HTML.
    ///
    /// Driven through a synthetic HTML response rather than the embedded
    /// `index.html`, so it still asserts something in builds where `web/dist`
    /// is absent and the embed is empty.
    #[tokio::test]
    async fn base_href_is_rewritten_to_the_mount_point() {
        for mount in ["/web/", "/abc/web/"] {
            let app = Router::new()
                .route(
                    "/index.html",
                    get(|| async {
                        (
                            [(header::CONTENT_TYPE, "text/html")],
                            r#"<html><head><base href="/" /></head></html>"#,
                        )
                    }),
                )
                .layer(middleware::from_fn_with_state(
                    mount.to_string(),
                    base_href_middleware,
                ));
            let req = Request::builder()
                .uri("/index.html")
                .body(Body::empty())
                .unwrap();

            let resp = app.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "mount={mount}");
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let html = String::from_utf8_lossy(&bytes);

            assert!(
                html.contains(&format!(r#"<base href="{mount}" />"#)),
                "mount={mount} produced {html}"
            );
        }
    }

    #[tokio::test]
    async fn public_dashboard_and_oauth_pages_send_their_own_headers() {
        let app = ui_routes("/web/");
        for (uri, public, oauth) in [
            ("/public/dashboards/k8Zt2mR7aB3cD4eF5gH6Qx", true, false),
            (
                "/public/dashboards/k8Zt2mR7aB3cD4eF5gH6Qx?range=r3600",
                true,
                false,
            ),
            ("/oauth/consent?x=1", false, true),
            ("/oauth/error?code=session", false, true),
            ("/oauth/continue", false, true),
            ("/dashboards", false, false),
            ("/oauthx", false, false),
            ("/public/ai_chats/x", false, false),
        ] {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            let h = resp.headers();
            let get = |name: header::HeaderName| h.get(name).map(HeaderValue::as_bytes);
            let robots = get(header::HeaderName::from_static("x-robots-tag"));
            let referrer = get(header::REFERRER_POLICY);
            if public {
                assert_eq!(robots, Some(&b"noindex, nofollow"[..]), "{uri}");
                assert_eq!(referrer, Some(&b"no-referrer"[..]), "{uri}");
            } else {
                assert_eq!((robots, referrer), (None, None), "{uri}");
            }
            let frame = get(header::X_FRAME_OPTIONS);
            let csp = get(header::CONTENT_SECURITY_POLICY);
            if oauth {
                assert_eq!(frame, Some(&b"DENY"[..]), "{uri}");
                assert_eq!(csp, Some(&b"frame-ancestors 'none'"[..]), "{uri}");
            } else {
                assert_eq!((frame, csp), (None, None), "{uri}");
            }
        }
    }

    #[tokio::test]
    async fn test_index_not_ok() {
        let app = ui_routes("/web/");
        let req = Request::builder()
            .uri("/abc.html")
            .body(Body::empty())
            .unwrap();

        let resp = app.oneshot(req).await.unwrap();
        // SPA routing should serve index.html for unknown paths
        // In test environment, this might return NOT_FOUND if assets aren't built
        assert!(resp.status() == StatusCode::OK || resp.status() == StatusCode::NOT_FOUND);
    }
}
