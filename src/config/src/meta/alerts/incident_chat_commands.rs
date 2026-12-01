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

use std::collections::BTreeMap;

use chrono::DateTime;
use reqwest::Method;
use serde::Serialize;
use serde_json::{Value, json};

use super::{
    incident_chat::{ChatRoomState, FactLine, Facts, facts_lines},
    incident_custom_fields::{
        FieldDef, FieldKind, FieldValueInput, IncidentType, RequiredAt, StoredValue, valid_key,
    },
    incident_fields::{CustomerImpact, ImpactWindow},
    incidents::{
        DeclareRequest, IncidentSeverity, IncidentStatus, StakeholderAudience,
        StakeholderSendRequest,
    },
    recovery::transitions::Phase,
};
use crate::meta::oncall::response::ResolutionCause;

pub const COMMANDS: &[HelpLine] = &[
    HelpLine {
        usage: "declare [title]",
        what: "Open the incident declaration form.",
    },
    HelpLine {
        usage: "update [INC-<n>] <text>",
        what: "Post a stakeholder update.",
    },
    HelpLine {
        usage: "severity [INC-<n>] <p1-p4>",
        what: "Set the severity.",
    },
    HelpLine {
        usage: "lead [INC-<n>] <mention>",
        what: "Assign the incident lead.",
    },
    HelpLine {
        usage: "comms [INC-<n>] <mention>",
        what: "Assign the communications owner.",
    },
    HelpLine {
        usage: "page [INC-<n>] <team>",
        what: "Page an on-call team.",
    },
    HelpLine {
        usage: "field [INC-<n>] <key> <value>",
        what: "Set a custom field.",
    },
    HelpLine {
        usage: "type [INC-<n>] <name>",
        what: "Set the incident type.",
    },
    HelpLine {
        usage: "status [INC-<n>]",
        what: "Show the incident facts.",
    },
    HelpLine {
        usage: "resolve [INC-<n>]",
        what: "Open the incident resolution form.",
    },
    HelpLine {
        usage: "help",
        what: "Show the incident commands.",
    },
];
pub const INCIDENT_TARGET_HELP: &str =
    "Name the incident, such as `INC-2490`, or run this in the incident channel.";
const TITLE: &str = "title";
const SEVERITY: &str = "severity";
const SERVICE: &str = "service";
const TYPE_ID: &str = "type_id";
const CUSTOMER_IMPACT: &str = "customer_impact";
const IMPACT_START: &str = "impact_start_at";
const IMPACT_END: &str = "impact_end_at";
const CAUSE: &str = "resolution_cause";
const NOTE: &str = "resolution_note";
const SEVERITIES: [IncidentSeverity; 4] = [
    IncidentSeverity::P1,
    IncidentSeverity::P2,
    IncidentSeverity::P3,
    IncidentSeverity::P4,
];
const IMPACTS: [(CustomerImpact, &str); 3] = [
    (CustomerImpact::Confirmed, "Confirmed"),
    (CustomerImpact::None, "None"),
    (CustomerImpact::Unknown, "Unknown"),
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HelpLine {
    pub usage: &'static str,
    pub what: &'static str,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IncidentCommand {
    Declare {
        title: Option<String>,
    },
    Targeted {
        number: Option<i64>,
        action: IncidentAction,
    },
    Help,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IncidentAction {
    Update { text: String },
    Severity(IncidentSeverity),
    Lead { mention: String },
    Comms { mention: String },
    Page { team: String },
    Field { key: String, value: String },
    Type { name: String },
    Status,
    Resolve,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IncidentTarget {
    Number(i64),
    Channel,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
#[error("{0}")]
pub struct CommandError(pub &'static str);

#[derive(Debug)]
pub enum IncidentEdit<'a> {
    Update {
        text: &'a str,
        also_status_page: bool,
    },
    Severity(IncidentSeverity),
    Lead {
        email: &'a str,
    },
    Comms {
        email: &'a str,
    },
    Page {
        team_id: &'a str,
    },
    Field(&'a FieldValueInput),
    Type {
        type_id: &'a str,
    },
    Resolve(&'a ResolveBody),
}

#[derive(Clone, Debug, PartialEq)]
pub struct CommandRequest {
    pub method: Method,
    pub path: String,
    pub body: Value,
    pub idempotency_key: Option<String>,
}

/// Use each form field's key and submit times as Unix microseconds, numbers as JSON numbers,
/// and selections as option values (an array for multi-select).
pub type FormValues = BTreeMap<String, Value>;
pub type FormErrors = Vec<(String, String)>;

#[derive(Clone, Debug, PartialEq)]
pub struct FormField {
    pub key: String,
    pub label: String,
    pub kind: FormKind,
    pub required: bool,
    pub initial: Option<Value>,
    pub hint: Option<String>,
}

impl FormField {
    fn new(key: &str, label: &str, kind: FormKind, required: bool, initial: Option<Value>) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            kind,
            required,
            initial,
            hint: None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FormKind {
    Text,
    Link,
    Number,
    Select { options: Vec<FormOption> },
    MultiSelect { options: Vec<FormOption> },
    Time,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FormOption {
    pub value: String,
    pub label: String,
}

impl FormOption {
    fn new(value: &str, label: &str) -> Self {
        Self {
            value: value.into(),
            label: label.into(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DeclarePrefill<'a> {
    pub title: Option<&'a str>,
    pub severity: Option<IncidentSeverity>,
    pub service: Option<&'a str>,
    pub type_id: Option<&'a str>,
}

#[derive(Clone, Debug, Default)]
pub struct ResolvePrefill<'a> {
    pub customer_impact: Option<CustomerImpact>,
    pub window: Option<ImpactWindow>,
    pub cause: Option<ResolutionCause>,
    pub cause_hint: Option<&'a str>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ResolveBody {
    status: IncidentStatus,
    customer_impact: CustomerImpact,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution_cause: Option<ResolutionCause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    impact_start_at: Option<Option<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    impact_end_at: Option<Option<i64>>,
    fields: Vec<FieldValueInput>,
}

impl ResolveBody {
    fn new(
        impact: CustomerImpact,
        window: Option<ImpactWindow>,
        cause: Option<ResolutionCause>,
        note: Option<String>,
        fields: Vec<FieldValueInput>,
    ) -> Self {
        // Sending both timestamps as null clears a previously recorded window.
        let clear = impact == CustomerImpact::None;
        Self {
            status: IncidentStatus::Resolved,
            customer_impact: impact,
            resolution_cause: cause,
            resolution_note: note,
            impact_start_at: window
                .map(|window| Some(window.start))
                .or(clear.then_some(None)),
            impact_end_at: window.map(|window| window.end).or(clear.then_some(None)),
            fields,
        }
    }
}

pub fn parse(line: &str) -> Result<IncidentCommand, CommandError> {
    let (first, rest) = word(line);
    let (name, args, before) = if let Some(number) = reference_digits(first) {
        let (name, args) = word(rest);
        (name, args, Some(number))
    } else {
        (first, rest, None)
    };
    let name = name.to_ascii_lowercase();
    match name.as_str() {
        "declare" if before.is_some() => {
            Err(CommandError("Declare opens a form for a new incident."))
        }
        "declare" => Ok(IncidentCommand::Declare {
            title: (!args.is_empty()).then(|| args.to_owned()),
        }),
        "update" | "severity" | "lead" | "comms" | "page" | "field" | "type" | "status"
        | "resolve" => {
            let (first, tail) = word(args);
            let after = reference_digits(first);
            if before.is_some() && after.is_some() {
                return Err(CommandError("Specify one incident number."));
            }
            let number = before.or(after).map(parse_number).transpose()?;
            let args = if after.is_some() { tail } else { args };
            Ok(IncidentCommand::Targeted {
                number,
                action: parse_action(&name, args)?,
            })
        }
        _ => Ok(IncidentCommand::Help),
    }
}

pub fn normalize_severity(value: &str) -> Result<IncidentSeverity, CommandError> {
    value
        .parse()
        .map_err(|_| CommandError("Choose a severity from P1 to P4."))
}

pub fn incident_target(
    number: Option<i64>,
    in_incident_channel: bool,
) -> Result<IncidentTarget, CommandError> {
    if let Some(number) = number {
        Ok(IncidentTarget::Number(number))
    } else if in_incident_channel {
        Ok(IncidentTarget::Channel)
    } else {
        Err(CommandError(INCIDENT_TARGET_HELP))
    }
}

pub fn commands_allowed(
    security_case: bool,
    room_state: Option<ChatRoomState>,
) -> Result<(), CommandError> {
    if security_case || room_state == Some(ChatRoomState::Restricted) {
        return Err(CommandError("Incident commands are unavailable here."));
    }
    Ok(())
}

pub fn declare_request(org: &str, body: &DeclareRequest, idempotency_key: &str) -> CommandRequest {
    CommandRequest {
        method: Method::POST,
        path: format!("{}/declare", incident_base(org)),
        body: json!(body),
        idempotency_key: Some(idempotency_key.to_owned()),
    }
}

pub fn edit_request(org: &str, incident_id: &str, edit: IncidentEdit<'_>) -> CommandRequest {
    let (method, suffix, body) = match edit {
        IncidentEdit::Update {
            text,
            also_status_page,
        } => (
            Method::POST,
            "status_update/send",
            json!(StakeholderSendRequest {
                audience: StakeholderAudience::Team,
                text: text.to_owned(),
                also_status_page: Some(also_status_page),
            }),
        ),
        IncidentEdit::Page { team_id } => {
            (Method::POST, "page_team", json!({ "team_id": team_id }))
        }
        IncidentEdit::Severity(severity) => {
            (Method::PATCH, "update", json!({ "severity": severity }))
        }
        IncidentEdit::Lead { email } => (Method::PATCH, "update", json!({ "assigned_to": email })),
        IncidentEdit::Comms { email } => (Method::PATCH, "update", json!({ "comms_owner": email })),
        IncidentEdit::Field(input) => (Method::PATCH, "update", json!({ "fields": [input] })),
        IncidentEdit::Type { type_id } => (Method::PATCH, "update", json!({ "type_id": type_id })),
        IncidentEdit::Resolve(body) => (Method::PATCH, "update", json!(body)),
    };
    CommandRequest {
        method,
        path: format!(
            "{}/{}/{suffix}",
            incident_base(org),
            urlencoding::encode(incident_id)
        ),
        body,
        idempotency_key: None,
    }
}

pub fn field_input(def: &FieldDef, raw: &str) -> Result<FieldValueInput, CommandError> {
    let value = match def.kind {
        FieldKind::Number => raw
            .parse::<f64>()
            .ok()
            .filter(|num| num.is_finite())
            .map(Value::from)
            .ok_or(CommandError("Enter a valid number."))?,
        FieldKind::MultiSelect => {
            let options = raw
                .split(',')
                .map(|value| field_option_id(def, value.trim()))
                .collect::<Result<Vec<_>, _>>()?;
            json!(options)
        }
        FieldKind::SingleSelect => json!(field_option_id(def, raw)?),
        FieldKind::Text | FieldKind::Link => json!(raw),
    };
    StoredValue::parse(def, &value)
        .ok()
        .flatten()
        .ok_or(CommandError("Enter a valid value for this field."))?;
    Ok(FieldValueInput {
        field_key: def.key.clone(),
        value,
    })
}

pub fn declare_form(
    prefill: &DeclarePrefill<'_>,
    types: &[IncidentType],
    catalog: &[FieldDef],
) -> Vec<FormField> {
    let selected = declare_type(types, prefill.type_id);
    let options = types
        .iter()
        .filter(|kind| kind.archived_at.is_none())
        .map(|kind| FormOption::new(&kind.id, &kind.name))
        .collect();
    let mut form = vec![
        FormField::new(
            TITLE,
            "Title",
            FormKind::Text,
            true,
            prefill.title.map(Value::from),
        ),
        FormField::new(
            SEVERITY,
            "Severity",
            FormKind::Select {
                options: SEVERITIES
                    .map(|value| FormOption::new(value.as_str(), value.as_str()))
                    .into(),
            },
            true,
            Some(json!(prefill.severity.unwrap_or(IncidentSeverity::P2))),
        ),
        FormField::new(
            SERVICE,
            "Service",
            FormKind::Text,
            false,
            prefill.service.map(Value::from),
        ),
        FormField::new(
            TYPE_ID,
            "Incident type",
            FormKind::Select { options },
            false,
            selected.map(|kind| json!(kind.id)),
        ),
    ];
    form.extend(declare_fields(catalog, selected).map(custom_form_field));
    form
}

pub fn validate_declare(
    values: &FormValues,
    types: &[IncidentType],
    catalog: &[FieldDef],
) -> Result<DeclareRequest, FormErrors> {
    let mut errors = Vec::new();
    let title = form_text(values, TITLE, &mut errors).unwrap_or_default();
    if title.is_empty() || title.chars().count() > 256 {
        form_error(&mut errors, TITLE, "Enter a title of 1 to 256 characters.");
    }
    let severity =
        form_text(values, SEVERITY, &mut errors).and_then(|value| normalize_severity(value).ok());
    if severity.is_none() {
        form_error(&mut errors, SEVERITY, "Choose a severity from P1 to P4.");
    }
    let service = form_text(values, SERVICE, &mut errors).map(str::to_owned);
    let type_id = form_text(values, TYPE_ID, &mut errors);
    let selected = declare_type(types, type_id);
    if type_id.is_some() && selected.is_none() {
        form_error(&mut errors, TYPE_ID, "Choose an available incident type.");
    }
    let fields = validate_custom_fields(values, declare_fields(catalog, selected), &mut errors);
    match severity {
        Some(severity) if errors.is_empty() => Ok(DeclareRequest {
            title: title.to_owned(),
            severity,
            service,
            type_id: type_id.map(str::to_owned),
            fields,
            env: None,
            region: None,
            note: None,
            source: None,
            impact_start_at: None,
            page_team_id: None,
            page_through_downtime: false,
        }),
        _ => Err(errors),
    }
}

pub fn resolve_form(prefill: &ResolvePrefill<'_>, required: &[FieldDef]) -> Vec<FormField> {
    let impact = prefill.customer_impact.unwrap_or(CustomerImpact::Unknown);
    let window = prefill.window.filter(|_| impact != CustomerImpact::None);
    let mut cause = FormField::new(
        CAUSE,
        "Cause",
        FormKind::Select {
            options: ResolutionCause::ALL
                .iter()
                .map(|cause| {
                    let value = cause.as_str();
                    FormOption::new(value, &sentence_case(value))
                })
                .collect(),
        },
        false,
        prefill.cause.map(|cause| json!(cause)),
    );
    cause.hint = prefill.cause_hint.map(str::to_owned);
    let mut form = vec![
        FormField::new(
            CUSTOMER_IMPACT,
            "Customer impact",
            FormKind::Select {
                options: IMPACTS
                    .map(|(impact, label)| FormOption::new(impact.as_str(), label))
                    .into(),
            },
            true,
            Some(json!(impact)),
        ),
        FormField::new(
            IMPACT_START,
            "Impact window start",
            FormKind::Time,
            impact == CustomerImpact::Confirmed,
            window.map(|window| json!(window.start)),
        ),
        FormField::new(
            IMPACT_END,
            "Impact window end",
            FormKind::Time,
            impact == CustomerImpact::Confirmed,
            window.and_then(|window| window.end).map(|end| json!(end)),
        ),
        cause,
        FormField::new(NOTE, "Cause details", FormKind::Text, false, None),
    ];
    form.extend(required.iter().map(custom_form_field));
    form
}

pub fn validate_resolve(
    values: &FormValues,
    required: &[FieldDef],
) -> Result<ResolveBody, FormErrors> {
    let mut errors = Vec::new();
    let impact = form_text(values, CUSTOMER_IMPACT, &mut errors)
        .and_then(|value| IMPACTS.iter().find(|(impact, _)| impact.as_str() == value))
        .map(|(impact, _)| *impact);
    if impact.is_none() {
        form_error(&mut errors, CUSTOMER_IMPACT, "Choose the customer impact.");
    }
    let window = match impact {
        Some(impact) if impact != CustomerImpact::None => {
            validate_window(values, impact, &mut errors)
        }
        _ => None,
    };
    let cause = form_text(values, CAUSE, &mut errors).and_then(|value| {
        let cause = ResolutionCause::from_str_opt(value);
        if cause.is_none() {
            form_error(&mut errors, CAUSE, "Choose an available cause.");
        }
        cause
    });
    let note = form_text(values, NOTE, &mut errors);
    if note.is_some_and(|note| note.chars().count() > 2000) {
        form_error(&mut errors, NOTE, "Enter no more than 2000 characters.");
    }
    let fields = validate_custom_fields(values, required.iter(), &mut errors);
    match impact {
        Some(impact) if errors.is_empty() => Ok(ResolveBody::new(
            impact,
            window,
            cause,
            note.map(str::to_owned),
            fields,
        )),
        _ => Err(errors),
    }
}

pub fn status_reply(facts: &Facts) -> Result<String, CommandError> {
    commands_allowed(facts.restricted, None)?;
    Ok(facts_lines(facts)
        .into_iter()
        .map(render_fact)
        .collect::<Vec<_>>()
        .join("\n"))
}

fn word(line: &str) -> (&str, &str) {
    let line = line.trim();
    line.split_once(char::is_whitespace)
        .map_or((line, ""), |(first, rest)| (first, rest.trim_start()))
}

fn reference_digits(token: &str) -> Option<&str> {
    let (prefix, digits) = token.split_at_checked(4)?;
    (prefix.eq_ignore_ascii_case("INC-")
        && !digits.is_empty()
        && digits.bytes().all(|byte| byte.is_ascii_digit()))
    .then_some(digits)
}

fn parse_number(digits: &str) -> Result<i64, CommandError> {
    digits
        .parse::<i64>()
        .ok()
        .filter(|number| *number > 0)
        .ok_or(CommandError("Enter a valid incident number."))
}

fn parse_action(name: &str, args: &str) -> Result<IncidentAction, CommandError> {
    let action = match name {
        "update" if !args.is_empty() && args.chars().count() <= 4000 => {
            IncidentAction::Update { text: args.into() }
        }
        "update" => return Err(CommandError("Enter an update of 1 to 4000 characters.")),
        "severity" => IncidentAction::Severity(normalize_severity(args)?),
        "lead" | "comms" if args.is_empty() || args.contains(char::is_whitespace) => {
            return Err(CommandError("Provide one user mention."));
        }
        "lead" => IncidentAction::Lead {
            mention: args.into(),
        },
        "comms" => IncidentAction::Comms {
            mention: args.into(),
        },
        "page" if !args.is_empty() => IncidentAction::Page { team: args.into() },
        "page" => return Err(CommandError("Provide an on-call team name.")),
        "field" => {
            let (key, value) = word(args);
            if !valid_key(key) || value.is_empty() {
                return Err(CommandError("Provide a field key and value."));
            }
            IncidentAction::Field {
                key: key.into(),
                value: value.into(),
            }
        }
        "type" if !args.is_empty() => IncidentAction::Type { name: args.into() },
        "type" => return Err(CommandError("Provide an incident type name.")),
        "status" if args.is_empty() => IncidentAction::Status,
        "resolve" if args.is_empty() => IncidentAction::Resolve,
        _ => return Err(CommandError("This command only takes an incident number.")),
    };
    Ok(action)
}

fn incident_base(org: &str) -> String {
    format!("/api/v2/{}/alerts/incidents", urlencoding::encode(org))
}

fn field_option_id<'a>(def: &'a FieldDef, input: &str) -> Result<&'a str, CommandError> {
    let active = def.options.iter().filter(|option| !option.archived);
    if let Some(option) = active.clone().find(|option| option.id == input) {
        return Ok(&option.id);
    }
    let mut labels = active.filter(|option| option.label.eq_ignore_ascii_case(input));
    match (labels.next(), labels.next()) {
        (Some(option), None) => Ok(&option.id),
        (Some(_), Some(_)) => Err(CommandError("Choose an option by ID.")),
        (None, _) => Err(CommandError("Choose an available option.")),
    }
}

fn declare_type<'a>(types: &'a [IncidentType], type_id: Option<&str>) -> Option<&'a IncidentType> {
    types
        .iter()
        .filter(|kind| kind.archived_at.is_none())
        .find(|kind| type_id.map_or(kind.is_default, |id| kind.id == id))
}

fn declare_fields<'a>(
    catalog: &'a [FieldDef],
    kind: Option<&'a IncidentType>,
) -> impl Iterator<Item = &'a FieldDef> {
    catalog
        .iter()
        .filter(move |def| def.is_required_at(RequiredAt::Declare, kind))
}

fn custom_key(key: &str) -> String {
    // Custom keys can match built-in field names.
    format!("custom.{key}")
}

fn custom_form_field(def: &FieldDef) -> FormField {
    let options = || {
        def.options
            .iter()
            .filter(|option| !option.archived)
            .map(|option| FormOption::new(&option.id, &option.label))
            .collect()
    };
    let kind = match def.kind {
        FieldKind::Text => FormKind::Text,
        FieldKind::Link => FormKind::Link,
        FieldKind::Number => FormKind::Number,
        FieldKind::SingleSelect => FormKind::Select { options: options() },
        FieldKind::MultiSelect => FormKind::MultiSelect { options: options() },
    };
    FormField::new(&custom_key(&def.key), &def.label, kind, true, None)
}

fn form_text<'a>(values: &'a FormValues, key: &str, errors: &mut FormErrors) -> Option<&'a str> {
    match values.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.trim()).filter(|text| !text.is_empty()),
        Some(_) => {
            form_error(errors, key, "Enter a valid value.");
            None
        }
    }
}

fn form_error(errors: &mut FormErrors, key: &str, message: &str) {
    if !errors.iter().any(|(field, _)| field == key) {
        errors.push((key.to_owned(), message.to_owned()));
    }
}

fn validate_custom_fields<'a>(
    values: &FormValues,
    required: impl IntoIterator<Item = &'a FieldDef>,
    errors: &mut FormErrors,
) -> Vec<FieldValueInput> {
    let mut fields = Vec::new();
    for def in required {
        let key = custom_key(&def.key);
        let value = values.get(&key).unwrap_or(&Value::Null);
        match StoredValue::parse(def, value) {
            Ok(Some(_)) => fields.push(FieldValueInput {
                field_key: def.key.clone(),
                value: value.clone(),
            }),
            Ok(None) => form_error(errors, &key, "Fill this field."),
            Err(_) => form_error(errors, &key, "Enter a valid value."),
        }
    }
    fields
}

fn validate_window(
    values: &FormValues,
    impact: CustomerImpact,
    errors: &mut FormErrors,
) -> Option<ImpactWindow> {
    let confirmed = impact == CustomerImpact::Confirmed;
    let start = form_time(values, IMPACT_START, confirmed, errors);
    let end = form_time(values, IMPACT_END, confirmed, errors);
    match (start, end) {
        (None, Some(_)) => form_error(errors, IMPACT_START, "Enter the impact start time."),
        (Some(start), Some(end)) if end < start || (confirmed && end == start) => {
            form_error(
                errors,
                IMPACT_END,
                "Enter an end time after the start time.",
            );
        }
        _ => {}
    }
    start.map(|start| ImpactWindow { start, end })
}

fn form_time(
    values: &FormValues,
    key: &str,
    required: bool,
    errors: &mut FormErrors,
) -> Option<i64> {
    match values.get(key) {
        None | Some(Value::Null) if !required => None,
        value => {
            let timestamp = value.and_then(Value::as_i64).filter(|value| *value > 0);
            if timestamp.is_none() {
                form_error(errors, key, "Enter a valid time.");
            }
            timestamp
        }
    }
}

fn sentence_case(value: &str) -> String {
    let mut label = value.replace('_', " ");
    if let Some(first) = label.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    label
}

fn render_fact(line: FactLine<'_>) -> String {
    match line {
        FactLine::Header {
            number,
            title,
            severity,
            phase,
        } => {
            let phase = match phase {
                Phase::Open => "Open",
                Phase::Mitigated => "Mitigated",
                Phase::Resolved => "Resolved",
                Phase::MergedAway => "Merged",
            };
            let number = number.map_or_else(String::new, |number| format!("INC-{number} · "));
            format!("{number}{severity} · {title} · {phase}")
        }
        FactLine::Status(status) => format!("Status: {status}"),
        FactLine::Impact(impact) => format!("Impact: {impact}"),
        FactLine::Owners { lead, comms, team } => {
            let lead = lead.unwrap_or("Unassigned");
            let comms = comms.map_or_else(String::new, |comms| format!(" · Comms: {comms}"));
            let team = team.map_or_else(String::new, |team| format!(" · Team: {team}"));
            format!("Lead: {lead}{comms}{team}")
        }
        FactLine::Recovery(recovery) => {
            let value = recovery
                .value_now
                .map_or_else(String::new, |value| format!(" · Value: {value}"));
            let due = recovery
                .due_at
                .and_then(DateTime::from_timestamp_micros)
                .map_or_else(String::new, |due| {
                    format!(" · Due: {}", due.format("%Y-%m-%d %H:%M UTC"))
                });
            format!("Recovery: {}{value}{due}", sentence_case(&recovery.state))
        }
        FactLine::StatusPage(post) => format!("Status page: {}", sentence_case(&post.state)),
        FactLine::Theory(theory) => {
            let band = theory
                .band
                .as_ref()
                .map_or_else(String::new, |band| format!(" · {band} confidence"));
            format!("Cause theory: {}{band}", theory.line)
        }
        FactLine::OpenIncident(link) => format!("Open incident: {link}"),
        FactLine::Restricted { text, .. } => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::meta::alerts::incident_custom_fields::FieldOption;

    #[test]
    fn parses_commands_and_preserves_provider_tokens_and_free_text() {
        use IncidentAction::*;

        let cases = [
            (
                "update inc-42 Fix  in progress.",
                Some(42),
                Update {
                    text: "Fix  in progress.".into(),
                },
            ),
            (
                "INC-42 SEVERITY p1",
                Some(42),
                Severity(IncidentSeverity::P1),
            ),
            (
                "lead @person",
                None,
                Lead {
                    mention: "@person".into(),
                },
            ),
            (
                "comms token:42",
                None,
                Comms {
                    mention: "token:42".into(),
                },
            ),
            (
                "page Checkout SRE",
                None,
                Page {
                    team: "Checkout SRE".into(),
                },
            ),
            (
                "field region South Asia",
                None,
                Field {
                    key: "region".into(),
                    value: "South Asia".into(),
                },
            ),
            (
                "type Customer outage",
                None,
                Type {
                    name: "Customer outage".into(),
                },
            ),
            ("status", None, Status),
            ("resolve INC-12", Some(12), Resolve),
        ];
        for (line, number, action) in cases {
            assert_eq!(
                parse(line),
                Ok(IncidentCommand::Targeted { number, action })
            );
        }
        assert_eq!(
            parse("declare"),
            Ok(IncidentCommand::Declare { title: None })
        );
        assert_eq!(
            parse(" declare INC-42 checkout errors "),
            Ok(IncidentCommand::Declare {
                title: Some("INC-42 checkout errors".into())
            })
        );
        for line in ["", "help", "unknown INC-42"] {
            assert_eq!(parse(line), Ok(IncidentCommand::Help));
        }
    }

    #[test]
    fn rejects_bad_arguments_and_normalizes_wire_severities() {
        for line in [
            "update",
            "severity p0",
            "lead @first @second",
            "comms",
            "page",
            "field region",
            "type",
            "status extra",
            "resolve INC-0",
            "INC-1 resolve INC-2",
            "status INC-999999999999999999999",
        ] {
            assert!(parse(line).is_err(), "{line}");
        }
        for (input, wire) in [("p1", "P1"), ("P2", "P2"), ("p3", "P3"), ("p4", "P4")] {
            assert_eq!(json!(normalize_severity(input).unwrap()), json!(wire));
        }
    }

    #[test]
    fn targets_the_explicit_incident_and_refuses_restricted_contexts() {
        assert_eq!(
            incident_target(Some(42), true),
            Ok(IncidentTarget::Number(42))
        );
        assert_eq!(incident_target(None, true), Ok(IncidentTarget::Channel));
        assert_eq!(
            incident_target(None, false),
            Err(CommandError(INCIDENT_TARGET_HELP))
        );
        assert!(commands_allowed(false, Some(ChatRoomState::Active)).is_ok());
        assert!(commands_allowed(true, None).is_err());
        assert_eq!(
            commands_allowed(false, Some(ChatRoomState::Restricted)),
            commands_allowed(true, None)
        );
    }

    #[test]
    fn immediate_edits_use_the_web_request_shapes() {
        let field = FieldValueInput {
            field_key: "customers".into(),
            value: json!(24),
        };
        let cases = [
            (
                IncidentEdit::Update {
                    text: "Fixed",
                    also_status_page: true,
                },
                Method::POST,
                "status_update/send",
                json!({"audience": "team", "text": "Fixed", "also_status_page": true}),
            ),
            (
                IncidentEdit::Severity(IncidentSeverity::P4),
                Method::PATCH,
                "update",
                json!({"severity": "P4"}),
            ),
            (
                IncidentEdit::Lead {
                    email: "lead@example.org",
                },
                Method::PATCH,
                "update",
                json!({"assigned_to": "lead@example.org"}),
            ),
            (
                IncidentEdit::Comms {
                    email: "comms@example.org",
                },
                Method::PATCH,
                "update",
                json!({"comms_owner": "comms@example.org"}),
            ),
            (
                IncidentEdit::Page { team_id: "team-id" },
                Method::POST,
                "page_team",
                json!({"team_id": "team-id"}),
            ),
            (
                IncidentEdit::Field(&field),
                Method::PATCH,
                "update",
                json!({"fields": [{"field_key": "customers", "value": 24}]}),
            ),
            (
                IncidentEdit::Type { type_id: "type-id" },
                Method::PATCH,
                "update",
                json!({"type_id": "type-id"}),
            ),
        ];
        for (edit, method, suffix, body) in cases {
            assert_eq!(
                edit_request("acme", "incident/id", edit),
                CommandRequest {
                    method,
                    path: format!("/api/v2/acme/alerts/incidents/incident%2Fid/{suffix}"),
                    body,
                    idempotency_key: None,
                }
            );
        }
    }

    #[test]
    fn declaration_uses_selected_type_requirements_and_preserves_built_in_fields() {
        let mut global = custom_def("title", FieldKind::Text);
        global.required_at = RequiredAt::Declare;
        let customers = custom_def("customers", FieldKind::Number);
        let catalog = [global, customers];
        let types = [IncidentType {
            id: "outage".into(),
            name: "Customer outage".into(),
            description: None,
            required_at_declare_ids: vec!["id-customers".into()],
            required_at_resolve_ids: vec![],
            review_template_key: None,
            is_default: false,
            archived_at: None,
        }];
        let prefill = DeclarePrefill {
            title: Some("Checkout errors"),
            type_id: Some("outage"),
            ..DeclarePrefill::default()
        };
        let form = declare_form(&prefill, &types, &catalog);
        assert_eq!(form[0].initial, Some(json!("Checkout errors")));
        assert_eq!(form[1].initial, Some(json!("P2")));
        assert_eq!(form[4].key, "custom.title");
        assert_eq!(form[5].kind, FormKind::Number);

        let mut values = FormValues::from([
            (TITLE.into(), json!("Checkout errors")),
            (SEVERITY.into(), json!("p2")),
            (SERVICE.into(), json!("checkout")),
            (TYPE_ID.into(), json!("outage")),
            ("custom.title".into(), json!("Secondary title")),
        ]);
        assert_eq!(
            validate_declare(&values, &types, &catalog).unwrap_err()[0].0,
            "custom.customers"
        );
        values.insert("custom.customers".into(), json!(0));
        let body = validate_declare(&values, &types, &catalog).unwrap();
        let request = declare_request("acme", &body, "stable-key");
        assert_eq!(request.method, Method::POST);
        assert_eq!(request.path, "/api/v2/acme/alerts/incidents/declare");
        assert_eq!(request.idempotency_key.as_deref(), Some("stable-key"));
        assert_eq!(
            request.body,
            json!({
                "title": "Checkout errors", "severity": "P2", "service": "checkout", "type_id": "outage",
                "fields": [{"field_key": "title", "value": "Secondary title"}, {"field_key": "customers", "value": 0}],
                "env": null, "region": null, "note": null, "source": null, "impact_start_at": null,
                "page_team_id": null, "page_through_downtime": false
            })
        );
    }

    #[test]
    fn typed_custom_values_use_active_option_ids() {
        let mut field = custom_def("regions", FieldKind::MultiSelect);
        field.options = [
            ("in", "India", false),
            ("eu", "Europe", false),
            ("us", "United States", true),
        ]
        .map(|(id, label, archived)| FieldOption {
            id: id.into(),
            label: label.into(),
            archived,
        })
        .into();
        assert_eq!(
            field_input(&field, "in, Europe").unwrap().value,
            json!(["in", "eu"])
        );
        assert!(field_input(&field, "us").is_err());
        let number = custom_def("count", FieldKind::Number);
        assert_eq!(field_input(&number, "1.5").unwrap().value, json!(1.5));
        assert!(field_input(&number, "NaN").is_err());
    }

    #[test]
    fn resolution_uses_recovery_prefill_and_sends_one_patch_with_fields() {
        let defs = [custom_def("customers", FieldKind::Number)];
        let form = resolve_form(
            &ResolvePrefill {
                customer_impact: Some(CustomerImpact::Confirmed),
                window: Some(ImpactWindow {
                    start: 5,
                    end: Some(10),
                }),
                cause: None,
                cause_hint: Some("Dependency failure · medium confidence"),
            },
            &defs,
        );
        assert!(form[1].required && form[2].required);
        assert_eq!(form[1].initial, Some(json!(5)));
        assert_eq!(form[2].initial, Some(json!(10)));
        assert_eq!(
            form[3].hint.as_deref(),
            Some("Dependency failure · medium confidence")
        );
        assert_eq!(form[3].initial, None);
        assert_eq!(form[5].key, "custom.customers");

        let values = FormValues::from([
            (CUSTOMER_IMPACT.into(), json!("confirmed")),
            (IMPACT_START.into(), json!(5)),
            (IMPACT_END.into(), json!(10)),
            (CAUSE.into(), json!("dependency_failure")),
            (NOTE.into(), json!("Confirmed with the on-call team.")),
            ("custom.customers".into(), json!(1240)),
        ]);
        let body = validate_resolve(&values, &defs).unwrap();
        let request = edit_request("acme", "id", IncidentEdit::Resolve(&body));
        assert_eq!(request.method, Method::PATCH);
        assert_eq!(request.path, "/api/v2/acme/alerts/incidents/id/update");
        assert_eq!(
            request.body,
            json!({
                "status":"resolved", "customer_impact":"confirmed", "impact_start_at":5, "impact_end_at":10,
                "resolution_cause":"dependency_failure", "resolution_note":"Confirmed with the on-call team.",
                "fields":[{"field_key":"customers","value":1240}]
            })
        );
    }

    #[test]
    fn resolution_validates_confirmed_impact_and_clears_the_window_for_none() {
        let required = [custom_def("impact", FieldKind::Text)];
        let mut values = FormValues::from([(CUSTOMER_IMPACT.into(), json!("confirmed"))]);
        let errors = validate_resolve(&values, &required).unwrap_err();
        assert_eq!(
            errors
                .iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            [IMPACT_START, IMPACT_END, "custom.impact"]
        );
        values.insert("custom.impact".into(), json!("Affected checkout"));
        values.insert(IMPACT_START.into(), json!(10));
        values.insert(IMPACT_END.into(), json!(10));
        assert_eq!(
            validate_resolve(&values, &required).unwrap_err()[0].0,
            IMPACT_END
        );
        values.insert(CUSTOMER_IMPACT.into(), json!("none"));
        let body = json!(validate_resolve(&values, &required).unwrap());
        assert_eq!(body[CUSTOMER_IMPACT], "none");
        assert_eq!(body.get(IMPACT_START), Some(&Value::Null));
        assert_eq!(body.get(IMPACT_END), Some(&Value::Null));
        values.insert(CUSTOMER_IMPACT.into(), json!("unknown"));
        values.remove(IMPACT_END);
        let body = json!(validate_resolve(&values, &required).unwrap());
        assert_eq!(body.get(IMPACT_END), Some(&Value::Null));
        values.remove(IMPACT_START);
        let body = json!(validate_resolve(&values, &required).unwrap());
        assert_eq!(body.get(IMPACT_END), None);
    }

    #[test]
    fn status_renders_facts_and_hides_restricted_incidents() {
        let mut facts = Facts {
            number: Some(42),
            title: "Checkout errors".into(),
            severity: IncidentSeverity::P2,
            status_line: "Fix in progress".into(),
            owner: Some("lead@example.org".into()),
            link: "https://example.org/incident".into(),
            ..Facts::default()
        };
        let status = status_reply(&facts).unwrap();
        assert!(status.contains("INC-42 · P2 · Checkout errors"));
        assert!(status.contains("Fix in progress"));
        assert!(status.contains("lead@example.org"));
        assert!(status.contains(&facts.link));
        facts.restricted = true;
        assert_eq!(
            status_reply(&facts),
            Err(CommandError("Incident commands are unavailable here."))
        );
    }

    fn custom_def(key: &str, kind: FieldKind) -> FieldDef {
        FieldDef {
            id: format!("id-{key}"),
            key: key.into(),
            label: key.into(),
            kind,
            options: vec![],
            required_at: RequiredAt::Never,
            export_to_stream: false,
            position: 0,
            archived_at: None,
        }
    }
}
