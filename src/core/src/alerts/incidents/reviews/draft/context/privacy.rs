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

use std::{collections::BTreeSet, sync::LazyLock};

use infra::{
    db::get_orm_client_rw,
    table::entity::{alert_incidents::Model as Incident, users},
};
use regex::{Regex, RegexBuilder};
use sea_orm::{ColumnTrait, Condition, EntityTrait, QueryFilter, QuerySelect};
use serde_json::Value;

static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}][\p{L}\p{N}.-]*")
        .expect("valid email pattern")
});
static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bhttps?://[^\s'"<>)]*"#).expect("valid link pattern"));

#[derive(Clone, Copy, PartialEq, Eq)]
enum IdentityScope {
    None,
    Entity,
    Descendant,
    Field,
}

impl IdentityScope {
    fn child(self, key: &str) -> Self {
        let (prefix, leaf) = key.rsplit_once('.').unwrap_or(("", key));
        let within_identity = self != Self::None || prefix.split('.').any(identity_namespace);
        let leaf = normalized_key(leaf);
        let identifying_leaf = ["id", "ids", "displayname", "name", "names", "login", "uid"]
            .into_iter()
            .any(|field| {
                (within_identity && leaf == field)
                    || leaf.strip_suffix(field).is_some_and(identity_namespace)
            });
        if matches!(leaf.as_str(), "emails" | "emailaddress" | "emailaddresses")
            || [
                "email",
                "userid",
                "userids",
                "username",
                "usernames",
                "fullname",
                "firstname",
                "lastname",
                "givenname",
                "familyname",
            ]
            .into_iter()
            .any(|suffix| leaf.ends_with(suffix))
            || identifying_leaf
        {
            Self::Field
        } else if identity_namespace(&leaf) {
            Self::Entity
        } else if within_identity {
            Self::Descendant
        } else {
            Self::None
        }
    }
}

pub(super) async fn redact(
    context: &mut Value,
    incident: &Incident,
    principal: Option<&str>,
    actors: Vec<String>,
) -> anyhow::Result<()> {
    let identities = identities(incident, principal, actors).await?;
    scrub(context, identities.as_ref());
    Ok(())
}

async fn identities(
    incident: &Incident,
    principal: Option<&str>,
    actors: Vec<String>,
) -> anyhow::Result<Option<Regex>> {
    let actors: BTreeSet<String> = actors
        .into_iter()
        .chain(
            [
                incident.assigned_to.as_deref(),
                incident.comms_owner.as_deref(),
                incident.acknowledged_by.as_deref(),
                incident.resolved_by.as_deref(),
                incident.fix_applied_by.as_deref(),
                incident.cause_reviewed_by.as_deref(),
                principal,
            ]
            .into_iter()
            .flatten()
            .map(str::to_string),
        )
        .filter(|actor| !actor.is_empty() && !matches!(actor.as_str(), "system" | "ai"))
        .collect();
    let mut known = actors.clone();
    let actors: Vec<_> = actors.into_iter().collect();
    let db = get_orm_client_rw().await;
    for chunk in actors.chunks(256) {
        let users: Vec<(String, String, String)> = users::Entity::find()
            .select_only()
            .columns([
                users::Column::Id,
                users::Column::FirstName,
                users::Column::LastName,
            ])
            .filter(
                Condition::any()
                    .add(users::Column::Id.is_in(chunk.iter().cloned()))
                    .add(users::Column::Email.is_in(chunk.iter().cloned())),
            )
            .into_tuple()
            .all(db)
            .await?;
        for (id, first, last) in users {
            known.extend([id, format!("{first} {last}"), first, last]);
        }
    }
    for actor in &actors {
        if let Some((local, _)) = actor.split_once('@') {
            known.insert(local.to_string());
        }
    }
    identity_pattern(known.into_iter().collect())
}

fn identity_pattern(mut values: Vec<String>) -> anyhow::Result<Option<Regex>> {
    values.retain(|value| !value.trim().is_empty());
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    if values.is_empty() {
        return Ok(None);
    }
    let values: Vec<_> = values
        .iter()
        .map(|value| regex::escape(value.trim()))
        .collect();
    let pattern = format!(r"\b(?:{})\b", values.join("|"));
    Ok(Some(
        RegexBuilder::new(&pattern).case_insensitive(true).build()?,
    ))
}

fn scrub(value: &mut Value, identities: Option<&Regex>) {
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                match key.as_str() {
                    "actor" | "kind" | "role" | "verdict" | "sections" | "data_sharing_level"
                    | "severity" | "status" | "resolution_cause" | "customer_impact" | "id"
                    | "evidence_ids" | "attempt_id" => {}
                    "result_summary" => scrub_result(value, identities),
                    _ => scrub(value, identities),
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|value| scrub(value, identities)),
        Value::String(text) => scrub_text(text, identities),
        _ => {}
    }
}

fn scrub_result(value: &mut Value, identities: Option<&Regex>) {
    if let Some(text) = value.as_str()
        && let Ok(mut data @ (Value::Object(_) | Value::Array(_))) =
            serde_json::from_str::<Value>(text)
    {
        scrub_result_data(&mut data, identities, IdentityScope::None);
        *value = Value::String(data.to_string());
        return;
    }
    scrub_result_data(value, identities, IdentityScope::None);
}

fn scrub_result_data(value: &mut Value, identities: Option<&Regex>, scope: IdentityScope) {
    if scope == IdentityScope::Field
        || (scope == IdentityScope::Entity && !(value.is_object() || value.is_array()))
    {
        *value = Value::String("[person]".into());
        return;
    }
    match value {
        Value::Object(map) => {
            let fields = std::mem::take(map);
            for (mut key, mut value) in fields {
                scrub_result_data(&mut value, identities, scope.child(&key));
                scrub_text(&mut key, identities);
                map.insert(key, value);
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|value| scrub_result_data(value, identities, scope)),
        Value::String(text) => scrub_text(text, identities),
        _ => {}
    }
}

fn identity_namespace(key: &str) -> bool {
    matches!(
        normalized_key(key).as_str(),
        "user"
            | "users"
            | "enduser"
            | "endusers"
            | "person"
            | "people"
            | "actor"
            | "actors"
            | "author"
            | "authors"
            | "responder"
            | "responders"
            | "principal"
            | "principals"
    )
}

fn normalized_key(key: &str) -> String {
    key.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn scrub_text(text: &mut String, identities: Option<&Regex>) {
    if let std::borrow::Cow::Owned(replaced) = LINK.replace_all(text, "[link]") {
        *text = replaced;
    }
    if let std::borrow::Cow::Owned(replaced) = EMAIL.replace_all(text, "[person]") {
        *text = replaced;
    }
    if let Some(pattern) = identities
        && let std::borrow::Cow::Owned(replaced) = pattern.replace_all(text, "[person]")
    {
        *text = replaced;
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn removes_identity_text_and_identity_fields_preserving_fact_shape() {
        let pattern = identity_pattern(vec!["Ana Perez".into(), "u-123".into()]).unwrap();
        let mut context = json!({
            "timeline": [{"actor": "lead", "text": "Ana Perez and x@example.com saw https://example.com/incidents/other"}],
            "incident": {"title": "An interruption"},
            "evidence": [{"id": "run:1", "result_summary": r#"{"sample":[{"user_id":"different-id","message":"u-123"}]}"#}],
        });
        scrub(&mut context, pattern.as_ref());
        assert_eq!(context["timeline"][0]["actor"], "lead");
        assert_eq!(
            context["timeline"][0]["text"],
            "[person] and [person] saw [link]"
        );
        assert_eq!(context["evidence"][0]["id"], "run:1");
        let result: Value =
            serde_json::from_str(context["evidence"][0]["result_summary"].as_str().unwrap())
                .unwrap();
        assert_eq!(
            result["sample"],
            json!([{"user_id": "[person]", "message": "[person]"}])
        );
    }

    #[test]
    fn declared_summary_masks_identities_under_objects_arrays_and_dotted_keys() {
        let summary = json!({
            "sample": [{
                "details": {"users": [
                    {"profile": {"id": 123, "displayName": "Unknown Person", "role": "owner"}},
                    "unknown-id",
                ]},
                "otel.enduser.id": "hidden",
                "userId": "hidden",
                "actorId": "hidden",
                "device": {"id": "keep", "name": "keep"},
            }],
        });
        let mut context = json!({"declared_context": {"result_summary": summary.to_string()}});
        scrub(&mut context, None);
        let result: Value = serde_json::from_str(
            context["declared_context"]["result_summary"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            result["sample"][0],
            json!({
                "details": {"users": [
                    {"profile": {"id": "[person]", "displayName": "[person]", "role": "owner"}},
                    "[person]",
                ]},
                "otel.enduser.id": "[person]",
                "userId": "[person]",
                "actorId": "[person]",
                "device": {"id": "keep", "name": "keep"},
            })
        );
    }
}
