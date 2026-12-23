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

/// Route families whose authorization object is a container or another type's permission, as the
/// path after the org; `{}` is the object id, `*` any other parameter and `$` the path's end.
const OWN_RESOURCES: &[(&[&str], ObjectType)] = &[
    (&["folders", "*", "name", "*"], ObjectType::Folder),
    (&["folders", "*"], ObjectType::Folder),
    (
        &["oncall", "teams", "{}", "schedule"],
        ObjectType::OncallSchedule,
    ),
    (&["oncall", "teams"], ObjectType::OncallTeam),
    (&["oncall", "responses"], ObjectType::OncallResponse),
    (&["alerts", "incidents"], ObjectType::Incident),
    (&["alerts", "$"], ObjectType::Alert),
    (&["alerts", "{}", "clone"], ObjectType::Alert),
    (&["alerts", "slo-eligible"], ObjectType::Alert),
    (
        &["alerts", "destinations", "{}", "test"],
        ObjectType::Destination,
    ),
    (
        &["alerts", "destinations", "{}", "jira", "setup"],
        ObjectType::Destination,
    ),
    (
        &["anomaly_detection", "history"],
        ObjectType::AnomalyDetection,
    ),
    (&["anomaly_detection"], ObjectType::AnomalyDetection),
    (&["dashboards", "$"], ObjectType::Dashboard),
    (&["synthetics"], ObjectType::SyntheticsCheck),
    (&["slos"], ObjectType::Slo),
    (&["reports"], ObjectType::Report),
    (&["pipelines"], ObjectType::Pipeline),
    (&["fleet", "fleets"], ObjectType::Fleet),
    (&["fleet", "configs"], ObjectType::FleetConfig),
];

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

/// The object a request row names: its route family's own resource, else the authorization
/// object, whose id is dropped when it is the org.
pub fn request_object(
    path: &str,
    route: Option<&str>,
    authz: Option<(&str, bool)>,
    stream_type: Option<&str>,
) -> Option<(String, Option<String>)> {
    if let Some((object_type, id)) = own_resource(path, route) {
        return Some((object_type.to_string(), id));
    }
    let (o2_type, org_wide) = authz?;
    let (object_type, id) = object_from_authz(o2_type, stream_type)?;
    Some((object_type, (!org_wide).then_some(id)))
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

/// An authorization object (`type:id`) as audit `object_type` and `object_id`, or `None` when
/// no `ObjectType` owns its key: a missing label beats a wrong one. Stream ids keep their type.
fn object_from_authz(o2_type: &str, stream_type: Option<&str>) -> Option<(String, String)> {
    let (key, id) = o2_type.split_once(':')?;
    let object_type = ObjectType::from_authz_key(key).filter(|_| !id.is_empty())?;
    let type_prefix = if key == "stream" {
        stream_type
    } else {
        Some(key)
    };
    let id = match (object_type, type_prefix) {
        (ObjectType::Stream, Some(prefix)) => format!("{prefix}/{id}"),
        _ => id.to_string(),
    };
    Some((object_type.to_string(), id))
}

/// The listed family a route is in, with the id its path names; `route` is its matched template.
fn own_resource(path: &str, route: Option<&str>) -> Option<(ObjectType, Option<String>)> {
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    let template: Vec<&str> = route?.trim_matches('/').split('/').collect();
    let params = template.get(template.len().checked_sub(segments.len())?..)?;
    let after_org = usize::from(segments.first() == Some(&"v2")) + 1;
    let rest: Vec<(&str, bool)> = segments
        .iter()
        .zip(params)
        .skip(after_org)
        .map(|(segment, param)| (*segment, param.starts_with('{')))
        .collect();
    OWN_RESOURCES
        .iter()
        .find_map(|(family, object_type)| Some((*object_type, family_id(family, &rest)?)))
}

/// `Some` when `rest` is in `family`: its `{}` parameter, else the parameter right after it.
fn family_id(family: &[&str], rest: &[(&str, bool)]) -> Option<Option<String>> {
    if let [prefix @ .., "$"] = family {
        return family_id(prefix, rest).filter(|_| rest.len() == prefix.len());
    }
    let mut id = None;
    for (i, want) in family.iter().enumerate() {
        let (segment, param) = *rest.get(i)?;
        match *want {
            "{}" if param => id = Some(segment),
            "*" if param => {}
            literal if !param && literal == segment => {}
            _ => return None,
        }
    }
    // A literal after the family is a sub-collection, such as `synthetics/variables`.
    match rest.get(family.len()) {
        Some(&(segment, true)) if id.is_none() => id = Some(segment),
        Some(&(_, false)) if id.is_none() => return None,
        _ => {}
    }
    Some(id.map(str::to_string))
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
    fn a_request_names_its_own_resource_and_never_a_container() {
        // `{}` marks a route parameter; `!` an org-wide authorization object.
        let cases = [
            ("v2/{o}/alerts/{a1}", "alert:a1", "alert a1"),
            ("{o}/streams/{app}", "logs:app", "stream logs/app"),
            ("{o}/streams/{app}", "stream:app", "stream metrics/app"),
            ("{o}/alerts/templates", "template:o!", "template"),
            ("{o}/users/{u1}", "user:o!", "user"),
            ("{o}/dashboards", "dfolder:f1", "dashboard"),
            ("v2/{o}/alerts", "afolder:f1", "alert"),
            ("v2/{o}/alerts/{a2}/clone", "afolder:f1", "alert a2"),
            ("{o}/alerts/slo-eligible", "afolder:o!", "alert"),
            (
                "{o}/anomaly_detection/history",
                "afolder:o!",
                "anomaly_detection",
            ),
            (
                "{o}/synthetics/variables/{v1}",
                "synthetic_environment:v1",
                "",
            ),
            (
                "{o}/dashboards/{d2}/public_links",
                "public_dashboard:d2",
                "",
            ),
            ("{o}/alerts/destinations/{ops}/test", "", "destination ops"),
            (
                "{o}/alerts/destinations/{ops}/jira/setup",
                "",
                "destination ops",
            ),
            ("{o}/fleet/settings", "fleet_management:o!", ""),
            ("{o}/anomaly_detection", "afolder:f1", "anomaly_detection"),
            (
                "{o}/anomaly_detection/{d1}",
                "alert:d1",
                "anomaly_detection d1",
            ),
            ("{o}/slos/{s1}", "alert:s1", "slo s1"),
            ("{o}/synthetics", "synthetic_folder:o!", "synthetics_check"),
            ("{o}/synthetics/jobs/lease", "", ""),
            (
                "{o}/oncall/teams/{t1}/members",
                "oncall:o!",
                "oncall_team t1",
            ),
            (
                "{o}/oncall/teams/{t1}/schedule",
                "oncall:o!",
                "oncall_schedule t1",
            ),
            (
                "{o}/oncall/responses/{r1}/resolve",
                "oncall_response:o!",
                "oncall_response r1",
            ),
            (
                "v2/{o}/alerts/incidents/{i1}/update",
                "incidents:o!",
                "incident i1",
            ),
            ("{o}/pipelines", "", "pipeline"),
            (
                "v2/{o}/folders/{dashboards}/{f1}",
                "dfolder:f1",
                "folder f1",
            ),
            ("v2/{o}/folders/{alerts}/{f2}", "afolder:f2", "folder f2"),
            (
                "v2/{o}/folders/{synthetics}/{f3}",
                "synthetic_folder:f3",
                "folder f3",
            ),
            ("v2/{o}/folders/{dashboards}", "dfolder:o!", "folder"),
            ("v2/{o}/folders/{alerts}/name/{n1}", "afolder:o!", "folder"),
            (
                "{o}/folders/dashboards/{d1}",
                "dashboard:d1",
                "dashboard d1",
            ),
            (
                "{o}/fleet/configs/{c1}/versions",
                "fleet_config:o!",
                "fleet_config c1",
            ),
        ];
        for (template, authz, want) in cases {
            let path = template.replace(['{', '}'], "");
            let authz = (!authz.is_empty()).then(|| {
                let o2_type = authz.trim_end_matches('!');
                (o2_type, o2_type.len() < authz.len())
            });
            let route = format!("/api/{template}");
            let got = request_object(&path, Some(&route), authz, Some("metrics"));
            let got = got.map(|(t, id)| [Some(t), id].into_iter().flatten().collect::<Vec<_>>());
            let want = (!want.is_empty()).then(|| want.split(' ').map(str::to_string).collect());
            assert_eq!(got, want, "{template}");
        }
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
