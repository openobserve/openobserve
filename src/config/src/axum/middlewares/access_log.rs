// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::{
    future::Future,
    pin::Pin,
    sync::LazyLock,
    task::{Context, Poll},
    time::Instant,
};

use axum::{body::Body, http::Request, response::Response};
use chrono::Local;
use pin_project_lite::pin_project;
use regex::Regex;
use tower::{Layer, Service};

/// Characters of a share token kept in logs, enough to tell shares apart.
const SHARE_TOKEN_PREFIX: usize = 6;

/// Request headers whose value is a credential and is never written to the log.
const REDACTED_REQUEST_HEADERS: [&str; 7] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "x-api-key",
    "x-o2-mcp",
    "webhook-signature",
    "dd-api-key",
];
/// Workflow hook credentials; a URL value starting with one, in any case or encoding, is cut.
const HOOK_CREDENTIAL_PREFIXES: [&str; 2] = ["o2wh_", "whsec_"];

// Handle generic %{Header}i patterns for request headers
static RE_REQ_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"%\{([^}]+)\}i").unwrap());

// Handle generic %{Header}o patterns for response headers
static RE_RES_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"%\{([^}]+)\}o").unwrap());

/// The access log format: `common`, `json`, or a custom one (%a %t %r %s %b %U %T %D %{Header}i/o).
pub fn get_http_access_log_format() -> String {
    let log_format = crate::get_config().http.access_log_format.to_string();
    if log_format.is_empty() || log_format.to_lowercase() == "common" {
        r#"%a "%r" %s %b "%{Content-Length}i" "%{Referer}i" "%{User-Agent}i" %T"#.to_string()
    } else if log_format.to_lowercase() == "json" {
        r#"{ "remote_ip": "%a", "request": "%r", "status": %s, "response_size": %b, "request_size": "%{Content-Length}i", "referer": "%{Referer}i", "user_agent": "%{User-Agent}i", "response_time_secs": %T }"#
            .to_string()
    } else {
        log_format
    }
}

/// Layer that logs HTTP access using a customizable format
#[derive(Clone)]
pub struct AccessLogLayer {
    format: String,
}

impl AccessLogLayer {
    pub fn new(format: String) -> Self {
        AccessLogLayer { format }
    }
}

impl<S> Layer<S> for AccessLogLayer {
    type Service = AccessLogService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        AccessLogService {
            inner,
            format: self.format.clone(),
        }
    }
}

/// Service that logs HTTP access
#[derive(Clone)]
pub struct AccessLogService<S> {
    inner: S,
    format: String,
}

impl<S> Service<Request<Body>> for AccessLogService<S>
where
    S: Service<Request<Body>, Response = Response> + Clone + Send + 'static,
    S::Future: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = AccessLogFuture<S::Future>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Request<Body>) -> Self::Future {
        let start = Instant::now();
        let timestamp = Local::now()
            .format("[%d/%b/%YT%H:%M:%S%.3f %z]")
            .to_string();

        // Real IP was resolved up-chain by the `extract_real_ip` middleware.
        let remote_addr = req
            .extensions()
            .get::<super::RealIp>()
            .map(|ip| ip.0.to_string())
            .unwrap_or_else(|| "-".to_string());

        let method = req.method().to_string();
        let path_and_query =
            mask_log_url(req.uri().path_and_query().map(|x| x.as_str()).unwrap_or(""));
        let uri_path = mask_share_tokens(req.uri().path());
        let version = format!("{:?}", req.version());

        // Extract headers
        let content_length = req
            .headers()
            .get("Content-Length")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string();

        let referer = mask_log_url(
            req.headers()
                .get("Referer")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-"),
        );

        let user_agent = req
            .headers()
            .get("User-Agent")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string();

        // Request headers are collected only when the format names one.
        let request_headers: Vec<(String, String)> = if self.format.contains("}i") {
            req.headers()
                .iter()
                .map(|(name, value)| {
                    let value = value.to_str().unwrap_or("-");
                    (name.as_str().to_string(), mask_log_url(value))
                })
                .collect()
        } else {
            Vec::new()
        };

        AccessLogFuture {
            inner: self.inner.call(req),
            start,
            timestamp,
            remote_addr,
            method,
            path: path_and_query,
            uri_path,
            version,
            content_length,
            referer,
            user_agent,
            request_headers,
            format: self.format.clone(),
        }
    }
}

pin_project! {
    pub struct AccessLogFuture<F> {
        #[pin]
        inner: F,
        start: Instant,
        timestamp: String,
        remote_addr: String,
        method: String,
        path: String,
        uri_path: String,
        version: String,
        content_length: String,
        referer: String,
        user_agent: String,
        request_headers: Vec<(String, String)>,
        format: String,
    }
}

impl<F, E> Future for AccessLogFuture<F>
where
    F: Future<Output = Result<Response, E>>,
{
    type Output = Result<Response, E>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.project();

        match this.inner.poll(cx) {
            Poll::Ready(result) => {
                let duration = this.start.elapsed();
                let response_time_secs = duration.as_secs_f64();
                let response_time_micros = duration.as_micros();

                // Get status code, response size, and response headers from the response
                let (status_code, response_size, response_headers) = if let Ok(ref resp) = result {
                    let status = resp.status().as_u16().to_string();
                    let size = resp
                        .headers()
                        .get("Content-Length")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("-")
                        .to_string();
                    // Only collect response headers if the format contains custom header patterns
                    let headers: Vec<(String, String)> = if this.format.contains("}o") {
                        resp.headers()
                            .iter()
                            .map(|(name, value)| {
                                (
                                    name.as_str().to_string(),
                                    value.to_str().unwrap_or("-").to_string(),
                                )
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    (status, size, headers)
                } else {
                    ("500".to_string(), "-".to_string(), vec![])
                };

                // Build the request line
                let request_line = format!("{} {} {}", this.method, this.path, this.version);

                // Start with basic replacements
                let mut log_message = this
                    .format
                    .replace("%a", this.remote_addr)
                    .replace("%t", this.timestamp)
                    .replace("%r", &request_line)
                    .replace("%s", &status_code)
                    .replace("%b", &response_size)
                    .replace("%U", this.uri_path)
                    .replace("%T", &format!("{:.3}", response_time_secs))
                    .replace("%D", &response_time_micros.to_string())
                    .replace("%{Content-Length}i", this.content_length)
                    .replace("%{Referer}i", this.referer)
                    .replace("%{User-Agent}i", this.user_agent);

                // Generic header patterns are parsed only when the format has one (regex work).
                if this.format.contains("}i") {
                    for cap in RE_REQ_HEADER.captures_iter(&this.format.clone()) {
                        let header_name = &cap[1];
                        // Skip already-handled headers to avoid redundant work
                        if header_name == "Content-Length"
                            || header_name == "Referer"
                            || header_name == "User-Agent"
                        {
                            continue;
                        }
                        // Substituted raw, so a credential header named in the format is redacted.
                        let header_value = if REDACTED_REQUEST_HEADERS
                            .iter()
                            .any(|h| header_name.eq_ignore_ascii_case(h))
                        {
                            "[REDACTED]"
                        } else {
                            this.request_headers
                                .iter()
                                .find(|(name, _)| name.eq_ignore_ascii_case(header_name))
                                .map(|(_, value)| value.as_str())
                                .unwrap_or("-")
                        };
                        log_message =
                            log_message.replace(&format!("%{{{}}}i", header_name), header_value);
                    }
                }

                if this.format.contains("}o") {
                    for cap in RE_RES_HEADER.captures_iter(&this.format.clone()) {
                        let header_name = &cap[1];
                        let header_value = response_headers
                            .iter()
                            .find(|(name, _)| name.eq_ignore_ascii_case(header_name))
                            .map(|(_, value)| value.as_str())
                            .unwrap_or("-");
                        log_message =
                            log_message.replace(&format!("%{{{}}}o", header_name), header_value);
                    }
                }

                log::info!("{}", log_message);

                Poll::Ready(result)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

/// `url` as the access log may write it, with every known credential in it cut.
pub fn mask_log_url(url: &str) -> String {
    let masked = mask_oauth_callback_query(&mask_share_tokens(url));
    if let Some((path, _)) = masked.split_once('?')
        && path.trim_end_matches('/').ends_with("/resources/_search")
    {
        return format!("{path}?…");
    }
    if !masked.contains("api_key=") {
        return masked;
    }
    // A Datadog Agent sends its API key as `?api_key=` on validate calls.
    mask_query_values(&masked, &["api_key"])
}

/// `path` (or a URL) with every share token, dashboard slug or hook credential cut short.
pub fn mask_share_tokens(path: &str) -> String {
    mask_hook_credentials(&mask_chat_share_tokens(path))
}

fn mask_chat_share_tokens(path: &str) -> String {
    let segments: Vec<&str> = path.split('/').collect();
    let mut masked = Vec::with_capacity(segments.len());
    for (i, segment) in segments.iter().enumerate() {
        let shares_token = i >= 2
            && matches!(
                (segments[i - 2], segments[i - 1]),
                ("ai", "shared")
                    | ("ai", "public")
                    | ("public", "ai_chats")
                    | ("api", "public_dashboards")
                    | ("public", "dashboards")
            );
        if !shares_token {
            masked.push((*segment).to_string());
            continue;
        }
        let end = segment.find(['?', '#']).unwrap_or(segment.len());
        let (token, rest) = segment.split_at(end);
        let prefix: String = token.chars().take(SHARE_TOKEN_PREFIX).collect();
        masked.push(format!("{prefix}…{rest}"));
    }
    masked.join("/")
}

/// Cuts a hook credential that starts a path segment or a query value, up to its delimiter.
fn mask_hook_credentials(url: &str) -> String {
    let mut masked = String::with_capacity(url.len());
    let mut rest = url;
    let mut at_boundary = true;
    while let Some(c) = rest.chars().next() {
        if let Some(len) = at_boundary.then(|| credential_prefix_len(rest)).flatten() {
            masked.push_str(&rest[..len]);
            masked.push('…');
            let end = rest.find(['/', '?', '&', '#']).unwrap_or(rest.len());
            rest = &rest[end..];
            at_boundary = false;
            continue;
        }
        masked.push(c);
        at_boundary = matches!(c, '/' | '?' | '&' | '=');
        rest = &rest[c.len_utf8()..];
    }
    masked
}

/// Raw length of the start of `value` that decodes to a hook credential prefix, if it does.
fn credential_prefix_len(value: &str) -> Option<usize> {
    let raw = value.as_bytes();
    let mut decoded = Vec::new();
    let mut used = 0;
    while used < raw.len() {
        let escaped = (raw[used] == b'%')
            .then(|| Some((hex_digit(*raw.get(used + 1)?)? << 4) | hex_digit(*raw.get(used + 2)?)?))
            .flatten();
        let (byte, width) = escaped.map_or((raw[used], 1), |byte| (byte, 3));
        decoded.push(byte.to_ascii_lowercase());
        used += width;
        if HOOK_CREDENTIAL_PREFIXES
            .iter()
            .any(|p| p.as_bytes() == decoded)
        {
            return Some(used);
        }
        if !HOOK_CREDENTIAL_PREFIXES
            .iter()
            .any(|p| p.as_bytes().starts_with(&decoded))
        {
            return None;
        }
    }
    None
}

fn hex_digit(byte: u8) -> Option<u8> {
    char::from(byte)
        .to_digit(16)
        .and_then(|digit| u8::try_from(digit).ok())
}

/// A Slack or AI toolset OAuth callback's `code` and `state` are one-time secrets the SPA sends
/// as Referer.
fn mask_oauth_callback_query(url: &str) -> String {
    let route = url.split_once('?').map_or(url, |(path, _)| path);
    let route = route.trim_end_matches('/');
    let slack = route.contains("/slack/") && route.ends_with("/callback");
    if !(slack || route.ends_with("/ai/toolsets/oauth/callback")) {
        return url.to_string();
    }
    mask_query_values(url, &["code", "state"])
}

/// `url` with the value of every query parameter named in `keys` replaced by `…`.
fn mask_query_values(url: &str, keys: &[&str]) -> String {
    let Some((path, rest)) = url.split_once('?') else {
        return url.to_string();
    };
    let (query, fragment) = match rest.split_once('#') {
        Some((q, f)) => (q, Some(f)),
        None => (rest, None),
    };
    let pairs: Vec<String> = query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((key, _)) if keys.contains(&key) => format!("{key}=…"),
            _ => pair.to_string(),
        })
        .collect();
    let mut masked = format!("{path}?{}", pairs.join("&"));
    if let Some(f) = fragment {
        masked.push('#');
        masked.push_str(f);
    }
    masked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_search_query_and_offset_never_enter_url_logs() {
        for url in [
            "/api/acme/resources/_search?q=private-name&offset=40",
            "https://observe.invalid/o2/api/acme/resources/_search?%71=private-name&q=other-name",
        ] {
            let masked = mask_log_url(url);
            assert!(masked.ends_with("?…"));
            assert!(!masked.contains("private-name"));
            assert!(!masked.contains("offset"));
            assert!(!masked.contains("other-name"));
        }
        let unrelated = "/api/acme/dashboards?title=overview";
        assert_eq!(mask_log_url(unrelated), unrelated);
    }

    static LOG_LINES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    static CAPTURE_LOGGER: CaptureLogger = CaptureLogger;

    struct CaptureLogger;

    impl log::Log for CaptureLogger {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            LOG_LINES.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    #[test]
    fn share_tokens_never_reach_the_access_log() {
        let token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
        for (path, masked) in [
            (
                format!("/api/default/ai/shared/{token}"),
                "/api/default/ai/shared/AbCdEf…",
            ),
            (
                format!("/api/default/ai/shared/{token}/fork"),
                "/api/default/ai/shared/AbCdEf…/fork",
            ),
            (
                format!("/api/public/ai_chats/{token}?known_seq=3"),
                "/api/public/ai_chats/AbCdEf…?known_seq=3",
            ),
            (
                format!("http://host/web/ai/public/{token}#top"),
                "http://host/web/ai/public/AbCdEf…#top",
            ),
        ] {
            assert_eq!(mask_share_tokens(&path), masked);
            assert!(!mask_share_tokens(&path).contains(token));
        }
        for untouched in [
            "/api/default/ai/chats/x",
            "/web/logs",
            "-",
            "/api/default/ai/shares",
        ] {
            assert_eq!(mask_share_tokens(untouched), untouched);
        }
    }

    #[test]
    fn public_dashboard_slugs_never_reach_the_access_log() {
        let slug = "k8Zt2mR7aB3cD4eF5gH6Qx";
        for (url, masked) in [
            (
                format!("/api/public_dashboards/{slug}"),
                "/api/public_dashboards/k8Zt2m…",
            ),
            (
                format!("/api/public_dashboards/{slug}/data?range=r3600"),
                "/api/public_dashboards/k8Zt2m…/data?range=r3600",
            ),
            (
                format!("/web/public/dashboards/{slug}"),
                "/web/public/dashboards/k8Zt2m…",
            ),
            (
                format!("https://o2.test/base/web/public/dashboards/{slug}?range=r3600#p1"),
                "https://o2.test/base/web/public/dashboards/k8Zt2m…?range=r3600#p1",
            ),
        ] {
            assert_eq!(mask_log_url(&url), masked);
            assert!(!mask_log_url(&url).contains(slug));
        }
        // Admin routes name links by id under the org, which is no credential.
        let admin = "/api/default/public_dashboards/status?ids=a,b";
        assert_eq!(mask_log_url(admin), admin);
    }

    #[test]
    fn hook_tokens_in_path_and_query_are_masked() {
        let token = "o2wh_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcde";
        let secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
        for (url, masked) in [
            (
                format!("/api/v2/acme/workflows/hooks/{token}"),
                "/api/v2/acme/workflows/hooks/o2wh_…".to_string(),
            ),
            (
                format!("/api/v2/acme/workflows/hooks/t1?token={token}&k=v"),
                "/api/v2/acme/workflows/hooks/t1?token=o2wh_…&k=v".to_string(),
            ),
            (
                format!("/api/v2/acme/workflows/hooks/t1/runs/r1?s={secret}#x"),
                "/api/v2/acme/workflows/hooks/t1/runs/r1?s=whsec_…#x".to_string(),
            ),
            (format!("/x/{secret}/y"), "/x/whsec_…/y".to_string()),
        ] {
            assert_eq!(mask_log_url(&url), masked);
            assert_eq!(mask_share_tokens(&url), masked);
            assert!(!mask_share_tokens(&url).contains(&token[5..]));
            assert!(!mask_share_tokens(&url).contains(&secret[6..]));
        }
        for untouched in [
            "/api/v2/acme/workflows/hooks/t1?key=o2wh",
            "/api/v2/acme/workflows/hooks/xo2wh_abc",
            "/api/v2/acme/workflows/hooks/t1?v=awhsec_x",
        ] {
            assert_eq!(mask_share_tokens(untouched), untouched);
        }
    }

    #[test]
    fn encoded_or_uppercase_hook_credentials_are_masked() {
        let tail = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcde";
        for (url, masked) in [
            (
                format!("/api/v2/acme/workflows/hooks/t1?token=o2wh%5F{tail}&k=v"),
                "/api/v2/acme/workflows/hooks/t1?token=o2wh%5F…&k=v",
            ),
            (
                format!("/api/v2/acme/workflows/hooks/t1?s=WHSEC%5f{tail}"),
                "/api/v2/acme/workflows/hooks/t1?s=WHSEC%5f…",
            ),
            (
                format!("/api/v2/acme/workflows/hooks/O2WH_{tail}"),
                "/api/v2/acme/workflows/hooks/O2WH_…",
            ),
            (
                format!("/api/v2/acme/workflows/hooks/t1?v=%6F2wh_{tail}"),
                "/api/v2/acme/workflows/hooks/t1?v=%6F2wh_…",
            ),
        ] {
            assert_eq!(mask_log_url(&url), masked);
            assert!(!mask_share_tokens(&url).contains(tail), "{url}");
        }
        assert_eq!(
            mask_share_tokens("/api/v2/acme/workflows/hooks/t1?v=o2wh%5"),
            "/api/v2/acme/workflows/hooks/t1?v=o2wh%5"
        );
    }

    #[test]
    fn webhook_signature_header_is_redacted() {
        assert!(REDACTED_REQUEST_HEADERS.contains(&"webhook-signature"));
        assert!(REDACTED_REQUEST_HEADERS.contains(&"authorization"));
    }

    #[test]
    fn datadog_api_keys_never_reach_the_access_log() {
        assert!(REDACTED_REQUEST_HEADERS.contains(&"dd-api-key"));
        for (url, masked) in [
            (
                "/datadog/default/api/v1/validate?api_key=o2oi_s3cr3t",
                "/datadog/default/api/v1/validate?api_key=…",
            ),
            (
                "/o2/datadog/default/api/v1/validate?x=1&api_key=o2oi_s3cr3t#f",
                "/o2/datadog/default/api/v1/validate?x=1&api_key=…#f",
            ),
        ] {
            assert_eq!(mask_log_url(url), masked);
        }
        for untouched in [
            "/datadog/default/api/v2/series",
            "/datadog/default/api/v1/validate?xapi_key=1",
        ] {
            assert_eq!(mask_log_url(untouched), untouched);
        }
    }

    #[tokio::test]
    async fn a_custom_format_printing_the_datadog_key_header_logs_it_redacted() {
        let _ = log::set_logger(&CAPTURE_LOGGER);
        log::set_max_level(log::LevelFilter::Trace);
        let secret = "o2oi_accessLogSecret9";
        let mut svc = AccessLogLayer::new("dd=%{DD-API-KEY}i req=%r".to_string()).layer(
            tower::service_fn(|_req: Request<Body>| async {
                Ok::<_, std::convert::Infallible>(Response::new(Body::empty()))
            }),
        );
        let req = Request::builder()
            .uri(format!("/datadog/default/api/v1/validate?api_key={secret}"))
            .header("DD-API-KEY", secret)
            .body(Body::empty())
            .unwrap();
        svc.call(req).await.unwrap();
        let lines = LOG_LINES.lock().unwrap().clone();
        let line = lines
            .iter()
            .find(|l| l.starts_with("dd="))
            .expect("access line");
        assert!(line.contains("dd=[REDACTED]"), "{line}");
        assert!(!line.contains(secret), "{line}");
    }

    #[test]
    fn slack_callback_secrets_never_reach_the_access_log() {
        for (url, masked) in [
            (
                "https://o2.test/web/slack/oauth/callback?code=c0de-123&state=s7at3",
                "https://o2.test/web/slack/oauth/callback?code=…&state=…",
            ),
            (
                "/web/slack/link/callback?state=st&code=cd#top",
                "/web/slack/link/callback?state=…&code=…#top",
            ),
            (
                "/web/slack/connect/callback?code=cd&org_identifier=default",
                "/web/slack/connect/callback?code=…&org_identifier=default",
            ),
            (
                "/web/slack/oauth/callback/?code=FAKECD2&state=FAKEST2",
                "/web/slack/oauth/callback/?code=…&state=…",
            ),
            (
                "https://o2.test/web/slack/link/callback//?state=st&code=cd#top",
                "https://o2.test/web/slack/link/callback//?state=…&code=…#top",
            ),
        ] {
            assert_eq!(mask_log_url(url), masked);
        }
        for (url, masked) in [
            (
                "https://o2.test/web/ai/toolsets/oauth/callback?code=c0de&state=s7at3",
                "https://o2.test/web/ai/toolsets/oauth/callback?code=…&state=…",
            ),
            (
                "/o2/web/ai/toolsets/oauth/callback/?state=st&code=cd&error=x#top",
                "/o2/web/ai/toolsets/oauth/callback/?state=…&code=…&error=x#top",
            ),
        ] {
            assert_eq!(mask_log_url(url), masked);
        }
        for untouched in [
            "/web/ai/toolsets/oauth/callbacks?code=x",
            "/web/logs?code=x",
            "/api/default/slack/settings?state=on",
            "/web/slack/oauth/callback",
            "/web/slack/oauth/callbacks/?code=x",
            "/web/slack/callback-info/?state=x",
            "-",
        ] {
            assert_eq!(mask_log_url(untouched), untouched);
        }
        assert_eq!(
            mask_log_url("/api/default/ai/shared/AbCdEfGhIjKl"),
            "/api/default/ai/shared/AbCdEf…"
        );
    }

    #[test]
    fn test_log_formatting_patterns() {
        // Test that common format contains expected patterns
        let common_format =
            r#"%a "%r" %s %b "%{Content-Length}i" "%{Referer}i" "%{User-Agent}i" %T"#;

        assert!(common_format.contains("%a")); // Remote IP
        assert!(common_format.contains("%r")); // Request line
        assert!(common_format.contains("%s")); // Response status
        assert!(common_format.contains("%b")); // Response size
        assert!(common_format.contains("%T")); // Time taken
        assert!(common_format.contains("Content-Length"));
        assert!(common_format.contains("Referer"));
        assert!(common_format.contains("User-Agent"));

        // Test that JSON format also contains core patterns
        let json_format = r#"{ "remote_ip": "%a", "request": "%r", "status": %s, "response_size": %b, "request_size": "%{Content-Length}i", "referer": "%{Referer}i", "user_agent": "%{User-Agent}i", "response_time_secs": %T }"#;

        assert!(json_format.contains("%a")); // Remote IP
        assert!(json_format.contains("%r")); // Request line
        assert!(json_format.contains("%s")); // Response status
        assert!(json_format.contains("%b")); // Response size
        assert!(json_format.contains("%T")); // Time taken
    }

    #[test]
    fn test_format_specifier_replacement() {
        // Test that all format specifiers can be parsed
        let format = "%a %t %r %s %b %U %T %D %{X-Custom}i %{X-Response}o";

        // Verify the format contains all expected specifiers
        assert!(format.contains("%a")); // Remote IP
        assert!(format.contains("%t")); // Timestamp
        assert!(format.contains("%r")); // Request line
        assert!(format.contains("%s")); // Status code
        assert!(format.contains("%b")); // Response size
        assert!(format.contains("%U")); // URI path
        assert!(format.contains("%T")); // Time in seconds
        assert!(format.contains("%D")); // Time in microseconds
        assert!(format.contains("%{X-Custom}i")); // Request header
        assert!(format.contains("%{X-Response}o")); // Response header
    }

    #[test]
    fn test_header_pattern_regex() {
        let request_header_regex = Regex::new(r"%\{([^}]+)\}i").unwrap();
        let response_header_regex = Regex::new(r"%\{([^}]+)\}o").unwrap();

        // Test request header patterns
        let format = "%{Content-Type}i %{X-Custom-Header}i";
        let captures: Vec<_> = request_header_regex.captures_iter(format).collect();
        assert_eq!(captures.len(), 2);
        assert_eq!(&captures[0][1], "Content-Type");
        assert_eq!(&captures[1][1], "X-Custom-Header");

        // Test response header patterns
        let format = "%{Content-Type}o %{Cache-Control}o";
        let captures: Vec<_> = response_header_regex.captures_iter(format).collect();
        assert_eq!(captures.len(), 2);
        assert_eq!(&captures[0][1], "Content-Type");
        assert_eq!(&captures[1][1], "Cache-Control");
    }

    #[test]
    fn test_header_pattern_optimization() {
        // Format without custom headers should not trigger regex parsing
        let format_no_custom = "%a %t %r %s %b %U %T %D";
        assert!(!format_no_custom.contains("}i"));
        assert!(!format_no_custom.contains("}o"));

        // Format with only standard headers should still trigger check but skip them
        let format_standard = r#"%a "%{Content-Length}i" "%{Referer}i" "%{User-Agent}i""#;
        assert!(format_standard.contains("}i"));

        // Format with custom headers should trigger full regex parsing
        let format_custom = "%a %{X-Custom}i %{Cache-Control}o";
        assert!(format_custom.contains("}i"));
        assert!(format_custom.contains("}o"));
    }
}
