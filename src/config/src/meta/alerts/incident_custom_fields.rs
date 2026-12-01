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

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

pub const MAX_FIELDS: usize = 30;
pub const MAX_TYPES: usize = 20;
pub const DEFAULT_TYPE_NAME: &str = "Default";
const MAX_TEXT_LENGTH: usize = 500;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FieldKind {
    SingleSelect,
    MultiSelect,
    Text,
    Number,
    Link,
}

impl FieldKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SingleSelect => "single_select",
            Self::MultiSelect => "multi_select",
            Self::Text => "text",
            Self::Number => "number",
            Self::Link => "link",
        }
    }
}

impl std::str::FromStr for FieldKind {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "single_select" => Ok(Self::SingleSelect),
            "multi_select" => Ok(Self::MultiSelect),
            "text" => Ok(Self::Text),
            "number" => Ok(Self::Number),
            "link" => Ok(Self::Link),
            _ => Err("invalid field kind"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RequiredAt {
    #[default]
    Never,
    Declare,
    Resolve,
}

impl RequiredAt {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Never => "never",
            Self::Declare => "declare",
            Self::Resolve => "resolve",
        }
    }
}

impl std::str::FromStr for RequiredAt {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "never" => Ok(Self::Never),
            "declare" => Ok(Self::Declare),
            "resolve" => Ok(Self::Resolve),
            _ => Err("invalid required stage"),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
pub struct FieldDef {
    pub id: String,
    pub key: String,
    pub label: String,
    pub kind: FieldKind,
    pub options: Vec<FieldOption>,
    pub required_at: RequiredAt,
    pub export_to_stream: bool,
    pub position: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
}

impl FieldDef {
    pub fn is_required_at(&self, stage: RequiredAt, kind: Option<&IncidentType>) -> bool {
        if self.archived_at.is_some() || stage == RequiredAt::Never {
            return false;
        }
        self.required_at == stage
            || kind.is_some_and(|kind| match stage {
                RequiredAt::Declare => kind.required_at_declare_ids.contains(&self.id),
                RequiredAt::Resolve => kind.required_at_resolve_ids.contains(&self.id),
                RequiredAt::Never => false,
            })
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FieldOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FieldDefInput {
    pub key: Option<String>,
    pub label: String,
    pub kind: FieldKind,
    #[serde(default)]
    pub options: Vec<FieldOption>,
    #[serde(default)]
    pub required_at: RequiredAt,
    #[serde(default)]
    pub export_to_stream: bool,
    #[serde(default)]
    pub position: i32,
}

impl FieldDefInput {
    pub fn validate(&self, key: &str) -> Result<(), String> {
        if !valid_key(key) {
            return Err("key must contain 1 to 64 lowercase letters, digits or underscores".into());
        }
        validate_length(&self.label, 128, "label")?;
        if !matches!(self.kind, FieldKind::SingleSelect | FieldKind::MultiSelect)
            && !self.options.is_empty()
        {
            return Err("options are only allowed on select fields".into());
        }
        let mut ids = std::collections::HashSet::new();
        for option in &self.options {
            if option.id.is_empty() || option.id.contains(',') || !ids.insert(&option.id) {
                return Err("option ids must be nonempty, unique and contain no commas".into());
            }
            validate_length(&option.label, 128, "option label")?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
pub struct IncidentType {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required_at_declare_ids: Vec<String>,
    pub required_at_resolve_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_template_key: Option<String>,
    pub is_default: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
pub struct IncidentTypeSummary {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct IncidentTypeInput {
    pub name: String,
    pub description: Option<String>,
    #[serde(default)]
    pub required_at_declare_ids: Vec<String>,
    #[serde(default)]
    pub required_at_resolve_ids: Vec<String>,
    pub review_template_key: Option<String>,
}

impl IncidentTypeInput {
    pub fn validate(&self) -> Result<(), String> {
        validate_length(&self.name, 64, "type name")?;
        if let Some(key) = &self.review_template_key {
            validate_length(key, 32, "review template key")?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FieldValueInput {
    pub field_key: String,
    #[serde(deserialize_with = "Value::deserialize")]
    pub value: Value,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
pub struct FieldValue {
    pub key: String,
    pub label: String,
    pub kind: FieldKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub num: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_ids: Option<Vec<String>>,
    pub archived: bool,
}

#[derive(Debug, PartialEq)]
pub enum StoredValue {
    Text(String),
    Number(f64),
}

impl StoredValue {
    pub fn parse(def: &FieldDef, value: &Value) -> Result<Option<Self>, String> {
        let invalid = || format!("Invalid value for {}", def.key);
        if def.archived_at.is_some() {
            return Err(format!("Field {} is archived", def.key));
        }
        if value.is_null() {
            return Ok(None);
        }
        match def.kind {
            FieldKind::Number => value
                .as_f64()
                .map(|num| Some(Self::Number(num)))
                .ok_or_else(invalid),
            FieldKind::Text | FieldKind::Link => {
                let text = value.as_str().ok_or_else(invalid)?;
                if text.trim().is_empty() {
                    return Ok(None);
                }
                if (def.kind == FieldKind::Text && text.chars().count() > MAX_TEXT_LENGTH)
                    || (def.kind == FieldKind::Link && !valid_link(text))
                {
                    return Err(invalid());
                }
                Ok(Some(Self::Text(text.to_owned())))
            }
            FieldKind::SingleSelect | FieldKind::MultiSelect => {
                let selected = select_ids(def.kind, value).ok_or_else(invalid)?;
                if selected.iter().any(|id| {
                    !def.options
                        .iter()
                        .any(|option| option.id == *id && !option.archived)
                }) {
                    return Err(invalid());
                }
                Ok((!selected.is_empty()).then(|| Self::Text(selected.join(","))))
            }
        }
    }
}

pub fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

pub fn validate_limit(count: usize, limit: usize) -> Result<(), String> {
    if count < limit {
        Ok(())
    } else {
        Err(format!("Limit of {limit} reached"))
    }
}

fn validate_length(value: &str, limit: usize, name: &str) -> Result<(), String> {
    if value.trim().is_empty() || value.chars().count() > limit {
        Err(format!("{name} must contain 1 to {limit} characters"))
    } else {
        Ok(())
    }
}

fn valid_link(value: &str) -> bool {
    url::Url::parse(value)
        .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
}

fn select_ids(kind: FieldKind, value: &Value) -> Option<Vec<&str>> {
    if kind == FieldKind::SingleSelect {
        return value.as_str().map(|id| vec![id]);
    }
    let mut ids = value
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()?;
    ids.sort_unstable();
    ids.dedup();
    Some(ids)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn catalog_limits_and_keys() {
        for (count, limit) in [(29, MAX_FIELDS), (19, MAX_TYPES)] {
            assert!(validate_limit(count, limit).is_ok());
            assert!(validate_limit(count + 1, limit).is_err());
        }
        assert!(valid_key("region_2"));
        for key in ["", "Region", "root-cause", "a b", &"a".repeat(65)] {
            assert!(!valid_key(key), "{key}");
        }
    }

    #[test]
    fn field_values_enforce_length_link_scheme_and_active_options() {
        let mut def = FieldDef {
            id: "field".into(),
            key: "field".into(),
            label: "Field".into(),
            kind: FieldKind::Text,
            options: vec![],
            required_at: RequiredAt::Never,
            export_to_stream: false,
            position: 0,
            archived_at: None,
        };
        assert!(StoredValue::parse(&def, &json!("é".repeat(500))).is_ok());
        assert!(StoredValue::parse(&def, &json!("é".repeat(501))).is_err());
        def.kind = FieldKind::Link;
        for link in ["http://example.org", "https://example.org/path"] {
            assert!(StoredValue::parse(&def, &json!(link)).is_ok());
        }
        for link in ["ftp://example.org", "/path"] {
            assert!(StoredValue::parse(&def, &json!(link)).is_err());
        }
        def.options = vec![
            FieldOption {
                id: "active".into(),
                label: "Active".into(),
                archived: false,
            },
            FieldOption {
                id: "archived".into(),
                label: "Archived".into(),
                archived: true,
            },
        ];
        def.kind = FieldKind::SingleSelect;
        assert!(StoredValue::parse(&def, &json!("active")).is_ok());
        assert!(StoredValue::parse(&def, &json!("archived")).is_err());
        def.kind = FieldKind::MultiSelect;
        assert!(StoredValue::parse(&def, &json!(["active", "archived"])).is_err());
        def.archived_at = Some(1);
        assert!(StoredValue::parse(&def, &Value::Null).is_err());
    }
}
