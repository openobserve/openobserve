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

//! Only an org admin can substitute for a grant that the deployment cannot issue.

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::{
    stream::{PatternAssociation, StreamType, UpdateSettingsWrapper},
    user::UserRole,
};
use infra::table::re_pattern_stream_map::{
    ApplyPolicy, PatternAssociationEntry, PatternPolicy, is_search_rewrite,
};

#[cfg(feature = "enterprise")]
use super::TypedStream;
use super::{
    StreamAccessChecker,
    list::{self, Bypass, Identity, ObjectRef, ObjectsQuery, Readable},
    unavailable::{AuthzUnavailable, unavailable_response},
};

const SITE: &str = "sdr_unredact";
pub const UNREDACT_ERROR_CODE: &str = "logs_unredacted_required";

#[cfg(feature = "enterprise")]
struct UnredactChecker {
    role: Option<UserRole>,
    rbac: bool,
}

#[cfg(feature = "enterprise")]
impl UnredactChecker {
    async fn grant(
        &self,
        user_id: &str,
        org_id: &str,
        ty: StreamType,
        name: &str,
    ) -> Result<bool, AuthzUnavailable> {
        if !requires_grant(self.rbac, ty) {
            return Ok(fallback_allows(self.role.as_ref()));
        }
        let Some(role) = &self.role else {
            return Ok(false);
        };
        search_service::raw_streams::raw_logs_grant(org_id, user_id, &role.to_string(), name)
            .await
            .map_err(Into::into)
    }
}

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
        self.grant(user_id, &stream.org_id, stream.stream_type, &stream.name)
            .await
            .unwrap_or(false)
    }

    async fn check_object(
        &self,
        user_id: &str,
        org_id: &str,
        _query: &ObjectsQuery<'_>,
        object: &ObjectRef<'_>,
    ) -> Result<bool, AuthzUnavailable> {
        self.grant(user_id, org_id, object.stream_type, object.id)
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
pub enum UnredactRefusal {
    ForeignAssociation,
    Unavailable(AuthzUnavailable),
    Streams {
        streams: Vec<(StreamType, String)>,
        rbac: bool,
    },
}

impl IntoResponse for UnredactRefusal {
    fn into_response(self) -> Response {
        let (code, message) = match self {
            Self::Unavailable(err) => return unavailable_response(SITE, err),
            Self::ForeignAssociation => (
                "sdr_foreign_association",
                "Only root can edit a pattern associated with another organization.".to_string(),
            ),
            Self::Streams { streams, rbac } => {
                let mut names = streams
                    .iter()
                    .take(5)
                    .map(|(ty, name)| format!("{ty}/{name}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                if streams.len() > 5 {
                    names.push_str(&format!(" and {} more", streams.len() - 5));
                }
                let grant = |(ty, _): &(StreamType, String)| requires_grant(rbac, *ty);
                let permission = if streams.iter().all(grant) {
                    "Logs Unredacted Data"
                } else if streams.iter().any(grant) {
                    "Logs Unredacted Data for logs and organization admin for other streams"
                } else {
                    "organization admin"
                };
                (
                    UNREDACT_ERROR_CODE,
                    format!("Changing redaction on {names} requires {permission}."),
                )
            }
        };
        let body = serde_json::json!({
            "code": StatusCode::FORBIDDEN.as_u16(),
            "error_code": code,
            "message": message,
        });
        (StatusCode::FORBIDDEN, Json(body)).into_response()
    }
}

#[cfg(feature = "enterprise")]
pub async fn refuse_unredacting(
    org_id: &str,
    user_id: &str,
    streams: &[(StreamType, String)],
) -> Result<(), UnredactRefusal> {
    if streams.is_empty() || db::user::is_root_user(user_id) {
        return Ok(());
    }
    let role = db::user::get(Some(org_id), user_id)
        .await
        .unwrap_or_else(|err| {
            log::warn!("[SDR] failed to load user in {org_id}: {err}");
            None
        })
        .map(|u| u.role);
    let checker = UnredactChecker {
        role,
        rbac: o2_openfga::config::get_config().enabled,
    };
    check_streams(&checker, checker.rbac, org_id, user_id, streams).await
}

/// Whether `update` removes, weakens or blinds an association `stored` holds; the stored row
/// decides, never what a `remove` entry claims.
pub fn weakened_by_settings(
    stored: &[PatternAssociationEntry],
    update: &UpdateSettingsWrapper<PatternAssociation>,
) -> bool {
    let weakened = stored
        .iter()
        .filter(|row| row.policy != PatternPolicy::Detect)
        .any(|row| {
            let same_key =
                |a: &&PatternAssociation| a.field == row.field && a.pattern_id == row.pattern_id;
            let mut adds = update.add.iter().filter(same_key).peekable();
            if adds.peek().is_none() {
                return update.remove.iter().any(|a| same_key(&a));
            }
            adds.any(|a| weakens(row, a))
        });
    weakened || update.add.iter().any(|a| blinds_search(stored, a))
}

/// The streams of `org_id` whose redaction a regex edit of the pattern would change.
pub fn streams_hidden_by_pattern(
    org_id: &str,
    rows: &[PatternAssociationEntry],
) -> Result<Vec<(StreamType, String)>, UnredactRefusal> {
    let mut streams = Vec::new();
    for row in rows {
        if !row.stream_type.support_sdr() || row.policy == PatternPolicy::Detect {
            continue;
        }
        if row.org != org_id {
            return Err(UnredactRefusal::ForeignAssociation);
        }
        let stream = (row.stream_type, row.stream.clone());
        if !streams.contains(&stream) {
            streams.push(stream);
        }
    }
    Ok(streams)
}

fn requires_grant(rbac: bool, ty: StreamType) -> bool {
    rbac && ty == StreamType::Logs
}

fn fallback_allows(role: Option<&UserRole>) -> bool {
    role == Some(&UserRole::Admin)
}

async fn check_streams(
    checker: &dyn StreamAccessChecker,
    rbac: bool,
    org_id: &str,
    user_id: &str,
    streams: &[(StreamType, String)],
) -> Result<(), UnredactRefusal> {
    if streams.is_empty() {
        return Ok(());
    }
    // An admin still needs the explicit grant for logs when OpenFGA is enabled.
    let query = ObjectsQuery {
        site: SITE,
        org_id,
        user_id,
        stream_types: &[],
        permission: "GET",
        use_all_org: false,
        use_self_parent: true,
        use_self_context: false,
        parent_id: "",
        bypass: Bypass::RbacOffOrRoot,
        identity: Identity::GivenId,
        prelude: None,
    };
    let objects: Vec<ObjectRef<'_>> = streams
        .iter()
        .map(|(stream_type, name)| ObjectRef::stream(*stream_type, name))
        .collect();
    let granted = match list::authorize_objects(checker, &query, &objects).await {
        Ok(Readable::All) => return Ok(()),
        Ok(Readable::Only(granted)) => granted,
        Err(err) => return Err(UnredactRefusal::Unavailable(err)),
    };
    let refused: Vec<_> = streams
        .iter()
        .filter(|stream| !granted.contains(*stream))
        .cloned()
        .collect();
    if refused.is_empty() {
        Ok(())
    } else {
        Err(UnredactRefusal::Streams {
            streams: refused,
            rbac,
        })
    }
}

/// `Hash` ranks below `Redact` because it keeps equality and frequency.
fn strength(policy: PatternPolicy) -> u8 {
    match policy {
        PatternPolicy::Detect => 0,
        PatternPolicy::Hash => 1,
        PatternPolicy::Redact => 2,
        PatternPolicy::DropField => 3,
    }
}

/// True when `add` replaces `row` with a lower policy or drops its search or ingest side; an
/// unparseable `apply_at` counts as weaker.
fn weakens(row: &PatternAssociationEntry, add: &PatternAssociation) -> bool {
    let Ok(apply_at) = ApplyPolicy::parse_strict(&add.apply_at) else {
        return true;
    };
    let policy = PatternPolicy::from(&add.policy);
    let at_ingest = |a: ApplyPolicy| matches!(a, ApplyPolicy::AtIngestion | ApplyPolicy::Both);
    strength(policy) < strength(row.policy)
        || (is_search_rewrite(row.apply_at, row.policy) && !is_search_rewrite(apply_at, policy))
        || (at_ingest(row.apply_at) && !at_ingest(apply_at))
}

/// True when `add` rewrites at ingestion a field another pattern redacts only at search, whose
/// regex may then miss; a `Both` pattern scans the same original, and `DropField` leaves no text.
fn blinds_search(stored: &[PatternAssociationEntry], add: &PatternAssociation) -> bool {
    !matches!(
        ApplyPolicy::parse_strict(&add.apply_at),
        Ok(ApplyPolicy::AtSearch)
    ) && PatternPolicy::from(&add.policy) != PatternPolicy::Detect
        && PatternPolicy::from(&add.policy) != PatternPolicy::DropField
        && !stored.iter().any(|row| {
            row.field == add.field
                && row.pattern_id == add.pattern_id
                && row.policy != PatternPolicy::Detect
                && matches!(row.apply_at, ApplyPolicy::AtIngestion | ApplyPolicy::Both)
        })
        && stored.iter().any(|row| {
            row.field == add.field
                && row.pattern_id != add.pattern_id
                && row.policy != PatternPolicy::Detect
                && row.apply_at == ApplyPolicy::AtSearch
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authz::TypedStream;

    const ORG: &str = "org";
    const USER: &str = "editor@x";

    struct Fake {
        root: bool,
        granted: &'static [&'static str],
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
            false
        }

        async fn can_read_stream(&self, _user_id: &str, stream: &TypedStream) -> bool {
            stream.stream_type == StreamType::Logs && self.granted.contains(&stream.name.as_str())
        }

        async fn check_object(
            &self,
            _user_id: &str,
            _org_id: &str,
            _query: &ObjectsQuery<'_>,
            object: &ObjectRef<'_>,
        ) -> Result<bool, AuthzUnavailable> {
            if object.id == "offline" {
                return Err(list::UnavailableReason::Timeout.into());
            }
            Ok(object.stream_type == StreamType::Logs && self.granted.contains(&object.id))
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

    fn row(policy: PatternPolicy, apply_at: ApplyPolicy) -> PatternAssociationEntry {
        PatternAssociationEntry {
            id: 0,
            org: ORG.to_string(),
            stream: "app".to_string(),
            stream_type: StreamType::Logs,
            field: "body".to_string(),
            pattern_id: "p1".to_string(),
            policy,
            policy_repr: None,
            apply_at,
        }
    }

    fn assoc(policy: &str, apply_at: &str) -> PatternAssociation {
        PatternAssociation {
            field: "body".to_string(),
            pattern_id: "p1".to_string(),
            policy: policy.to_string(),
            apply_at: apply_at.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn only_removing_or_weakening_a_stored_association_counts() {
        use infra::table::re_pattern_stream_map::{
            ApplyPolicy::{AtIngestion, AtSearch, Both},
            PatternPolicy::{Detect, DropField, Hash, Redact},
        };
        // (stored policy, stored apply_at, replacement or None for a plain remove, weakened)
        let cases = [
            (Redact, Both, None, true),
            (Detect, Both, None, false),
            (Redact, AtSearch, Some(("Hash", "AtSearch")), true),
            (DropField, AtSearch, Some(("Redact", "AtSearch")), true),
            (Redact, Both, Some(("Redact", "AtSearch")), true),
            (Redact, AtSearch, Some(("Redact", "AtIngestion")), true),
            (Redact, AtSearch, Some(("Redact", "atsearch")), true),
            (Hash, AtSearch, Some(("Redact", "AtSearch")), false),
            (Redact, AtIngestion, Some(("DropField", "Both")), false),
        ];
        for (policy, apply_at, replacement, weakened) in cases {
            let update = UpdateSettingsWrapper {
                add: replacement.map(|(p, a)| assoc(p, a)).into_iter().collect(),
                remove: vec![assoc("Detect", "AtSearch")],
            };
            let stored = [row(policy, apply_at)];
            assert_eq!(
                weakened_by_settings(&stored, &update),
                weakened,
                "{policy} {apply_at}"
            );
        }
        let new_key = UpdateSettingsWrapper {
            add: vec![PatternAssociation {
                pattern_id: "p2".to_string(),
                ..assoc("Hash", "AtSearch")
            }],
            remove: vec![],
        };
        assert!(!weakened_by_settings(&[row(Redact, AtSearch)], &new_key));
    }

    #[test]
    fn ingestion_rewrite_of_a_field_another_pattern_redacts_at_search_counts() {
        use infra::table::re_pattern_stream_map::{
            ApplyPolicy::{AtIngestion, AtSearch, Both},
            PatternPolicy::{Detect, Redact},
        };
        let named = |id: &str, field: &str, policy, apply_at| PatternAssociationEntry {
            pattern_id: id.to_string(),
            field: field.to_string(),
            ..row(policy, apply_at)
        };
        let one = || vec![named("p1", "body", Redact, AtSearch)];
        let two = || vec![one().remove(0), named("p2", "body", Redact, AtSearch)];
        let ingest_only = || vec![named("p1", "body", Redact, AtIngestion)];
        let detect_only = || vec![named("p1", "body", Detect, Both)];
        let both = || vec![named("p1", "body", Redact, Both)];
        let mixed = || vec![both().remove(0), named("p3", "body", Redact, AtSearch)];
        // (case, stored rows, added pattern, field, policy, apply_at, weakened)
        let cases = [
            ("new", one(), "p2", "body", "Redact", "AtIngestion", true),
            ("new, both", one(), "p2", "body", "Hash", "Both", true),
            ("bad side", one(), "p2", "body", "Redact", "x", true),
            ("moved", two(), "p2", "body", "Redact", "Both", true),
            ("mixed", mixed(), "p2", "body", "Hash", "AtIngestion", true),
            (
                "same scan",
                both(),
                "p2",
                "body",
                "Hash",
                "AtIngestion",
                false,
            ),
            ("same scans", both(), "p2", "body", "Redact", "Both", false),
            (
                "drop",
                one(),
                "p2",
                "body",
                "DropField",
                "AtIngestion",
                false,
            ),
            (
                "drop, both",
                one(),
                "p2",
                "body",
                "DropField",
                "Both",
                false,
            ),
            ("own", one(), "p1", "body", "Redact", "Both", false),
            (
                "at search",
                one(),
                "p2",
                "body",
                "Redact",
                "AtSearch",
                false,
            ),
            (
                "detect",
                one(),
                "p2",
                "body",
                "Detect",
                "AtIngestion",
                false,
            ),
            (
                "other field",
                one(),
                "p2",
                "note",
                "Redact",
                "AtIngestion",
                false,
            ),
            (
                "ingest",
                ingest_only(),
                "p2",
                "body",
                "Redact",
                "Both",
                false,
            ),
            (
                "detected",
                detect_only(),
                "p2",
                "body",
                "Redact",
                "Both",
                false,
            ),
        ];
        let wrong: Vec<_> = cases
            .into_iter()
            .filter(|(_, stored, id, field, policy, apply_at, weakened)| {
                let update = UpdateSettingsWrapper {
                    add: vec![PatternAssociation {
                        field: field.to_string(),
                        pattern_id: id.to_string(),
                        ..assoc(policy, apply_at)
                    }],
                    remove: vec![],
                };
                weakened_by_settings(stored, &update) != *weakened
            })
            .map(|case| case.0)
            .collect();
        assert!(wrong.is_empty(), "wrong verdict: {wrong:?}");
    }

    #[tokio::test]
    async fn refuses_streams_without_the_grant_and_lets_root_through() {
        let streams = vec![
            (StreamType::Logs, "app".to_string()),
            (StreamType::Logs, "billing".to_string()),
            (StreamType::Traces, "app".to_string()),
        ];
        let user = Fake {
            root: false,
            granted: &["app"],
        };
        let refusal = check_streams(&user, true, ORG, USER, &streams)
            .await
            .unwrap_err();
        assert_eq!(
            refusal,
            UnredactRefusal::Streams {
                streams: streams[1..].to_vec(),
                rbac: true
            }
        );
        let root = Fake {
            root: true,
            granted: &[],
        };
        assert_eq!(
            check_streams(&root, true, ORG, USER, &streams).await,
            Ok(())
        );

        let response = refusal.into_response();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error_code"], UNREDACT_ERROR_CODE);
        assert!(body["message"].as_str().unwrap().contains("logs/billing"));
    }

    #[tokio::test]
    async fn outage_is_retryable_and_denials_name_only_the_required_permission() {
        let user = Fake {
            root: false,
            granted: &[],
        };
        let offline = [(StreamType::Logs, "offline".to_string())];
        let response = check_streams(&user, true, ORG, USER, &offline)
            .await
            .unwrap_err()
            .into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        let streams = (0..8)
            .map(|i| (StreamType::Logs, format!("app{i}")))
            .collect::<Vec<_>>();
        for rbac in [true, false] {
            let response = check_streams(&user, rbac, ORG, USER, &streams)
                .await
                .unwrap_err()
                .into_response();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let message = body["message"].as_str().unwrap();
            assert!(message.contains("logs/app4 and 3 more"));
            assert!(!message.contains("app5"));
            assert_eq!(message.contains("Logs Unredacted Data"), rbac);
            assert_eq!(message.contains("organization admin"), !rbac);
        }
    }

    #[test]
    fn existing_ingest_rewrite_can_be_strengthened_but_not_weakened() {
        use infra::table::re_pattern_stream_map::{
            ApplyPolicy::{AtSearch, Both},
            PatternPolicy::{Detect, Hash, Redact},
        };
        let other = PatternAssociationEntry {
            pattern_id: "p2".into(),
            ..row(Redact, AtSearch)
        };
        for (stored, policy, weakened) in [
            (Hash, "Redact", false),
            (Redact, "Hash", true),
            (Detect, "Redact", true),
        ] {
            let update = UpdateSettingsWrapper {
                add: vec![assoc(policy, "Both")],
                remove: vec![],
            };
            assert_eq!(
                weakened_by_settings(&[other.clone(), row(stored, Both)], &update),
                weakened
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn disabling_openfga_allows_admin_but_denies_a_preexisting_editor() {
        // An editor created before OpenFGA was disabled can remain in the org.
        let streams = [(StreamType::Logs, "app".to_string())];
        let editor = UnredactChecker {
            role: Some(UserRole::Editor),
            rbac: false,
        };
        let refusal = check_streams(&editor, editor.rbac, ORG, USER, &streams)
            .await
            .unwrap_err();
        let response = refusal.into_response();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error_code"], UNREDACT_ERROR_CODE);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("organization admin")
        );

        let admin = UnredactChecker {
            role: Some(UserRole::Admin),
            rbac: false,
        };
        assert_eq!(
            check_streams(&admin, admin.rbac, ORG, "admin@x", &streams).await,
            Ok(())
        );
    }

    #[test]
    fn only_logs_with_openfga_require_the_explicit_grant() {
        assert!(requires_grant(true, StreamType::Logs));
        assert!(!requires_grant(false, StreamType::Logs));
        assert!(!requires_grant(true, StreamType::Traces));
        assert!(fallback_allows(Some(&UserRole::Admin)));
        assert!(!fallback_allows(Some(&UserRole::Editor)));
        assert!(!fallback_allows(None));
    }

    #[test]
    fn a_pattern_edit_names_each_hiding_stream_of_the_org_once() {
        let at = |org: &str, stream: &str, policy| PatternAssociationEntry {
            org: org.to_string(),
            stream: stream.to_string(),
            ..row(policy, ApplyPolicy::AtSearch)
        };
        let rows = [
            at(ORG, "app", PatternPolicy::Redact),
            at(ORG, "app", PatternPolicy::Hash),
            at("other", "audit", PatternPolicy::Detect),
            PatternAssociationEntry {
                stream_type: StreamType::Metrics,
                ..at("other", "legacy", PatternPolicy::Redact)
            },
            at("other", "billing", PatternPolicy::Redact),
        ];
        assert!(streams_hidden_by_pattern(ORG, &rows).is_err());
        assert_eq!(
            streams_hidden_by_pattern(ORG, &rows[..4]).unwrap(),
            vec![(StreamType::Logs, "app".to_string())]
        );
    }
}
