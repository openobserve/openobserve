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

//! Keeps an org's built-in vulnerability detection reading every attached scanner stream.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use config::{
    meta::{
        alerts::alert::{Alert, VULNERABILITIES_BUILTIN, builtin_detection},
        audit::{ChangeAction, ObjectType},
        autoobserve::SECURITY_KV_PREFIX,
        folder::DEFAULT_FOLDER,
        stream::StreamType,
    },
    utils::{hash::sum64, json},
};
use infra::{db::get_orm_client_rw, table::kv_store};
use o2_enterprise::enterprise::security::{detection::LEARN_FIRST_RUN_ATTRIBUTE, vuln};
use serde::{Deserialize, Serialize};
use svix_ksuid::Ksuid;

use crate::{
    alerts::alert::{self, AlertError},
    organization,
};

const ACTOR: &str = "system:vulnerabilities";
const CHANGE_REASON: &str = "Vulnerability detection setup";
/// How often a problem that waits for a person is logged; a pass finds it again every 5 minutes.
const PROBLEM_LOG_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// Per node and in memory, so a restart costs one extra line.
static PROBLEM_LAST_LOG: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(Default::default);

/// What setup made in an org. A detection that is gone was deleted by a person: it stays gone
/// until every scanner stream is detached, which ends the setup.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Setup {
    /// The attached scanner streams.
    streams: BTreeSet<String>,
    detection: Option<Made>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Made {
    id: String,
    /// The definition last written, so a pass with nothing new writes nothing.
    digest: String,
}

/// One pass over every org with a scanner stream or an earlier setup; one org's error is logged.
pub async fn ensure() -> anyhow::Result<()> {
    if !super::security_licensed() {
        return Ok(());
    }
    let mut attached: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for key in infra::schema::stream_settings_keys_where(|settings| {
        settings
            .security
            .as_ref()
            .is_some_and(|s| s.pack_id == vuln::SOURCE_TYPE)
    }) {
        if let [org, "logs", stream] = key.splitn(3, '/').collect::<Vec<_>>()[..] {
            let streams = attached.entry(org.to_string()).or_default();
            streams.insert(stream.to_string());
        }
    }
    let orgs: Vec<String> = organization::list_all_orgs(None)
        .await?
        .into_iter()
        .map(|org| org.identifier)
        .collect();
    let holding: HashSet<String> = kv_store::orgs_holding(&orgs, &state_key())
        .await?
        .into_iter()
        .collect();
    for org in orgs {
        let streams = attached.remove(&org).unwrap_or_default();
        if streams.is_empty() && !holding.contains(&org) {
            continue;
        }
        if let Err(e) = ensure_org(&org, streams).await {
            log::error!("[SECURITY] {org}: vulnerability detection setup: {e}");
        }
    }
    Ok(())
}

fn problem_log_due(
    last_log: &mut HashMap<String, Instant>,
    problem: &str,
    detail: &str,
    now: Instant,
) -> bool {
    // Words with a digit are ids, times or counts, which change from pass to pass.
    let kind: Vec<&str> = detail
        .split_whitespace()
        .filter(|word| !word.contains(|c: char| c.is_ascii_digit()))
        .collect();
    let key = format!("{problem}: {}", kind.join(" "));
    match last_log.get(&key) {
        Some(last) if now.duration_since(*last) < PROBLEM_LOG_INTERVAL => false,
        _ => {
            last_log.insert(key, now);
            true
        }
    }
}

/// `problem` names what is wrong and where, without text that changes from pass to pass.
fn log_problem(problem: &str, detail: &str) {
    let due = PROBLEM_LAST_LOG
        .lock()
        .is_ok_and(|mut last_log| problem_log_due(&mut last_log, problem, detail, Instant::now()));
    if due {
        log::error!("[SECURITY] {problem}: {detail}");
    }
}

/// Lets `problem` be logged at once if it comes back.
fn clear_problem(problem: &str) {
    if let Ok(mut last_log) = PROBLEM_LAST_LOG.lock() {
        last_log.retain(|key, _| !key.starts_with(problem));
    }
}

async fn ensure_org(org: &str, attached: BTreeSet<String>) -> anyhow::Result<()> {
    let stored = load(org).await?;
    let mut setup = stored.clone().unwrap_or_default();
    let result = advance(org, attached, &mut setup).await;
    // Saved after a failure too: the next pass must know what this one made.
    save(org, stored.as_ref(), &setup).await?;
    result
}

async fn advance(
    org: &str,
    mut attached: BTreeSet<String>,
    setup: &mut Setup,
) -> anyhow::Result<()> {
    for stream in &setup.streams {
        // The settings cache can be cold, so the database has the last word on a detach.
        if !attached.contains(stream) && still_attached(org, stream).await? {
            attached.insert(stream.clone());
        }
    }
    if attached.is_empty() {
        if let Some(made) = &setup.detection {
            remove_detection(org, &made.id).await?;
        }
        *setup = Setup::default();
        return Ok(());
    }
    // After a pass without findings, the first ones are new; else the first run learns what is
    // there.
    let learns = setup.streams.is_empty();
    setup.streams = attached;
    let Some(mut wanted) = wanted_detection(org, &setup.streams).await? else {
        log::debug!("[SECURITY] {org}: no row of a scanner stream has gone through the pack yet");
        return Ok(());
    };
    // An organization can refuse it, such as with a short maximum query range on a stream.
    let refused = format!("{org}: vulnerability detection refused");
    let written = match &setup.detection {
        Some(made) => revise_detection(org, made, wanted).await.map(Some),
        None => {
            if learns {
                let attributes = wanted.context_attributes.get_or_insert_default();
                attributes.insert(LEARN_FIRST_RUN_ATTRIBUTE.to_string(), "true".to_string());
            }
            add_detection(org, &setup.streams, wanted).await
        }
    };
    match written {
        Ok(made) => {
            clear_problem(&refused);
            setup.detection = made;
        }
        Err(e) => log_problem(&refused, &e.to_string()),
    }
    Ok(())
}

/// The detection over each of `streams` that has the pack's columns; `None` while none has. They
/// come with the first finding, so the detection never learns from an empty stream.
async fn wanted_detection(org: &str, streams: &BTreeSet<String>) -> anyhow::Result<Option<Alert>> {
    let mut readable: Vec<(&str, hashbrown::HashSet<String>)> = Vec::new();
    for stream in streams {
        let schema = infra::schema::get(org, stream, StreamType::Logs).await?;
        let columns: hashbrown::HashSet<String> =
            schema.fields().iter().map(|f| f.name().clone()).collect();
        if vuln::PACK_COLUMNS.iter().all(|c| columns.contains(*c)) {
            readable.push((stream, columns));
        }
    }
    let sql = vuln::detection_sql(readable.iter().map(|(stream, columns)| (*stream, columns)));
    Ok(readable
        .first()
        .zip(sql)
        .map(|((stream, _), sql)| vuln::detection(stream, sql)))
}

/// Creates the detection; `None` while a person's alert of the same name holds its place.
async fn add_detection(
    org: &str,
    streams: &BTreeSet<String>,
    mut wanted: Alert,
) -> anyhow::Result<Option<Made>> {
    let conn = get_orm_client_rw().await;
    // One made just before a crash carries the stream that was first at the time.
    for stream in streams {
        let stored = infra::table::alerts::get_by_name(
            conn,
            org,
            DEFAULT_FOLDER,
            wanted.stream_type,
            stream,
            &wanted.name,
        )
        .await?;
        let Some((_, stored)) = stored else {
            continue;
        };
        let id = stored.id.map(|id| id.to_string()).unwrap_or_default();
        if builtin_detection(stored.context_attributes.as_ref()) != Some(VULNERABILITIES_BUILTIN) {
            log_problem(
                &format!("{org}: alert {id} already uses the name {}", wanted.name),
                "the built-in detection waits until it is renamed",
            );
            return Ok(None);
        }
        // The empty digest has the next pass write it again.
        return Ok(Some(Made {
            id,
            digest: String::new(),
        }));
    }
    let digest = definition_digest(&wanted)?;
    wanted.org_id = org.to_string();
    wanted.last_edited_by = Some(ACTOR.to_string());
    let saved = alert::create(conn, org, DEFAULT_FOLDER, wanted, false).await?;
    let id = saved.id.map(|id| id.to_string()).unwrap_or_default();
    record(org, ObjectType::Alert, &id, ChangeAction::Create);
    Ok(Some(Made { id, digest }))
}

/// Writes a changed definition over the stored one, keeping on or off, destinations, message and
/// priority as a person left them.
async fn revise_detection(org: &str, made: &Made, wanted: Alert) -> anyhow::Result<Made> {
    let digest = definition_digest(&wanted)?;
    if made.digest == digest {
        return Ok(made.clone());
    }
    let conn = get_orm_client_rw().await;
    let mut stored = match alert::get_by_id(conn, org, made.id.parse::<Ksuid>()?).await {
        Ok((_, stored)) => stored,
        Err(AlertError::AlertNotFound) => return Ok(made.clone()),
        Err(e) => return Err(e.into()),
    };
    stored.stream_type = wanted.stream_type;
    stored.stream_name = wanted.stream_name;
    stored.query_condition = wanted.query_condition;
    stored.trigger_condition = wanted.trigger_condition;
    stored
        .context_attributes
        .get_or_insert_default()
        .extend(wanted.context_attributes.unwrap_or_default());
    if let (_, Some(action)) = alert::update(conn, org, None, stored).await? {
        record(org, ObjectType::Alert, &made.id, action);
    }
    Ok(Made {
        id: made.id.clone(),
        digest,
    })
}

async fn remove_detection(org: &str, id: &str) -> anyhow::Result<()> {
    let conn = get_orm_client_rw().await;
    let ksuid = id.parse::<Ksuid>()?;
    match alert::get_by_id(conn, org, ksuid).await {
        Ok(_) => {}
        Err(AlertError::AlertNotFound) => return Ok(()),
        Err(e) => return Err(e.into()),
    }
    alert::delete_by_id(conn, org, ksuid).await?;
    record(org, ObjectType::Alert, id, ChangeAction::Delete);
    Ok(())
}

/// Covers the parts [`revise_detection`] writes and no others.
fn definition_digest(alert: &Alert) -> anyhow::Result<String> {
    let attributes: BTreeMap<_, _> = alert.context_attributes.iter().flatten().collect();
    let parts = json::to_string(&(
        &alert.stream_name,
        &alert.query_condition,
        &alert.trigger_condition,
        attributes,
    ))?;
    Ok(format!("{:x}", sum64(&parts)))
}

async fn still_attached(org: &str, stream: &str) -> anyhow::Result<bool> {
    let schema = infra::schema::get_from_db(org, stream, StreamType::Logs).await?;
    let settings = infra::schema::unwrap_stream_settings(&schema).unwrap_or_default();
    Ok(settings.security_unreadable
        || settings
            .security
            .is_some_and(|s| s.pack_id == vuln::SOURCE_TYPE))
}

fn state_key() -> String {
    format!("{SECURITY_KV_PREFIX}vulnerabilities")
}

async fn load(org: &str) -> anyhow::Result<Option<Setup>> {
    // An unreadable state is an error, never an empty one: that would bring deleted parts back.
    Ok(match kv_store::get_primary(org, &state_key()).await? {
        Some(row) => Some(json::from_slice(&row.value)?),
        None => None,
    })
}

/// Through `db::kv`, so the region that takes over the job knows what a person deleted.
async fn save(org: &str, stored: Option<&Setup>, setup: &Setup) -> anyhow::Result<()> {
    if *setup == Setup::default() {
        return match stored {
            Some(_) => db::kv::delete(org, &state_key()).await,
            None => Ok(()),
        };
    }
    if stored == Some(setup) {
        return Ok(());
    }
    db::kv::set(org, &state_key(), json::to_vec(setup)?.into()).await
}

fn record(org: &str, kind: ObjectType, id: &str, action: ChangeAction) {
    audit::record_change(audit::Change {
        reason: Some(CHANGE_REASON.to_string()),
        ..audit::Change::new(org, kind, id, action)
    });
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use config::{
        TIMESTAMP_COL_NAME, meta::stream::SecuritySourceSetting, utils::time::now_micros,
    };

    use super::*;

    async fn attach(org: &str, stream: &str, columns: &[&str], pack_id: &str) {
        let mut fields = vec![Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false)];
        fields.extend(columns.iter().map(|name| {
            let data_type = match *name {
                "class_uid" => DataType::Int64,
                "o2_vuln_score" => DataType::Float64,
                _ => DataType::Utf8,
            };
            Field::new(*name, data_type, true)
        }));
        let schema = Schema::new(fields);
        infra::schema::merge(org, stream, StreamType::Logs, &schema, Some(1))
            .await
            .unwrap();
        let settings = config::meta::stream::StreamSettings {
            security: Some(SecuritySourceSetting {
                pack_id: pack_id.to_string(),
                ..Default::default()
            }),
            ..Default::default()
        };
        schema::save_stream_settings(org, stream, StreamType::Logs, settings)
            .await
            .unwrap();
    }

    async fn stored(org: &str, setup: &Setup) -> Option<Alert> {
        let id: Ksuid = setup.detection.as_ref()?.id.parse().unwrap();
        let conn = get_orm_client_rw().await;
        alert::get_by_id(conn, org, id).await.ok().map(|(_, a)| a)
    }

    #[tokio::test]
    async fn setup_follows_its_streams_and_keeps_what_a_person_changed_or_deleted() {
        crate::ingestion::feature_writer::tests::meta_store().await;
        crate::alerts::notifications::default_template::ensure_default_content_template(1, 0)
            .await
            .unwrap();
        let org = format!("vuln_{}", now_micros());
        let on = |streams: &[&str]| streams.iter().map(|s| s.to_string()).collect();
        let pack = vuln::SOURCE_TYPE;
        let conn = get_orm_client_rw().await;
        let mut setup = Setup::default();

        attach(&org, "scans", &["cve_id"], pack).await;
        advance(&org, on(&["scans"]), &mut setup).await.unwrap();
        assert_eq!(setup.detection, None, "no row went through the pack yet");

        attach(&org, "scans", &vuln::PACK_COLUMNS, pack).await;
        advance(&org, on(&["scans"]), &mut setup).await.unwrap();
        let mut mine = stored(&org, &setup).await.unwrap();
        let learns = |alert: &Alert| {
            let attributes = alert.context_attributes.as_ref().unwrap();
            attributes.contains_key(LEARN_FIRST_RUN_ATTRIBUTE)
        };
        assert!(!learns(&mine), "what a clean fleet first has is new");
        mine.enabled = false;
        mine.priority = None;
        alert::update(conn, &org, None, mine).await.unwrap();
        let settled = setup.clone();
        advance(&org, on(&["scans"]), &mut setup).await.unwrap();
        assert_eq!(setup, settled, "nothing new to write");

        // (attached streams, a score on the first, what the query reads), in order.
        attach(&org, "eu", &vuln::PACK_COLUMNS, pack).await;
        for (streams, scored, reads) in [
            (&["scans", "eu"][..], false, &["eu", "scans"][..]),
            (&["scans", "eu"], true, &["eu", "scans"]),
            (&["eu"], false, &["eu"]),
        ] {
            if scored {
                attach(&org, "scans", &["o2_vuln_score"], pack).await;
            }
            if streams.len() == 1 {
                // The stream the detection was made on.
                infra::schema::delete(&org, StreamType::Logs, "scans", None)
                    .await
                    .unwrap();
                let mut cached = infra::schema::STREAM_SCHEMAS_LATEST.write().await;
                cached.remove(&format!("{org}/logs/scans"));
            }
            advance(&org, on(streams), &mut setup).await.unwrap();
            let kept = stored(&org, &setup).await.unwrap();
            let sql = kept.query_condition.sql.unwrap();
            let mut named = config::meta::sql::resolve_stream_names(&sql).unwrap();
            named.sort();
            assert_eq!(named, reads);
            assert_eq!(sql.contains("TRY_CAST(o2_vuln_score"), scored);
            assert_eq!((kept.enabled, kept.priority), (false, None));
            let id: Ksuid = setup.detection.clone().unwrap().id.parse().unwrap();
            alert::enable_by_id(conn, &org, id, false).await.unwrap();
            assert_eq!(
                setup.detection.as_ref().unwrap().id,
                settled.detection.as_ref().unwrap().id
            );
        }

        let id: Ksuid = setup.detection.clone().unwrap().id.parse().unwrap();
        alert::delete_by_id(conn, &org, id).await.unwrap();
        setup.detection.as_mut().unwrap().digest = "older".to_string();
        save(&org, None, &setup).await.unwrap();
        let mut setup = load(&org).await.unwrap().unwrap();
        // A cold settings cache says detached; the stored setting still names the pack.
        let deleted = setup.clone();
        for attached in [on(&["eu"]), on(&[])] {
            advance(&org, attached, &mut setup).await.unwrap();
            assert_eq!(setup, deleted, "nothing is made again");
        }
        attach(&org, "eu", &[], "").await;
        ensure_org(&org, on(&[])).await.unwrap();
        assert_eq!(load(&org).await.unwrap(), None, "a detach ends the setup");

        attach(&org, "eu", &[], pack).await;
        let mut again = Setup::default();
        advance(&org, on(&["eu"]), &mut again).await.unwrap();
        let again = stored(&org, &again).await.unwrap();
        assert!(learns(&again), "what was there before is not new");
    }

    #[test]
    fn a_problem_that_stays_is_logged_once_a_day() {
        let mut last_log = HashMap::new();
        let start = Instant::now();
        let soon = Duration::from_secs(300);
        for (problem, detail, after, due) in [
            ("a refused", "query 1f failed", Duration::ZERO, true),
            ("a refused", "query 2e failed", soon, false),
            ("a refused", "range too short", soon, true),
            ("b refused", "query 1f failed", soon, true),
            ("a refused", "query 1f failed", PROBLEM_LOG_INTERVAL, true),
        ] {
            let logged = problem_log_due(&mut last_log, problem, detail, start + after);
            assert_eq!(logged, due, "{problem} {detail} {after:?}");
        }
    }
}
