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

use std::{
    net::{IpAddr, SocketAddr},
    str::FromStr,
    sync::Arc,
};

use axum::{
    body::Body,
    extract::{ConnectInfo, Extension, FromRequestParts},
    http::{HeaderMap, Request, request::Parts},
    middleware::Next,
    response::Response,
};
use axum_client_ip::{ClientIp, ClientIpSource};

/// The real client IP resolved by [`extract_real_ip`] and attached to the
/// request extensions. Consumers should read this instead of parsing
/// `X-Forwarded-For` / `Forwarded` headers directly.
#[derive(Clone, Copy, Debug)]
pub struct RealIp(pub IpAddr);

/// The configured IP sources, tried in order, and the peers (`ZO_HTTP_TRUSTED_PROXIES`) whose
/// headers count; injected as a request extension by the router.
#[derive(Clone)]
pub struct ClientIpSources {
    sources: Arc<Vec<ClientIpSource>>,
    trusted: Arc<Vec<TrustedNet>>,
}

impl ClientIpSources {
    fn trusts(&self, ip: IpAddr) -> bool {
        self.trusted.iter().any(|net| net.contains(ip))
    }
}

/// One `ZO_HTTP_TRUSTED_PROXIES` entry: an address and its prefix length.
#[derive(Clone, Copy, Debug)]
struct TrustedNet {
    addr: IpAddr,
    prefix: u32,
}

impl TrustedNet {
    /// A CIDR, or a bare address meaning that one host.
    fn parse(entry: &str) -> Option<Self> {
        let (addr, prefix) = match entry.split_once('/') {
            Some((addr, prefix)) => (addr, Some(prefix)),
            None => (entry, None),
        };
        let addr = IpAddr::from_str(addr.trim()).ok()?.to_canonical();
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(prefix) => prefix.trim().parse::<u32>().ok().filter(|p| *p <= max)?,
            None => max,
        };
        Some(Self { addr, prefix })
    }

    /// A mapped IPv4 peer (`::ffff:10.0.0.1`, from a dual-stack listener) counts as IPv4.
    fn contains(&self, ip: IpAddr) -> bool {
        match (self.addr, ip.to_canonical()) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX.checked_shl(32 - self.prefix).unwrap_or(0);
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX.checked_shl(128 - self.prefix).unwrap_or(0);
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// Parse a comma-separated list of source names (e.g. `"XEnvoyExternalAddress,XRealIp"`), trusted
/// from the peers `ZO_HTTP_TRUSTED_PROXIES` lists; the TCP peer is always the fallback.
pub fn resolve_client_ip_sources(configured: &str) -> ClientIpSources {
    with_trusted(configured, &crate::get_config().http.trusted_proxies)
}

/// Middleware that stores the client IP as a [`RealIp`] request extension: the first configured
/// source that resolves when the peer is a trusted proxy, else the TCP peer.
pub async fn extract_real_ip(
    Extension(sources): Extension<ClientIpSources>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let resolved = resolve(&sources, &mut parts).await;
    let mut req = Request::from_parts(parts, body);
    if let Some(ip) = resolved {
        req.extensions_mut().insert(RealIp(ip));
    }
    next.run(req).await
}

fn with_trusted(configured: &str, trusted: &str) -> ClientIpSources {
    let sources: Vec<ClientIpSource> = configured
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| match ClientIpSource::from_str(s) {
            Ok(src) => Some(src),
            Err(_) => {
                log::warn!(
                    "invalid ZO_HTTP_REAL_IP_SOURCE entry {s:?}, skipping; \
                     valid values: ConnectInfo, RightmostXForwardedFor, \
                     RightmostForwarded, XRealIp, CfConnectingIp, TrueClientIp, \
                     FlyClientIp, XEnvoyExternalAddress, CloudFrontViewerAddress"
                );
                None
            }
        })
        .collect();
    let trusted: Vec<TrustedNet> = trusted
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| {
            let net = TrustedNet::parse(s);
            if net.is_none() {
                log::warn!(
                    "invalid ZO_HTTP_TRUSTED_PROXIES entry {s:?}, skipping; expected an address \
                     or a CIDR such as 10.0.0.0/8"
                );
            }
            net
        })
        .collect();
    ClientIpSources {
        sources: Arc::new(sources),
        trusted: Arc::new(trusted),
    }
}

/// `None` only without a peer address, which happens when the server runs without `ConnectInfo`.
async fn resolve(sources: &ClientIpSources, parts: &mut Parts) -> Option<IpAddr> {
    let peer = ConnectInfo::<SocketAddr>::from_request_parts(parts, &())
        .await
        .ok()
        .map(|ConnectInfo(addr)| addr.ip());
    // Any other peer wrote the headers itself, so they can name any address.
    if let Some(peer) = peer
        && sources.trusts(peer)
        && let Some(ip) = from_headers(sources, parts).await
    {
        return Some(ip);
    }
    peer
}

async fn from_headers(sources: &ClientIpSources, parts: &mut Parts) -> Option<IpAddr> {
    for source in sources.sources.iter() {
        if *source == ClientIpSource::RightmostXForwardedFor {
            if let Some(ip) = rightmost_untrusted(&parts.headers, sources) {
                return Some(ip);
            }
            continue;
        }
        // `ClientIp` reads the `ClientIpSource` extension to pick the header to use.
        parts.extensions.insert(source.clone());
        if let Ok(ClientIp(ip)) = ClientIp::from_request_parts(parts, &()).await {
            return Some(ip);
        }
    }
    None
}

/// Walks the hops from the nearest proxy back: an unreadable hop ends the walk, since the client
/// may have written it; when every hop is trusted, the nearest one is the client.
fn rightmost_untrusted(headers: &HeaderMap, sources: &ClientIpSources) -> Option<IpAddr> {
    let mut hops = Vec::new();
    for value in headers.get_all("x-forwarded-for") {
        hops.extend(value.to_str().ok()?.split(','));
    }
    let mut nearest = None;
    for hop in hops.into_iter().rev() {
        let ip = IpAddr::from_str(hop.trim()).ok()?;
        if !sources.trusts(ip) {
            return Some(ip);
        }
        nearest.get_or_insert(ip);
    }
    nearest
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULT_SOURCES: &str = "XEnvoyExternalAddress,XRealIp,RightmostXForwardedFor";

    /// (case, sources, trusted, peer, headers, client); "" is no peer or no client.
    type Case<'a> = (
        &'a str,
        &'a str,
        &'a str,
        &'a str,
        &'a [(&'static str, &'a str)],
        &'a str,
    );

    #[test]
    fn test_resolve_whitespace_only_returns_no_sources() {
        let sources = resolve_client_ip_sources("  ,  ");
        assert!(sources.sources.is_empty());
    }

    #[test]
    fn test_resolve_single_valid_source() {
        let sources = resolve_client_ip_sources("XRealIp");
        assert_eq!(sources.sources.len(), 1);
    }

    #[test]
    fn test_resolve_multiple_valid_sources() {
        let sources = resolve_client_ip_sources("XRealIp,CfConnectingIp");
        assert_eq!(sources.sources.len(), 2);
    }

    #[test]
    fn test_resolve_invalid_source_filtered_out() {
        let sources = resolve_client_ip_sources("NotARealSource");
        assert!(sources.sources.is_empty());
    }

    #[test]
    fn test_resolve_mix_valid_and_invalid() {
        let sources = resolve_client_ip_sources("XRealIp,BadSource,CfConnectingIp");
        assert_eq!(sources.sources.len(), 2);
    }

    #[tokio::test]
    async fn headers_count_only_from_trusted_proxies() {
        let config = crate::get_config();
        let (dflt, any, xff) = (
            config.http.trusted_proxies.as_str(),
            DEFAULT_SOURCES,
            "RightmostXForwardedFor",
        );
        let malformed = "10.0.0.0/33, 10.0.0.0/x, nonsense, 192.0.2.0/24";
        let spoofed = [
            ("x-envoy-external-address", "198.51.100.1"),
            ("x-real-ip", "198.51.100.2"),
            ("x-forwarded-for", "198.51.100.3"),
        ];
        let hops = [(
            "x-forwarded-for",
            "198.51.100.7, 203.0.113.9, 10.0.0.2, 192.168.1.4",
        )];
        let proxies_only = [("x-forwarded-for", "10.9.9.9, 10.1.1.1")];
        let unreadable = [("x-forwarded-for", "203.0.113.9, unknown, 10.0.0.2")];
        let cgnat_client = [("x-forwarded-for", "203.0.113.9, 100.96.1.5")];
        #[rustfmt::skip]
        let cases: [Case; 11] = [
            ("public peer", any, dflt, "203.0.113.5", &spoofed, "203.0.113.5"),
            ("private proxy", any, dflt, "10.0.0.9", &spoofed, "198.51.100.1"),
            ("mapped IPv4 proxy", "XRealIp", dflt, "::ffff:10.0.0.9", &spoofed, "198.51.100.2"),
            ("proxy, no headers", any, dflt, "10.0.0.9", &[], "10.0.0.9"),
            ("no peer address", any, dflt, "", &spoofed, ""),
            ("rightmost non-proxy hop", xff, dflt, "10.0.0.9", &hops, "203.0.113.9"),
            ("every hop a proxy", xff, dflt, "10.0.0.9", &proxies_only, "10.1.1.1"),
            ("unreadable hop", xff, dflt, "10.0.0.9", &unreadable, "10.0.0.9"),
            ("CGNAT client", xff, dflt, "10.0.0.9", &cgnat_client, "100.96.1.5"),
            ("malformed CIDRs", "XRealIp", malformed, "10.0.0.9", &spoofed, "10.0.0.9"),
            ("valid CIDR beside them", "XRealIp", malformed, "192.0.2.4", &spoofed, "198.51.100.2"),
        ];
        for (case, configured, trusted, peer, headers, client) in cases {
            let mut request = Request::get("/").body(Body::empty()).unwrap();
            for (name, value) in headers {
                request.headers_mut().append(*name, value.parse().unwrap());
            }
            if let Ok(peer) = peer.parse() {
                let peer = SocketAddr::new(peer, 4000);
                request.extensions_mut().insert(ConnectInfo(peer));
            }
            let (mut parts, _) = request.into_parts();
            let resolved = resolve(&with_trusted(configured, trusted), &mut parts).await;
            assert_eq!(resolved, client.parse().ok(), "{case}");
        }
    }
}
