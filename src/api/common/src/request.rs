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

use config::meta::audit::{AuditChange, ChangeAction, ObjectType};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct BulkDeleteRequest {
    pub ids: Vec<String>,
}

#[derive(Default, Serialize, ToSchema)]
pub struct BulkDeleteResponse {
    pub successful: Vec<String>,
    pub unsuccessful: Vec<String>,
    pub err: Option<String>,
}

/// Rejects ranges the file_list layer refuses, which would otherwise surface as a search 500.
pub fn validate_time_range(start_time: i64, end_time: i64) -> Result<(), &'static str> {
    if start_time <= 0 {
        return Err("start_time must be a positive Unix timestamp in microseconds");
    }
    if start_time >= end_time {
        return Err("start_time must be before end_time");
    }
    Ok(())
}

/// Records one change row per object a bulk request changed; the mark it returns leaves the
/// request row without an action, so each change counts once.
pub fn bulk_change<S: AsRef<str>>(
    org_id: &str,
    action: ChangeAction,
    changed: impl IntoIterator<Item = (ObjectType, S)>,
) -> AuditChange {
    let unnamed = changed
        .into_iter()
        .map(|(object_type, id)| (object_type, id, None));
    bulk_change_named(org_id, action, unnamed)
}

/// `bulk_change` with each object's name, which names a deleted object once it is gone.
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub fn bulk_change_named<S: AsRef<str>>(
    org_id: &str,
    action: ChangeAction,
    changed: impl IntoIterator<Item = (ObjectType, S, Option<String>)>,
) -> AuditChange {
    #[cfg(feature = "enterprise")]
    for (object_type, id, target) in changed {
        audit::record_change(audit::Change {
            target,
            ..audit::Change::new(org_id, object_type, id.as_ref(), action)
        });
    }
    AuditChange::default().if_changed(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_bulk_change_names_each_changed_object_and_its_request() {
        use config::meta::audit::{AUDIT_CTX, AuditCtx, Channel};

        let capture = audit::capture_changes();
        let ctx = AuditCtx::user("u@example.com", Channel::Api, "req-1");
        let changed = [
            (ObjectType::Alert, "a1", Some("5xx".to_string())),
            (ObjectType::CompositeAlert, "c1", None),
        ];
        let mark = AUDIT_CTX.sync_scope(std::cell::RefCell::new(ctx), || {
            bulk_change_named("o1", ChangeAction::Delete, changed)
        });
        let rows: Vec<_> = capture
            .take()
            .into_iter()
            .map(|row| {
                (
                    row.v2.object_type,
                    row.v2.object_id,
                    row.v2.action,
                    row.v2.caused_by,
                    row.target,
                )
            })
            .collect();
        let row = |object_type: &str, id: &str, target: Option<&str>| {
            let (t, id) = (Some(object_type.to_string()), Some(id.to_string()));
            let target = target.map(str::to_string);
            (
                t,
                id,
                Some(ChangeAction::Delete),
                Some("req-1".to_string()),
                target,
            )
        };
        assert_eq!(
            rows,
            vec![
                row("alert", "a1", Some("5xx")),
                row("composite_alert", "c1", None)
            ]
        );
        assert!(
            mark.unchanged,
            "the request row must not count the change again"
        );
    }

    #[test]
    fn test_validate_time_range() {
        assert!(validate_time_range(1, 2).is_ok());
        assert!(validate_time_range(0, 2).is_err());
        assert!(validate_time_range(-5, 2).is_err());
        assert!(validate_time_range(2, 2).is_err());
        assert!(validate_time_range(3, 2).is_err());
    }

    #[test]
    fn test_bulk_delete_response_default() {
        let resp = BulkDeleteResponse::default();
        assert!(resp.successful.is_empty());
        assert!(resp.unsuccessful.is_empty());
        assert!(resp.err.is_none());
    }

    #[test]
    fn test_bulk_delete_request_roundtrip() {
        let req = BulkDeleteRequest {
            ids: vec!["id1".to_string(), "id2".to_string()],
        };
        let json = serde_json::to_string(&req).unwrap();
        let deserialized: BulkDeleteRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.ids.len(), 2);
        assert_eq!(deserialized.ids[0], "id1");
    }

    #[test]
    fn test_bulk_delete_response_serializes() {
        let resp = BulkDeleteResponse {
            successful: vec!["ok1".to_string()],
            unsuccessful: vec!["fail1".to_string()],
            err: Some("some error".to_string()),
        };
        let json = serde_json::to_string(&resp).unwrap();
        assert!(json.contains("ok1"));
        assert!(json.contains("fail1"));
        assert!(json.contains("some error"));
    }
}
