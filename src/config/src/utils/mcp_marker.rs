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

//! The `x-o2-mcp` marker on MCP's loopback tool calls, binding org, tool, method, path and
//! credential under a key every node of the cluster derives; also the tools it may name.

use std::{collections::HashMap, sync::OnceLock};

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::{meta::cluster::get_internal_grpc_token, utils::str::constant_time_eq};

pub const HEADER: &str = "x-o2-mcp";
/// The assistant session a marked loopback call acts for, bound to that call's marker.
pub const SESSION_HEADER: &str = "x-o2-mcp-session";
const VERSION_PREFIX: &str = "v1.";
const MAC_DOMAIN: &[u8] = b"o2mcp.v1\0";
const KEY_LABEL: &[u8] = b"o2-mcp-loopback-v1";
const SESSION_DOMAIN: &[u8] = b"o2mcp.session.v1\0";
/// A marker older or newer than this, in seconds, is refused.
const MAX_AGE_SECS: i64 = 30;

/// Every MCP tool by name; set once when MCP builds its tools.
static TOOLS: OnceLock<HashMap<String, ToolMethod>> = OnceLock::new();

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolMethod {
    pub method: String,
    /// The tool's `x-o2-mcp` says `enabled: true` and `readOnlyHint: true`.
    pub read_only: bool,
}

/// `v1.{org}.{tool}.{ts}.{mac}`; `path` is the routed path below `/api`, from the org on, and
/// `credential` the `Authorization` value the call carries.
pub fn sign(org: &str, tool: &str, method: &str, path: &str, credential: &str, ts: i64) -> String {
    let fields = [org, tool, method, path, credential];
    let mac = mac(&cluster_key(), fields, ts);
    format!(
        "{VERSION_PREFIX}{org}.{tool}.{ts}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(mac)
    )
}

/// The tool a marker names when any node of this cluster signed it for exactly `org`, `method`,
/// `path` and `credential`, within 30 s of `now` (Unix seconds).
pub fn verify(
    value: &str,
    org: &str,
    method: &str,
    path: &str,
    credential: &str,
    now: i64,
) -> Option<String> {
    let mut parts = value.strip_prefix(VERSION_PREFIX)?.rsplitn(4, '.');
    let (mac_b64, ts, tool, signed_org) =
        (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let ts: i64 = ts.parse().ok()?;
    if signed_org != org || tool.is_empty() || now.abs_diff(ts) > MAX_AGE_SECS.unsigned_abs() {
        return None;
    }
    let given = BASE64_URL_SAFE_NO_PAD.decode(mac_b64).ok()?;
    let fields = [org, tool, method, path, credential];
    let expected = mac(&cluster_key(), fields, ts);
    constant_time_eq(&expected, &given).then(|| tool.to_string())
}

/// `{session}.{mac}` for [`SESSION_HEADER`], naming the session the call carrying `marker` is for.
pub fn sign_session(marker: &str, session: &str) -> String {
    let mac = session_mac(&cluster_key(), marker, session);
    format!("{session}.{}", BASE64_URL_SAFE_NO_PAD.encode(mac))
}

/// The session a [`sign_session`] value names when this cluster bound it to exactly `marker`.
pub fn verify_session(value: &str, marker: &str) -> Option<String> {
    let (session, mac_b64) = value.rsplit_once('.')?;
    let given = BASE64_URL_SAFE_NO_PAD.decode(mac_b64).ok()?;
    let expected = session_mac(&cluster_key(), marker, session);
    (!session.is_empty() && constant_time_eq(&expected, &given)).then(|| session.to_string())
}

/// First registration wins, as the tool set is fixed for the life of the process.
pub fn register_tools(tools: HashMap<String, ToolMethod>) {
    let _ = TOOLS.set(tools);
}

/// The HTTP method of an MCP tool; `None` for every other name.
pub fn tool_method(tool: &str) -> Option<&'static str> {
    TOOLS.get()?.get(tool).map(|tool| tool.method.as_str())
}

/// The HTTP method of an explicitly read-only tool; `None` for every other name.
pub fn read_only_tool_method(tool: &str) -> Option<&'static str> {
    let tool = TOOLS.get()?.get(tool).filter(|tool| tool.read_only)?;
    Some(tool.method.as_str())
}

/// Derived on every call so it follows the stored gRPC token whenever bootstrap caches it.
fn cluster_key() -> [u8; 32] {
    derive_key(&get_internal_grpc_token())
}

fn derive_key(grpc_token: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(KEY_LABEL)
        .chain_update(grpc_token)
        .finalize()
        .into()
}

fn mac(key: &[u8], fields: [&str; 5], ts: i64) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(MAC_DOMAIN);
    for field in fields.into_iter().chain([ts.to_string().as_str()]) {
        mac.update(field.as_bytes());
        mac.update(&[0]);
    }
    mac.finalize().into_bytes().to_vec()
}

fn session_mac(key: &[u8], marker: &str, session: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(SESSION_DOMAIN);
    for field in [marker, session] {
        mac.update(field.as_bytes());
        mac.update(&[0]);
    }
    mac.finalize().into_bytes().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CREDENTIAL: &str = "Bearer o2dt.a";

    #[test]
    fn marker_outcomes() {
        crate::cache_stored_grpc_token("instance");
        let (org, tool, method, path, now) =
            ("acme", "ListDashboards", "GET", "acme/dashboards", 1_000);
        let good = sign(org, tool, method, path, CREDENTIAL, now);
        let forged_mac = format!("{}.{}", good.rsplit_once('.').unwrap().0, "AAAA");
        let grpc_token = get_internal_grpc_token();
        let key_hex = hex::encode(cluster_key());
        let (cred, other) = (CREDENTIAL, "Bearer o2dt.b");
        for (value, org, method, path, cred, now, want) in [
            (good.as_str(), org, method, path, cred, now, Some(tool)),
            (&good, org, method, path, cred, now + 30, Some(tool)),
            (&good, org, method, path, cred, now + 31, None),
            (&good, org, method, path, cred, now - 31, None),
            (&good, "other", method, path, cred, now, None),
            (&good, org, "POST", path, cred, now, None),
            (&good, org, method, "acme/dashboards/d1", cred, now, None),
            (&good, org, method, path, other, now, None),
            (&good, org, method, path, "", now, None),
            (&forged_mac, org, method, path, cred, now, None),
            (grpc_token.as_str(), org, method, path, cred, now, None),
            (&key_hex, org, method, path, cred, now, None),
            ("true", org, method, path, cred, now, None),
            (
                "v1.acme.ListDashboards.x.AAAA",
                org,
                method,
                path,
                cred,
                now,
                None,
            ),
            ("v1.acme..1000.AAAA", org, method, path, cred, now, None),
            (
                "v1.acme.ListDashboards.-9223372036854775808.AAAA",
                org,
                method,
                path,
                cred,
                now,
                None,
            ),
            ("", org, method, path, cred, now, None),
        ] {
            assert_eq!(
                verify(value, org, method, path, cred, now).as_deref(),
                want,
                "{value} {org} {method} {path} {cred} {now}"
            );
        }
        let other_tool = sign(org, "DeleteDashboard", method, path, cred, now);
        let swapped = other_tool.replace("DeleteDashboard", tool);
        assert_eq!(verify(&swapped, org, method, path, cred, now), None);
        let dotted = sign("a.b", tool, method, "a.b/streams", cred, now);
        assert_eq!(
            verify(&dotted, "a.b", method, "a.b/streams", cred, now).as_deref(),
            Some(tool)
        );
    }

    #[test]
    fn a_session_verifies_only_with_the_marker_it_was_bound_to() {
        crate::cache_stored_grpc_token("instance");
        let session = "0b6c2c1e-8f5a-4f4e-9a57-3d1f0c2b9e11";
        let marker = sign(
            "acme",
            "CreateDashboard",
            "POST",
            "acme/dashboards",
            CREDENTIAL,
            1,
        );
        let other = sign(
            "acme",
            "CreateDashboard",
            "POST",
            "acme/dashboards",
            CREDENTIAL,
            2,
        );
        let bound = sign_session(&marker, session);
        let swapped = bound.replacen(session, "1b6c2c1e-8f5a-4f4e-9a57-3d1f0c2b9e11", 1);
        let cases = [
            (bound.as_str(), marker.as_str(), Some(session)),
            (&bound, &other, None),
            (&swapped, &marker, None),
            (session, &marker, None),
            ("", &marker, None),
        ];
        for (value, marker, want) in cases {
            assert_eq!(verify_session(value, marker).as_deref(), want, "{value}");
        }
    }

    #[test]
    fn a_marker_signed_with_another_clusters_key_does_not_verify() {
        crate::cache_stored_grpc_token("instance");
        let (org, tool, method, path, now) = ("acme", "ListDashboards", "GET", "acme/x", 1_000);
        let fields = [org, tool, method, path, CREDENTIAL];
        let signed_with = |key: &[u8]| {
            let mac = BASE64_URL_SAFE_NO_PAD.encode(mac(key, fields, now));
            format!("{VERSION_PREFIX}{org}.{tool}.{now}.{mac}")
        };
        let token = get_internal_grpc_token();
        let own = signed_with(&derive_key(&token));
        assert_eq!(own, sign(org, tool, method, path, CREDENTIAL, now));
        assert_eq!(
            verify(&own, org, method, path, CREDENTIAL, now).as_deref(),
            Some(tool)
        );
        let other_token = format!("other-{token}");
        let raw_token = token.as_bytes();
        for key in [
            &derive_key(&other_token)[..],
            &derive_key("")[..],
            raw_token,
        ] {
            let foreign = signed_with(key);
            assert_eq!(verify(&foreign, org, method, path, CREDENTIAL, now), None);
        }
    }
}
