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

//! Client metadata documents (design E11): fetched only after sign-in, from a checked public
//! address, and cached on the node.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::LazyLock,
    time::{Duration, Instant},
};

#[cfg(feature = "enterprise")]
use config::memory::{MemoryConsumer, memory_budget};
use config::utils::{json, ssrf_guard::is_global_unicast};
use parking_lot::Mutex;
use serde::Deserialize;
use url::Url;

use super::{names, redirect, redirect::Redirect, register, registrable_domain};

pub const MAX_BYTES: usize = 16 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_TTL: Duration = Duration::from_secs(3600);
const MAX_TTL: Duration = Duration::from_secs(24 * 3600);
const MAX_REDIRECTS: usize = 20;
const CACHE_CAP: usize = 4096;

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

/// A document that passed every check; `domain` is the registrable domain of its host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientDocument {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<Redirect>,
    pub domain: String,
}

impl ClientDocument {
    /// What one cache entry holds, its key included.
    fn cache_bytes(&self) -> usize {
        let redirects: usize = self
            .redirect_uris
            .iter()
            .map(|r| std::mem::size_of::<Redirect>() + r.as_str().len())
            .sum();
        std::mem::size_of::<(String, (ClientDocument, Instant))>()
            + 2 * self.client_id.len()
            + self.client_name.len()
            + self.domain.len()
            + redirects
    }
}

/// Every refusal looks the same to the caller (422 `metadata_document`); the text is for logs.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("metadata document refused: {0}")]
pub struct DocumentRefused(pub &'static str);

#[derive(Deserialize)]
struct RawDocument {
    client_id: String,
    client_name: Option<String>,
    #[serde(default)]
    redirect_uris: Vec<String>,
    #[serde(default)]
    token_endpoint_auth_method: Option<String>,
}

/// The cached documents and the bytes they hold against the node's memory quota.
#[derive(Default)]
struct Cache {
    entries: HashMap<String, (ClientDocument, Instant)>,
    bytes: usize,
}

impl Cache {
    fn remove(&mut self, client_id: &str) {
        if let Some((document, _)) = self.entries.remove(client_id) {
            self.bytes -= document.cache_bytes();
        }
    }

    fn drop_expired(&mut self, now: Instant) {
        self.entries.retain(|_, (_, until)| *until > now);
        self.bytes = self.entries.values().map(|(d, _)| d.cache_bytes()).sum();
    }
}

/// An https client ID on port 443 with a domain host, exactly as the client sent it.
pub fn parse_client_id(raw: &str) -> Option<(Url, String)> {
    let url = Url::parse(raw).ok()?;
    let plain = url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.path() != "/"
        && url.as_str() == raw;
    let host = match url.host() {
        Some(url::Host::Domain(host)) if plain => host.to_string(),
        _ => return None,
    };
    let domain = registrable_domain(&host)?;
    Some((url, domain))
}

pub fn cached(client_id: &str) -> Option<ClientDocument> {
    let cache = CACHE.lock();
    cache
        .entries
        .get(client_id)
        .filter(|(_, until)| *until > Instant::now())
        .map(|(document, _)| document.clone())
}

/// Bytes the cached documents hold now.
pub fn used_bytes() -> usize {
    CACHE.lock().bytes
}

/// Resolves once, checks every address, fetches from the first and caches what passes; the
/// resolution counts against the same 5 s as the fetch.
pub async fn fetch(url: &Url, domain: &str) -> Result<ClientDocument, DocumentRefused> {
    tokio::time::timeout(FETCH_TIMEOUT, resolve_and_fetch(url, domain))
        .await
        .map_err(|_| DocumentRefused("timeout"))?
}

/// The fetch itself, pinned to `addr`: no proxy, no redirect, 5 s, JSON only, 16 KB at most.
pub(crate) async fn fetch_from(
    url: &Url,
    addr: SocketAddr,
) -> Result<(Vec<u8>, Option<u64>), DocumentRefused> {
    let host = url.host_str().ok_or(DocumentRefused("no host"))?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(FETCH_TIMEOUT)
        .resolve(host, addr)
        .build()
        .map_err(|_| DocumentRefused("client"))?;
    let mut response = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| DocumentRefused("fetch"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(DocumentRefused("status"));
    }
    let headers = response.headers();
    let json = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Err(DocumentRefused("content type"));
    }
    let max_age = headers
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .and_then(max_age);
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| DocumentRefused("read"))?
    {
        if body.len() + chunk.len() > MAX_BYTES {
            return Err(DocumentRefused("too large"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((body, max_age))
}

/// The document's own checks: it names itself, a valid name and only strict redirects.
pub(crate) fn parse(
    body: &[u8],
    client_id: &str,
    domain: &str,
) -> Result<ClientDocument, DocumentRefused> {
    let raw: RawDocument = json::from_slice(body).map_err(|_| DocumentRefused("not json"))?;
    if raw.client_id != client_id {
        return Err(DocumentRefused("client_id mismatch"));
    }
    if raw
        .token_endpoint_auth_method
        .as_deref()
        .is_some_and(|method| method != "none")
    {
        return Err(DocumentRefused("auth method"));
    }
    let client_name = raw
        .client_name
        .as_deref()
        .and_then(names::check)
        .ok_or(DocumentRefused("name"))?;
    let redirect_uris = redirect::parse_set(&raw.redirect_uris)
        .filter(|set| {
            (1..=MAX_REDIRECTS).contains(&set.len()) && register::redirects_fit(&raw.redirect_uris)
        })
        .ok_or(DocumentRefused("redirects"))?;
    Ok(ClientDocument {
        client_id: raw.client_id,
        client_name,
        redirect_uris,
        domain: domain.to_string(),
    })
}

/// Keeps the document unless the cache is full by count or by its memory quota.
pub(crate) fn remember(document: &ClientDocument, ttl: Duration) {
    let now = Instant::now();
    #[cfg(feature = "enterprise")]
    let quota = memory_budget().quota(MemoryConsumer::McpClientMetadataCache);
    // Only the enterprise handler fetches documents; default builds cache them in tests alone.
    #[cfg(not(feature = "enterprise"))]
    let quota = usize::MAX;
    let size = document.cache_bytes();
    let mut cache = CACHE.lock();
    cache.remove(&document.client_id);
    let fits = |cache: &Cache| cache.entries.len() < CACHE_CAP && cache.bytes + size <= quota;
    if !fits(&cache) {
        cache.drop_expired(now);
    }
    if fits(&cache) {
        cache.bytes += size;
        let entry = (document.clone(), now + ttl);
        cache.entries.insert(document.client_id.clone(), entry);
    }
}

async fn resolve_and_fetch(url: &Url, domain: &str) -> Result<ClientDocument, DocumentRefused> {
    let host = url.host_str().ok_or(DocumentRefused("no host"))?;
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, 443))
        .await
        .map_err(|_| DocumentRefused("unresolved"))?
        .collect();
    if addrs.is_empty() || !addrs.iter().all(|addr| is_global_unicast(&addr.ip())) {
        return Err(DocumentRefused("address not global unicast"));
    }
    let (body, max_age) = fetch_from(url, addrs[0]).await?;
    let document = parse(&body, url.as_str(), domain)?;
    let ttl = max_age.map_or(MIN_TTL, |secs| {
        Duration::from_secs(secs).clamp(MIN_TTL, MAX_TTL)
    });
    remember(&document, ttl);
    Ok(document)
}

fn max_age(cache_control: &str) -> Option<u64> {
    cache_control.split(',').find_map(|directive| {
        let (name, value) = directive.trim().split_once('=')?;
        name.eq_ignore_ascii_case("max-age")
            .then(|| value.trim().parse().ok())
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    /// One-shot HTTP server on loopback answering every request with `response`.
    async fn serve(response: String) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        addr
    }

    fn http(status: &str, content_type: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\nlocation: http://127.0.0.1/\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn metadata_document_refusals() {
        for (ip, global) in [
            ("93.184.216.34", true),
            ("2606:4700::1111", true),
            ("10.0.0.1", false),
            ("172.16.0.1", false),
            ("192.168.1.1", false),
            ("127.0.0.1", false),
            ("169.254.169.254", false),
            ("100.64.0.1", false),
            ("0.0.0.0", false),
            ("224.0.0.1", false),
            ("::1", false),
            ("::ffff:10.0.0.1", false),
            ("fd00::1", false),
            ("fe80::1", false),
            ("64:ff9b::a00:1", false),
            ("2002:a00:1::", false),
            ("2001::1", false),
            ("2001:db8::1", false),
            ("ff02::1", false),
        ] {
            let ip: IpAddr = ip.parse().unwrap();
            assert_eq!(is_global_unicast(&ip), global, "{ip}");
        }

        let id = "https://app.example.com/oauth/client.json";
        let doc = |client_id: &str, redirects: &str| {
            format!(
                r#"{{"client_id":"{client_id}","client_name":"Claude Code","redirect_uris":[{redirects}]}}"#
            )
        };
        let good = doc(
            id,
            r#""http://localhost/callback","https://app.example.com/cb""#,
        );
        let parsed = parse(good.as_bytes(), id, "example.com").unwrap();
        assert_eq!(parsed.redirect_uris.len(), 2);
        for (name, body) in [
            (
                "client_id mismatch",
                doc(
                    "https://evil.example.net/c.json",
                    r#""http://localhost/cb""#,
                ),
            ),
            ("bad redirect", doc(id, r#""http://localhost.evil.com/cb""#)),
            ("custom scheme", doc(id, r#""claude://cb""#)),
            ("no redirect", doc(id, "")),
            (
                "redirect over 2 KiB",
                doc(id, &format!(r#""http://localhost/{}""#, "a".repeat(2048))),
            ),
        ] {
            assert!(parse(body.as_bytes(), id, "example.com").is_err(), "{name}");
        }
        for (raw, ok) in [
            (id, true),
            ("http://app.example.com/c.json", false),
            ("https://app.example.com:8443/c.json", false),
            ("https://10.0.0.1/c.json", false),
            ("https://user@app.example.com/c.json", false),
            ("https://app.example.com/", false),
            ("https://APP.example.com/c.json", false),
        ] {
            assert_eq!(parse_client_id(raw).is_some(), ok, "{raw}");
        }

        let big = format!("{{\"pad\":\"{}\"}}", "x".repeat(MAX_BYTES));
        for (name, response) in [
            ("redirect", http("302 Found", "application/json", "{}")),
            ("oversize", http("200 OK", "application/json", &big)),
            ("not json", http("200 OK", "text/html", "{}")),
        ] {
            let addr = serve(response).await;
            let url = Url::parse(&format!("http://doc.test:{}/c.json", addr.port())).unwrap();
            assert!(fetch_from(&url, addr).await.is_err(), "{name}");
        }
        let addr = serve(http("200 OK", "application/json; charset=utf-8", &good)).await;
        let url = Url::parse(&format!("http://doc.test:{}/c.json", addr.port())).unwrap();
        let (body, _) = fetch_from(&url, addr).await.unwrap();
        assert_eq!(body, good.as_bytes(), "the pinned address answers");
    }
}
