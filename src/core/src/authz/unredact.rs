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

//! Removing or weakening redaction on a stream needs permission to read that stream unredacted.

use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::stream::{PatternAssociation, StreamType, UpdateSettingsWrapper};
use infra::table::re_pattern_stream_map::{
    ApplyPolicy, PatternAssociationEntry, PatternPolicy, hides_at_ingest, is_search_rewrite,
};

#[cfg(feature = "enterprise")]
use super::TypedStream;
use super::{
    StreamAccessChecker,
    list::{self, ObjectRef, Readable},
};

pub const UNREDACT_ERROR_CODE: &str = "logs_unredacted_required";

/// Most streams a refusal body lists.
const LISTED_STREAMS: usize = 20;

/// Unredacted reads can be granted only on logs streams, so any other stream needs root.
const NON_LOGS_NEED: &str =
    "the root user, because only logs streams can be granted unredacted reads";

/// Answers "may this user read the stream unredacted" exactly as the search path does.
#[cfg(feature = "enterprise")]
pub struct UnredactChecker;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl StreamAccessChecker for UnredactChecker {
    async fn enforces_rbac(&self) -> bool {
        true
    }

    async fn is_root(&self, user_id: &str) -> bool {
        db::user::is_root_user(user_id)
    }

    async fn is_root_or_admin(&self, _org_id: &str, _user_id: &str) -> bool {
        false
    }

    async fn can_read_stream(&self, user_id: &str, stream: &TypedStream) -> bool {
        if !checkable(o2_openfga::config::get_config().enabled, stream.stream_type) {
            return false;
        }
        let user = match db::user::get(Some(stream.org_id.as_str()), user_id).await {
            Ok(Some(user)) => user,
            Ok(None) => return false,
            Err(e) => {
                log::warn!(
                    "[SDR] user lookup failed for {user_id} in {}, refusing: {e}",
                    stream.org_id
                );
                return false;
            }
        };
        search_service::raw_streams::logs_unredacted_allowed(
            &stream.org_id,
            user_id,
            &user.role.to_string(),
            &stream.name,
        )
        .await
    }

    async fn can_use_cipher_key(&self, _org_id: &str, _user_id: &str, _key: &str) -> bool {
        false
    }

    async fn can_read_dashboard(
        &self,
        _org_id: &str,
        _user_id: &str,
        _folder: &str,
        _dashboard_id: &str,
    ) -> bool {
        false
    }
}

/// The streams a request would unredact that the caller may not read unredacted.
#[derive(Debug, PartialEq, Eq)]
pub struct UnredactRefusal {
    pub streams: Vec<(StreamType, String)>,
    /// Another org's streams are affected; they are never named to this caller.
    pub outside_org: bool,
}

impl UnredactRefusal {
    pub fn settings_response(&self) -> Response {
        let need = if self.only_logs() {
            "the Logs Unredacted Data permission on that stream"
        } else {
            NON_LOGS_NEED
        };
        let message = format!(
            "Removing or weakening redaction on {} needs {need}. Adding or strengthening redaction does not.",
            self.names().join(", ")
        );
        self.response(message)
    }

    pub fn pattern_response(&self, pattern_name: &str) -> Response {
        if self.outside_org {
            return self.response(format!(
                "The pattern `{pattern_name}` is used outside this organization, so changing it needs the root user."
            ));
        }
        let names = self.names();
        let more = match names.len() {
            0 | 1 => String::new(),
            2 => " and 1 more stream".to_string(),
            n => format!(" and {} more streams", n - 1),
        };
        let first = names.first().map_or("", String::as_str);
        let need = if self.only_logs() {
            "the Logs Unredacted Data permission on each of them"
        } else {
            NON_LOGS_NEED
        };
        let message = format!(
            "Changing the pattern `{pattern_name}` would change redaction on {first}{more}; it needs {need}."
        );
        self.response(message)
    }

    fn response(&self, message: String) -> Response {
        let mut streams = self.names();
        streams.truncate(LISTED_STREAMS);
        let body = UnredactRefusalBody {
            code: StatusCode::FORBIDDEN.as_u16(),
            error_code: UNREDACT_ERROR_CODE.to_string(),
            message,
            streams,
        };
        (StatusCode::FORBIDDEN, Json(body)).into_response()
    }

    fn only_logs(&self) -> bool {
        self.streams
            .iter()
            .all(|(stream_type, _)| *stream_type == StreamType::Logs)
    }

    fn names(&self) -> Vec<String> {
        self.streams
            .iter()
            .map(|(stream_type, name)| format!("{stream_type}/{name}"))
            .collect()
    }
}

/// The 403 body of [`UnredactRefusal`]; `streams` lists at most 20 of the refused streams.
#[derive(serde::Serialize, utoipa::ToSchema)]
pub struct UnredactRefusalBody {
    #[schema(example = 403)]
    pub code: u16,
    #[schema(example = "logs_unredacted_required")]
    pub error_code: String,
    pub message: String,
    pub streams: Vec<String>,
}

/// The streams a regex edit changes redaction on; `outside_org` marks rows of other orgs.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PatternEditImpact {
    pub streams: Vec<(StreamType, String)>,
    pub outside_org: bool,
}

/// What one association hides, judged the way the search and ingest paths apply it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Protection {
    search: bool,
    ingest: bool,
    strength: u8,
}

impl Protection {
    fn new(apply_at: Option<ApplyPolicy>, policy: PatternPolicy) -> Self {
        let hides = |hides_in: fn(ApplyPolicy, PatternPolicy) -> bool| {
            apply_at.is_some_and(|apply_at| hides_in(apply_at, policy))
        };
        Self {
            search: hides(is_search_rewrite),
            ingest: hides(hides_at_ingest),
            strength: policy.strength(),
        }
    }

    fn of_entry(entry: &PatternAssociationEntry) -> Self {
        Self::new(Some(entry.apply_at), entry.policy)
    }

    /// An unparseable value hides nothing, so it can only make a request look weaker.
    fn of_request(association: &PatternAssociation) -> Self {
        Self::new(
            ApplyPolicy::parse_strict(&association.apply_at).ok(),
            PatternPolicy::from(&association.policy),
        )
    }

    fn hides(&self) -> bool {
        self.search || self.ingest
    }

    fn weaker(self, other: Self) -> Self {
        Self {
            search: self.search && other.search,
            ingest: self.ingest && other.ingest,
            strength: self.strength.min(other.strength),
        }
    }

    fn stronger(self, other: Self) -> Self {
        Self {
            search: self.search || other.search,
            ingest: self.ingest || other.ingest,
            strength: self.strength.max(other.strength),
        }
    }

    /// A dimension `self` hides is lost when `after` stops hiding it or hides it less strongly.
    fn weakened_by(&self, after: Option<Self>) -> bool {
        let Some(after) = after else {
            return self.hides();
        };
        let kept = |before: bool, now: bool| !before || (now && after.strength >= self.strength);
        !(kept(self.search, after.search) && kept(self.ingest, after.ingest))
    }
}

/// Refuses the streams `user_id` may not read unredacted, all asked in one batched call.
pub async fn refuse_unredacting(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    streams: &[(StreamType, String)],
) -> Result<(), UnredactRefusal> {
    if streams.is_empty() {
        return Ok(());
    }
    let query = list::unredact_query(org_id, user_id);
    let objects: Vec<ObjectRef<'_>> = streams
        .iter()
        .map(|(stream_type, name)| ObjectRef::stream(*stream_type, name))
        .collect();
    let granted = match list::authorize_objects(checker, &query, &objects).await {
        Ok(Readable::All) => return Ok(()),
        Ok(Readable::Only(granted)) => granted,
        Err(err) => {
            log::warn!("[SDR] refusing a redaction change in {org_id} for {user_id}: {err}");
            HashSet::new()
        }
    };
    let refused: Vec<_> = streams
        .iter()
        .filter(|stream| !granted.contains(*stream))
        .cloned()
        .collect();
    if refused.is_empty() {
        Ok(())
    } else {
        Err(UnredactRefusal {
            streams: refused,
            outside_org: false,
        })
    }
}

/// Whether `update` removes or weakens any association `stored` holds for the stream. The stored
/// rows decide, never the policy a `remove` entry claims.
pub fn weakened_by_settings(
    stored: &[PatternAssociationEntry],
    update: &UpdateSettingsWrapper<PatternAssociation>,
) -> bool {
    let mut before: HashMap<(&str, &str), Protection> = HashMap::new();
    for entry in stored {
        let protection = Protection::of_entry(entry);
        before
            .entry((entry.field.as_str(), entry.pattern_id.as_str()))
            .and_modify(|held| *held = held.stronger(protection))
            .or_insert(protection);
    }
    let mut added: HashMap<(&str, &str), Protection> = HashMap::new();
    for association in &update.add {
        let protection = Protection::of_request(association);
        added
            .entry((association.field.as_str(), association.pattern_id.as_str()))
            .and_modify(|held| *held = held.weaker(protection))
            .or_insert(protection);
    }
    let removed: HashSet<(&str, &str)> = update
        .remove
        .iter()
        .map(|association| (association.field.as_str(), association.pattern_id.as_str()))
        .collect();
    before
        .iter()
        .any(|(key, was)| was.weakened_by(after_update(*key, *was, &added, &removed)))
}

/// The streams whose redaction a regex change would alter; empty when the regex is unchanged or
/// no association hides anything.
pub fn weakened_streams_by_pattern_edit(
    stored_regex: &str,
    new_regex: &str,
    org_id: &str,
    rows: &[PatternAssociationEntry],
) -> PatternEditImpact {
    let mut impact = PatternEditImpact::default();
    if stored_regex == new_regex {
        return impact;
    }
    for row in rows {
        if !Protection::of_entry(row).hides() {
            continue;
        }
        if row.org != org_id {
            impact.outside_org = true;
            continue;
        }
        let stream = (row.stream_type, row.stream.clone());
        if !impact.streams.contains(&stream) {
            impact.streams.push(stream);
        }
    }
    impact
}

/// Refuses a pattern edit that alters redaction outside `org_id` unless the caller is root, then
/// checks each in-org stream as [`refuse_unredacting`] does.
pub async fn refuse_pattern_edit(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    impact: &PatternEditImpact,
) -> Result<(), UnredactRefusal> {
    if impact.outside_org && !checker.is_root(user_id).await {
        return Err(UnredactRefusal {
            streams: impact.streams.clone(),
            outside_org: true,
        });
    }
    refuse_unredacting(checker, org_id, user_id, &impact.streams).await
}

/// Raw reads exist only for logs streams and only while OpenFGA answers them.
fn checkable(openfga_enabled: bool, stream_type: StreamType) -> bool {
    openfga_enabled && stream_type == StreamType::Logs
}

/// A key's protection once the server applies the request: an add replaces it, a remove drops it.
fn after_update(
    key: (&str, &str),
    stored: Protection,
    added: &HashMap<(&str, &str), Protection>,
    removed: &HashSet<(&str, &str)>,
) -> Option<Protection> {
    if let Some(protection) = added.get(&key) {
        return Some(*protection);
    }
    (!removed.contains(&key)).then_some(stored)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::authz::TypedStream;

    const ORG: &str = "org";
    const USER: &str = "editor@x";

    struct Fake {
        root: bool,
        admin: bool,
        openfga: bool,
        granted: HashSet<&'static str>,
        checks: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl StreamAccessChecker for Fake {
        async fn enforces_rbac(&self) -> bool {
            true
        }

        async fn is_root(&self, _user_id: &str) -> bool {
            self.root
        }

        async fn is_root_or_admin(&self, _org_id: &str, _user_id: &str) -> bool {
            self.admin
        }

        async fn can_read_stream(&self, _user_id: &str, stream: &TypedStream) -> bool {
            self.checks.fetch_add(1, Ordering::SeqCst);
            checkable(self.openfga, stream.stream_type)
                && self.granted.contains(stream.name.as_str())
        }

        async fn can_use_cipher_key(&self, _org_id: &str, _user_id: &str, _key: &str) -> bool {
            false
        }

        async fn can_read_dashboard(
            &self,
            _org_id: &str,
            _user_id: &str,
            _folder: &str,
            _dashboard_id: &str,
        ) -> bool {
            false
        }
    }

    fn fake(granted: &[&'static str]) -> Fake {
        Fake {
            root: false,
            admin: false,
            openfga: true,
            granted: granted.iter().copied().collect(),
            checks: AtomicUsize::new(0),
        }
    }

    fn row(
        field: &str,
        pattern_id: &str,
        policy: PatternPolicy,
        apply_at: ApplyPolicy,
    ) -> PatternAssociationEntry {
        PatternAssociationEntry {
            id: 0,
            org: ORG.to_string(),
            stream: "app".to_string(),
            stream_type: StreamType::Logs,
            field: field.to_string(),
            pattern_id: pattern_id.to_string(),
            policy,
            policy_repr: None,
            apply_at,
        }
    }

    fn assoc(field: &str, pattern_id: &str, policy: &str, apply_at: &str) -> PatternAssociation {
        PatternAssociation {
            field: field.to_string(),
            pattern_id: pattern_id.to_string(),
            policy: policy.to_string(),
            apply_at: apply_at.to_string(),
            ..Default::default()
        }
    }

    fn update(
        add: Vec<PatternAssociation>,
        remove: Vec<PatternAssociation>,
    ) -> UpdateSettingsWrapper<PatternAssociation> {
        UpdateSettingsWrapper { add, remove }
    }

    /// `remove` + `add` of `body`/`p1`, as the UI sends a policy change.
    fn change(policy: &str, apply_at: &str) -> UpdateSettingsWrapper<PatternAssociation> {
        update(
            vec![assoc("body", "p1", policy, apply_at)],
            vec![assoc("body", "p1", "Redact", "AtSearch")],
        )
    }

    fn logs(names: &[&str]) -> Vec<(StreamType, String)> {
        names
            .iter()
            .map(|name| (StreamType::Logs, name.to_string()))
            .collect()
    }

    #[test]
    fn removing_a_hiding_association_weakens_and_removing_detect_does_not() {
        let remove = update(vec![], vec![assoc("body", "p1", "Redact", "Both")]);
        let redact = [row("body", "p1", PatternPolicy::Redact, ApplyPolicy::Both)];
        assert!(weakened_by_settings(&redact, &remove));
        let detect = [row("body", "p1", PatternPolicy::Detect, ApplyPolicy::Both)];
        assert!(!weakened_by_settings(&detect, &remove));
    }

    #[test]
    fn losing_a_dimension_weakens_and_gaining_one_does_not() {
        let at = |apply_at| [row("body", "p1", PatternPolicy::Redact, apply_at)];
        assert!(weakened_by_settings(
            &at(ApplyPolicy::AtSearch),
            &change("Redact", "AtIngestion")
        ));
        assert!(!weakened_by_settings(
            &at(ApplyPolicy::AtIngestion),
            &change("Redact", "Both")
        ));
        assert!(weakened_by_settings(
            &at(ApplyPolicy::Both),
            &change("Redact", "AtSearch")
        ));
        assert!(weakened_by_settings(
            &at(ApplyPolicy::AtIngestion),
            &change("Redact", "AtSearch")
        ));
    }

    #[test]
    fn a_lower_policy_weakens_and_a_higher_one_does_not() {
        let cases = [
            (PatternPolicy::Redact, "Hash", true),
            (PatternPolicy::Redact, "Detect", true),
            (PatternPolicy::DropField, "Redact", true),
            (PatternPolicy::Hash, "Redact", false),
            (PatternPolicy::Redact, "DropField", false),
        ];
        for (stored, to, weakened) in cases {
            let stored_rows = [row("body", "p1", stored, ApplyPolicy::AtSearch)];
            assert_eq!(
                weakened_by_settings(&stored_rows, &change(to, "AtSearch")),
                weakened,
                "{stored} to {to}"
            );
        }
    }

    #[test]
    fn an_add_alone_on_an_existing_key_is_judged_as_a_change() {
        let stored = [row(
            "body",
            "p1",
            PatternPolicy::Redact,
            ApplyPolicy::AtSearch,
        )];
        let add = update(vec![assoc("body", "p1", "Redact", "AtIngestion")], vec![]);
        assert!(weakened_by_settings(&stored, &add));
    }

    #[test]
    fn new_keys_and_removals_without_a_stored_row_never_weaken() {
        let stored = [row(
            "body",
            "p1",
            PatternPolicy::Redact,
            ApplyPolicy::AtSearch,
        )];
        let add = update(vec![assoc("service", "p2", "Hash", "AtSearch")], vec![]);
        assert!(!weakened_by_settings(&stored, &add));
        let remove = update(vec![], vec![assoc("service", "p2", "Redact", "Both")]);
        assert!(!weakened_by_settings(&stored, &remove));
    }

    #[test]
    fn a_key_added_twice_is_judged_by_the_weakest_entry() {
        let stored = [row(
            "body",
            "p1",
            PatternPolicy::Redact,
            ApplyPolicy::AtSearch,
        )];
        let twice = update(
            vec![
                assoc("body", "p1", "DropField", "AtSearch"),
                assoc("body", "p1", "Hash", "AtSearch"),
            ],
            vec![],
        );
        assert!(weakened_by_settings(&stored, &twice));
    }

    #[test]
    fn the_stored_row_decides_not_what_a_remove_entry_claims() {
        let stored = [row(
            "body",
            "p1",
            PatternPolicy::Redact,
            ApplyPolicy::AtSearch,
        )];
        let remove = update(vec![], vec![assoc("body", "p1", "Detect", "AtSearch")]);
        assert!(weakened_by_settings(&stored, &remove));
    }

    #[test]
    fn an_unparseable_add_on_an_existing_key_weakens() {
        let stored = [row(
            "body",
            "p1",
            PatternPolicy::Redact,
            ApplyPolicy::AtSearch,
        )];
        let bad_policy = update(vec![assoc("body", "p1", "redact", "AtSearch")], vec![]);
        assert!(weakened_by_settings(&stored, &bad_policy));
        let bad_apply_at = update(vec![assoc("body", "p1", "Redact", "atsearch")], vec![]);
        assert!(weakened_by_settings(&stored, &bad_apply_at));
    }

    #[test]
    fn a_pattern_edit_names_each_hiding_stream_of_the_org_once() {
        let at = |org: &str, stream: &str, policy| PatternAssociationEntry {
            org: org.to_string(),
            stream: stream.to_string(),
            ..row("body", "p1", policy, ApplyPolicy::AtSearch)
        };
        let rows = [
            at(ORG, "app", PatternPolicy::Redact),
            at(ORG, "app", PatternPolicy::Hash),
            at(ORG, "billing", PatternPolicy::Redact),
            at("other", "app2", PatternPolicy::Redact),
        ];
        let unchanged = PatternEditImpact::default();
        assert_eq!(
            weakened_streams_by_pattern_edit("[0-9]+", "[0-9]+", ORG, &rows),
            unchanged
        );
        let detect_only = [
            at(ORG, "app", PatternPolicy::Detect),
            at("other", "app2", PatternPolicy::Detect),
        ];
        assert_eq!(
            weakened_streams_by_pattern_edit("[0-9]+", "a^", ORG, &detect_only),
            unchanged
        );
        assert_eq!(
            weakened_streams_by_pattern_edit("[0-9]+", "a^", ORG, &rows),
            PatternEditImpact {
                streams: logs(&["app", "billing"]),
                outside_org: true,
            }
        );
    }

    #[tokio::test]
    async fn a_pattern_used_outside_the_org_needs_root() {
        let outside = PatternEditImpact {
            streams: vec![],
            outside_org: true,
        };
        let granted = fake(&["app"]);
        let refusal = refuse_pattern_edit(&granted, ORG, USER, &outside)
            .await
            .unwrap_err();
        assert!(refusal.outside_org);
        let response = refusal.pattern_response("card");
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error_code"], UNREDACT_ERROR_CODE);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("outside this organization")
        );
        let root = Fake {
            root: true,
            ..fake(&[])
        };
        assert_eq!(
            refuse_pattern_edit(&root, ORG, USER, &outside).await,
            Ok(())
        );
    }

    #[tokio::test]
    async fn root_passes_without_a_stream_check() {
        let root = Fake {
            root: true,
            ..fake(&[])
        };
        let streams = [logs(&["app"]), vec![(StreamType::Traces, "t".to_string())]].concat();
        assert_eq!(refuse_unredacting(&root, ORG, USER, &streams).await, Ok(()));
        assert_eq!(root.checks.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_user_granted_one_of_two_streams_is_refused_the_other() {
        let checker = fake(&["app"]);
        let refusal = refuse_unredacting(&checker, ORG, USER, &logs(&["app", "billing"]))
            .await
            .unwrap_err();
        assert_eq!(refusal.streams, logs(&["billing"]));
    }

    #[tokio::test]
    async fn an_org_admin_without_the_grant_is_refused() {
        let admin = Fake {
            admin: true,
            ..fake(&[])
        };
        assert!(
            refuse_unredacting(&admin, ORG, USER, &logs(&["app"]))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_non_logs_stream_is_refused_even_with_every_grant() {
        let checker = fake(&["app"]);
        let traces = [(StreamType::Traces, "app".to_string())];
        let refusal = refuse_unredacting(&checker, ORG, USER, &traces)
            .await
            .unwrap_err();
        assert_eq!(refusal.streams, traces.to_vec());
    }

    #[tokio::test]
    async fn with_openfga_disabled_only_root_passes() {
        let user = Fake {
            openfga: false,
            ..fake(&["app"])
        };
        assert!(
            refuse_unredacting(&user, ORG, USER, &logs(&["app"]))
                .await
                .is_err()
        );
        let root = Fake {
            root: true,
            openfga: false,
            ..fake(&[])
        };
        assert_eq!(
            refuse_unredacting(&root, ORG, USER, &logs(&["app"])).await,
            Ok(())
        );
    }

    #[tokio::test]
    async fn every_stream_is_checked_once_in_one_call() {
        let checker = fake(&["a", "b", "c"]);
        let streams = logs(&["a", "b", "c"]);
        assert_eq!(
            refuse_unredacting(&checker, ORG, USER, &streams).await,
            Ok(())
        );
        assert_eq!(checker.checks.load(Ordering::SeqCst), streams.len());
        assert_eq!(refuse_unredacting(&checker, ORG, USER, &[]).await, Ok(()));
        assert_eq!(checker.checks.load(Ordering::SeqCst), streams.len());
    }

    #[tokio::test]
    async fn the_refusal_body_names_the_streams_for_the_ui() {
        let refusal = UnredactRefusal {
            streams: logs(&["app", "billing", "audit"]),
            outside_org: false,
        };
        let response = refusal.pattern_response("card");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error_code"], UNREDACT_ERROR_CODE);
        assert_eq!(body["streams"][0], "logs/app");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("`card`") && message.contains("logs/app and 2 more streams"));
        assert!(message.contains("Logs Unredacted Data"));
    }

    #[tokio::test]
    async fn a_non_logs_refusal_names_root_not_a_grant() {
        let mixed = UnredactRefusal {
            streams: vec![
                (StreamType::Logs, "app".to_string()),
                (StreamType::Traces, "app".to_string()),
            ],
            outside_org: false,
        };
        for response in [mixed.settings_response(), mixed.pattern_response("card")] {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["error_code"], UNREDACT_ERROR_CODE);
            let message = body["message"].as_str().unwrap();
            assert!(message.contains("the root user"), "{message}");
            assert!(!message.contains("Logs Unredacted Data"), "{message}");
        }
    }
}
