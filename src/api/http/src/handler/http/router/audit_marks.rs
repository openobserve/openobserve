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

//! Which audited requests changed state, and what they changed, from their method and route.

use axum::http::{HeaderMap, Method, StatusCode, header};
use config::{
    meta::{
        audit::{AuditAs, AuditChange, ChangeAction, Channel, ObjectType, route_change},
        stream::StreamType,
    },
    utils::mcp_marker,
};

/// The action a finished request took: only a 2xx changed anything, and a handler's mark wins
/// over the route's audit override.
pub fn change_action(
    method: &Method,
    route: Option<AuditAs>,
    status: StatusCode,
    handler: Option<&AuditChange>,
) -> Option<ChangeAction> {
    if !status.is_success() || handler.is_some_and(|change| change.unchanged) {
        return None;
    }
    if let Some(action) = handler.and_then(|change| change.action) {
        return Some(action);
    }
    route_change(method.as_str(), route)
}

/// An authorization object (`type:id`) as audit `object_type` and `object_id`; streams keep
/// their type in the id (`stream_type` for a `stream:` one), so request and change rows match.
pub fn object_from_authz(o2_type: &str, stream_type: Option<&str>) -> Option<(String, String)> {
    let (key, id) = o2_type.split_once(':')?;
    if id.is_empty() {
        return None;
    }
    let type_prefix = if key == "stream" {
        stream_type
    } else {
        Some(key)
    };
    Some(match (ObjectType::from_authz_key(key), type_prefix) {
        (Some(ObjectType::Stream), Some(prefix)) => {
            (ObjectType::Stream.to_string(), format!("{prefix}/{id}"))
        }
        (Some(object_type), _) => (object_type.to_string(), id.to_string()),
        (None, _) => (key.to_string(), id.to_string()),
    })
}

/// The stream type a route's `type` query names, `logs` when absent, as the stream handlers read
/// it.
pub fn query_stream_type(query: &str) -> String {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(name, _)| name == "type")
        .map_or(StreamType::Logs, |(_, value)| {
            StreamType::from(value.as_ref())
        })
        .to_string()
}

/// The assistant session of an MCP loopback call: MCP signed this exact call and bound the session
/// to its marker. `path` is below `/api`, from the org on; `now` is Unix seconds.
pub fn assistant_session(
    headers: &HeaderMap,
    org: &str,
    method: &str,
    path: &str,
    now: i64,
) -> Option<String> {
    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let marker = header(mcp_marker::HEADER)?;
    let credential = header(header::AUTHORIZATION.as_str()).unwrap_or_default();
    mcp_marker::verify(marker, org, method, path, credential, now)?;
    mcp_marker::verify_session(header(mcp_marker::SESSION_HEADER)?, marker)
}

/// `ui` when a session cookie came with the call, which auth reads before any header; else `api`.
pub fn session_channel(headers: &HeaderMap) -> Channel {
    let session = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|cookies| cookies.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .any(|(name, _)| matches!(name, "auth_tokens" | "auth_ext"));
    if session { Channel::Ui } else { Channel::Api }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handler_mark_wins_over_the_route_override_which_wins_over_the_method() {
        use ChangeAction::{Create, Delete, Pause};
        let pause = AuditChange {
            action: Some(Pause),
            ..Default::default()
        };
        let no_op = AuditChange {
            action: Some(ChangeAction::Ack),
            ..Default::default()
        }
        .if_changed(false);
        let (read, deletes) = (Some(AuditAs::NotAChange), Some(AuditAs::Action(Delete)));
        let (get, post) = (&Method::GET, &Method::POST);
        let (patch, del) = (&Method::PATCH, &Method::DELETE);
        let (ok, no) = (StatusCode::OK, StatusCode::FORBIDDEN);
        let cases = [
            ("method", post, None, ok, None, Some(Create)),
            ("plain GET", get, None, ok, None, None),
            ("route read", post, read, ok, None, None),
            ("route action", get, deletes, ok, None, Some(Delete)),
            ("handler", patch, read, ok, Some(&pause), Some(Pause)),
            ("changed nothing", post, None, ok, Some(&no_op), None),
            ("403", del, None, no, None, None),
            ("403 handler", patch, None, no, Some(&pause), None),
        ];
        for (name, method, route, status, handler, want) in cases {
            let got = change_action(method, route, status, handler);
            assert_eq!(got, want, "{name}");
        }
    }

    #[test]
    fn authz_objects_map_onto_change_row_names() {
        let cases = [
            ("alert:a1", "", Some(("alert", "a1"))),
            ("logs:app", "type=metrics", Some(("stream", "logs/app"))),
            ("stream:app", "", Some(("stream", "logs/app"))),
            (
                "stream:app",
                "type=metrics&x=1",
                Some(("stream", "metrics/app")),
            ),
            ("incidents:i1", "", Some(("incident", "i1"))),
            ("dfolder:f1", "", Some(("dfolder", "f1"))),
            ("alert:", "", None),
        ];
        for (o2_type, query, want) in cases {
            let got = object_from_authz(o2_type, Some(&query_stream_type(query)));
            let got = got.as_ref().map(|(t, id)| (t.as_str(), id.as_str()));
            assert_eq!(got, want, "{o2_type} {query}");
        }
        let org_wide = object_from_authz("stream:default", None);
        assert_eq!(org_wide, Some(("stream".into(), "default".into())));
    }

    #[test]
    fn only_a_session_bound_to_the_calls_own_marker_makes_it_the_assistants() {
        config::cache_stored_grpc_token("instance");
        let session = "0b6c2c1e-8f5a-4f4e-9a57-3d1f0c2b9e11";
        let (org, path, cred, now) = ("acme", "acme/dashboards", "Basic abc", 1_000);
        let marker = mcp_marker::sign(org, "CreateDashboard", "POST", path, cred, now);
        let other = mcp_marker::sign(org, "CreateDashboard", "POST", "acme/folders", cred, now);
        let bound = mcp_marker::sign_session(&marker, session);
        let cases = [
            (
                Some(marker.as_str()),
                Some(bound.as_str()),
                "POST",
                Some(session),
            ),
            (Some(&marker), None, "POST", None),
            (Some(&marker), Some(&bound), "PUT", None),
            (Some(&other), Some(&bound), "POST", None),
            (None, Some(&bound), "POST", None),
        ];
        for (marker, session_header, method, want) in cases {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, cred.parse().unwrap());
            if let Some(marker) = marker {
                headers.insert(mcp_marker::HEADER, marker.parse().unwrap());
            }
            if let Some(value) = session_header {
                headers.insert(mcp_marker::SESSION_HEADER, value.parse().unwrap());
            }
            let got = assistant_session(&headers, org, method, path, now);
            assert_eq!(
                got.as_deref(),
                want,
                "{marker:?} {session_header:?} {method}"
            );
        }
    }

    #[test]
    fn a_session_cookie_is_the_ui_and_anything_else_the_api() {
        let cases = [
            (Some("theme=dark; auth_tokens=abc"), Channel::Ui),
            (Some("auth_ext=abc"), Channel::Ui),
            (Some("theme=dark"), Channel::Api),
            (None, Channel::Api),
        ];
        for (cookie, want) in cases {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, "Basic abc".parse().unwrap());
            if let Some(cookie) = cookie {
                headers.insert(header::COOKIE, cookie.parse().unwrap());
            }
            assert_eq!(session_channel(&headers), want, "{cookie:?}");
        }
    }
}
