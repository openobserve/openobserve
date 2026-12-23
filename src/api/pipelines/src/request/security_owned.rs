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

use axum::response::Response;
use config::meta::pipeline::Pipeline;
use o2_enterprise::enterprise::security::{
    ocsf::{OcsfPackKind, packs},
    sources::attach::PACK_META_KEY,
};
use openobserve_core::{authz::unavailable::require_permission, pipeline::db::PipelineError};

use crate::request::{Target, allowed};

/// What a generic route does to a Security-owned object, which decides the Security grant asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Change {
    /// Save, update, enable or disable: attach and extend's grant.
    Edit,
    /// Detach's grant.
    Delete,
}

impl Change {
    fn method(self) -> &'static str {
        match self {
            Self::Edit => "POST",
            Self::Delete => "DELETE",
        }
    }

    fn refusal(self, owned: &Owned) -> String {
        let Owned { kind, name } = owned;
        match self {
            Self::Edit => format!(
                "{kind} '{name}' is managed by Security: changing it needs the Security author \
                 permission (security POST)"
            ),
            Self::Delete => format!(
                "{kind} '{name}' is managed by Security: deleting it needs the Security delete \
                 permission (security DELETE)"
            ),
        }
    }
}

/// A Security-owned pipeline or function a request changes, named as the refusal names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owned {
    kind: &'static str,
    name: String,
}

impl Owned {
    pub(crate) fn function(name: &str) -> Self {
        Self {
            kind: "Function",
            name: name.to_string(),
        }
    }

    fn pipeline(pipeline: &Pipeline) -> Self {
        Self {
            kind: "Pipeline",
            name: pipeline.name.clone(),
        }
    }
}

/// Whether a node of `pipeline` carries the OCSF pack tag that attach writes.
pub(crate) fn pipeline_owned(pipeline: &Pipeline) -> bool {
    pipeline.nodes.iter().any(|node| {
        node.meta
            .as_ref()
            .is_some_and(|meta| meta.contains_key(PACK_META_KEY))
    })
}

/// The Security-owned version among the stored and the incoming pipeline, the stored one first.
pub(crate) fn owned_pipeline(
    stored: Option<&Pipeline>,
    incoming: Option<&Pipeline>,
) -> Option<Owned> {
    stored
        .into_iter()
        .chain(incoming)
        .find(|pipeline| pipeline_owned(pipeline))
        .map(Owned::pipeline)
}

/// Whether `name` is a function attach writes: `ocsf_<pack>_v<n>` or `ocsf_entity_v<n>_<stream>`.
pub(crate) fn function_owned(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    let Some(rest) = name.strip_prefix("ocsf_") else {
        return false;
    };
    packs().iter().any(|pack| {
        let Some(version) = rest
            .strip_prefix(pack.manifest.id.to_ascii_lowercase().as_str())
            .and_then(|tail| tail.strip_prefix("_v"))
        else {
            return false;
        };
        let digits = version.len()
            - version
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .len();
        let suffix = &version[digits..];
        let entity = pack.manifest.kind == OcsfPackKind::Entity;
        digits > 0 && (suffix.is_empty() || (entity && suffix.len() > 1 && suffix.starts_with('_')))
    })
}

/// A stored-pipeline lookup as the guard reads it: only a definite not-found is `None`; any other
/// failure refuses with a retryable 503, since ownership is unknown.
pub(crate) fn stored_answer(
    id: &str,
    lookup: Result<Pipeline, PipelineError>,
) -> Result<Option<Pipeline>, Response> {
    match lookup {
        Ok(stored) => Ok(Some(stored)),
        Err(PipelineError::NotFound(_)) => Ok(None),
        Err(e) => {
            log::error!("[SECURITY] reading pipeline {id} to check its Security ownership: {e}");
            Err(
                crate::common::meta::http::HttpResponse::service_unavailable(format!(
                    "Could not tell whether pipeline '{id}' is managed by Security; retry"
                )),
            )
        }
    }
}

/// Refuses unless the caller holds the Security grant `change` needs; `None` asks nothing.
pub(crate) async fn guard(
    org_id: &str,
    user_id: &str,
    change: Change,
    owned: Option<&Owned>,
) -> Result<(), Response> {
    let Some(owned) = owned else {
        return Ok(());
    };
    // Marked before the check, as `guard_security` does, so a refusal is a Security row too.
    o2_enterprise::enterprise::security::audit::mark();
    require_permission(
        allowed(org_id, user_id, "security", Target::All, change.method()).await,
        &change.refusal(owned),
    )
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};
    use o2_enterprise::enterprise::security::audit::tracked;
    use serde_json::json;

    use super::*;
    use crate::request::tests::grant;

    fn pipeline(name: &str, tagged: bool) -> Pipeline {
        let meta = if tagged {
            json!({ PACK_META_KEY: "aws_vpc_flow@1" })
        } else {
            json!({ "note": "mine" })
        };
        serde_json::from_value(json!({
            "pipeline_id": format!("{name}_id"),
            "name": name,
            "nodes": [{
                "id": "n1",
                "data": {"node_type": "function", "name": "f", "after_flatten": false},
                "meta": meta,
                "position": {"x": 0.0, "y": 0.0},
                "io_type": "default"
            }],
            "edges": []
        }))
        .unwrap()
    }

    fn user() -> String {
        format!("{}@example.com", config::ider::ksuid())
    }

    async fn message(resp: Response) -> String {
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        body["message"].as_str().unwrap_or_default().to_string()
    }

    #[test]
    fn test_a_pipeline_is_owned_only_through_the_pack_tag() {
        assert!(pipeline_owned(&pipeline("ocsf-vpc", true)));
        assert!(!pipeline_owned(&pipeline("ocsf-vpc", false)));
    }

    #[test]
    fn test_either_the_stored_or_the_incoming_version_makes_a_save_owned() {
        let tagged = pipeline("ocsf-vpc", true);
        let plain = pipeline("renamed", false);
        // the tag removed in the request
        assert_eq!(
            owned_pipeline(Some(&tagged), Some(&plain)),
            Some(Owned::pipeline(&tagged))
        );
        // the tag added in the request
        assert_eq!(
            owned_pipeline(Some(&plain), Some(&tagged)),
            Some(Owned::pipeline(&tagged))
        );
        assert_eq!(
            owned_pipeline(None, Some(&tagged)),
            Some(Owned::pipeline(&tagged))
        );
        assert_eq!(owned_pipeline(Some(&plain), Some(&plain)), None);
        assert_eq!(owned_pipeline(None, None), None);
    }

    #[test]
    fn test_only_a_definite_not_found_reads_as_no_stored_pipeline() {
        let stored = pipeline("ocsf-vpc", true);
        assert_eq!(
            stored_answer("p", Ok(stored.clone())).unwrap(),
            Some(stored)
        );
        assert_eq!(
            stored_answer("p", Err(PipelineError::NotFound("p".to_string()))).unwrap(),
            None
        );
        let outage = infra::errors::Error::DbError(infra::errors::DbError::SeaORMError(
            "timeout".to_string(),
        ));
        for failure in [
            PipelineError::InfraError(outage),
            PipelineError::InvalidPipeline("unreadable row".to_string()),
        ] {
            let refused = stored_answer("p", Err(failure)).unwrap_err();
            assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    #[test]
    fn test_pack_function_names_are_owned_and_others_are_not() {
        for name in [
            "ocsf_aws_vpc_flow_v1",
            "ocsf_aws_vpc_flow_v12",
            "OCSF_AWS_VPC_FLOW_V2",
            "ocsf_entity_v1_my_stream",
        ] {
            assert!(function_owned(name), "{name}");
        }
        for name in [
            "ocsf_aws_vpc_flow",
            "ocsf_aws_vpc_flow_v",
            "ocsf_aws_vpc_flow_v1x",
            "ocsf_aws_vpc_flow_v1_",
            "ocsf_aws_vpc_flow_v1_stream",
            "ocsf_entity_v1_",
            "ocsf_my_own_v1",
            "my_ocsf_aws_vpc_flow_v1",
            "aws_vpc_flow_v1",
        ] {
            assert!(!function_owned(name), "{name}");
        }
    }

    #[tokio::test]
    async fn test_an_edit_needs_security_post_and_names_the_object() {
        let owned = Owned::function("ocsf_aws_vpc_flow_v1");
        let editor = user();
        grant(&editor, &[("functions", Target::All, "PUT")]);
        let refused = guard("org", &editor, Change::Edit, Some(&owned))
            .await
            .unwrap_err();
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            message(refused).await,
            "Function 'ocsf_aws_vpc_flow_v1' is managed by Security: changing it needs the \
             Security author permission (security POST)"
        );

        let author = user();
        grant(&author, &[("security", Target::All, "POST")]);
        assert!(
            guard("org", &author, Change::Edit, Some(&owned))
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn test_a_delete_needs_security_delete_even_with_post() {
        let owned = Owned::pipeline(&pipeline("ocsf-vpc", true));
        let author = user();
        grant(&author, &[("security", Target::All, "POST")]);
        let refused = guard("org", &author, Change::Delete, Some(&owned))
            .await
            .unwrap_err();
        assert_eq!(
            message(refused).await,
            "Pipeline 'ocsf-vpc' is managed by Security: deleting it needs the Security delete \
             permission (security DELETE)"
        );

        let admin = user();
        grant(&admin, &[("security", Target::All, "DELETE")]);
        assert!(
            guard("org", &admin, Change::Delete, Some(&owned))
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn test_nothing_owned_asks_no_security_grant_and_is_not_marked() {
        let stranger = user();
        grant(&stranger, &[]);
        let (answer, marked) = tracked(guard("org", &stranger, Change::Delete, None)).await;
        assert!(answer.is_ok() && !marked);
    }

    #[tokio::test]
    async fn test_an_owned_change_is_marked_allowed_or_refused() {
        let owned = Owned::function("ocsf_aws_vpc_flow_v1");
        let editor = user();
        grant(&editor, &[]);
        let (answer, marked) = tracked(guard("org", &editor, Change::Edit, Some(&owned))).await;
        assert!(answer.is_err() && marked);
        let author = user();
        grant(&author, &[("security", Target::All, "POST")]);
        let (answer, marked) = tracked(guard("org", &author, Change::Edit, Some(&owned))).await;
        assert!(answer.is_ok() && marked);
    }
}
