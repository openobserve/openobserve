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

use std::sync::Arc;

use config::meta::stream::{PatternAssociation, StreamType, UpdateSettingsWrapper};
use infra::{
    coordinator::get_coordinator,
    db::Event,
    errors,
    table::{
        re_pattern::PatternEntry,
        re_pattern_stream_map::{
            self, ApplyPolicy, PatternAssociationEntry, PatternPolicy, is_search_rewrite,
            search_association_conflict,
        },
    },
};
use o2_enterprise::enterprise::re_patterns::{PatternManager, get_pattern_manager};

// DBKey to set patterns
pub const RE_PATTERN_PREFIX: &str = "/re_patterns/";
// DBKey to set re_pattern_associations
pub const RE_PATTERN_ASSOCIATIONS_PREFIX: &str = "/re_pattern_associations/";

pub async fn add(entry: PatternEntry) -> Result<PatternEntry, anyhow::Error> {
    match infra::table::re_pattern::add(entry.clone()).await {
        Ok(_) => {}
        Err(errors::Error::DbError(errors::DbError::UniqueViolation)) => {
            return Err(anyhow::anyhow!(
                "Pattern with given id/name already exists in the org"
            ));
        }
        Err(e) => {
            log::error!("error while saving pattern to db : {e}");
            return Err(anyhow::anyhow!(e));
        }
    }

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .put(
            &format!("{RE_PATTERN_PREFIX}{}", entry.id),
            bytes::Bytes::new(), // no actual data, the receiver can query the db
            true,
            None,
        )
        .await?;

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::patterns_put(entry.clone()).await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern add notification to super cluster queue for {}/{}",
                        entry.org,
                        entry.name
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern add notification to super cluster queue for {}/{} : {e}",
                        entry.org,
                        entry.name
                    );
                }
            }
        }
    }
    Ok(entry)
}

pub async fn update(id: &str, new_pattern: &str) -> Result<(), errors::Error> {
    infra::table::re_pattern::update_pattern(id, new_pattern).await?;

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .put(
            &format!("{RE_PATTERN_PREFIX}{id}"),
            bytes::Bytes::new(), // no actual data, the receiver can query the db
            true,
            None,
        )
        .await?;
    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::patterns_update(id, new_pattern)
                .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern update notification to super cluster queue for {id}",
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern update notification to super cluster queue for {id} : {e}",
                    );
                }
            }
        }
    }

    Ok(())
}

pub async fn remove(org_id: &str, pattern_id: &str) -> Result<(), errors::Error> {
    infra::table::re_pattern::remove(org_id, pattern_id).await?;

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .delete(
            &format!("{RE_PATTERN_PREFIX}{pattern_id}"),
            false,
            true,
            None,
        )
        .await?;

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::pattern_delete(
                org_id, pattern_id,
            )
            .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern delete notification to super cluster queue for {pattern_id}"
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern delete notification to super cluster queue for {pattern_id} : {e}"
                    );
                }
            }
        }
    }

    Ok(())
}

/// Makes every stored public dashboard result of `org` rebuild before it is served again, so
/// anonymous viewers never keep values that a new or changed redaction pattern now hides.
/// Callers run it after this node's pattern manager holds the change, and every node's watcher
/// runs it again, so the last bump follows the last node. A failure is retried, then logged,
/// never returned, so it never stops a redaction change from reaching the other nodes.
pub async fn invalidate_public_dashboards(org: &str) {
    let db = infra::db::get_orm_client_rw().await;
    for attempt in 1..=3 {
        let now = config::utils::time::now_micros();
        match infra::table::public_dashboards::bump_settings_rev(db, org, "re_pattern", now).await {
            Ok(()) => return,
            Err(e) if attempt < 3 => {
                log::warn!("[re_pattern] public dashboards of {org}: bump {attempt} failed: {e}");
                tokio::time::sleep(std::time::Duration::from_millis(200 * attempt)).await;
            }
            Err(e) => {
                log::error!("[re_pattern] failed to invalidate public dashboards of {org}: {e}")
            }
        }
    }
}

pub async fn process_association_changes(
    org: &str,
    stream: &str,
    stype: StreamType,
    update: UpdateSettingsWrapper<PatternAssociation>,
) -> Result<(), errors::Error> {
    if update.add.is_empty() && update.remove.is_empty() {
        return Ok(());
    }

    validate_associations_to_add(org, stream, stype, &update.add)?;

    let mgr = get_pattern_manager().await?;

    for item in update.add.iter().chain(&update.remove) {
        ensure_pattern_loaded(mgr, org, &item.pattern_id).await?;
    }
    // Another org edits its own patterns, so a stream may only use patterns of its own org.
    if let Some(item) = update
        .add
        .iter()
        .find(|item| mgr.get_pattern_org(&item.pattern_id).as_deref() != Some(org))
    {
        return Err(errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(
            format!("pattern with id {} not found", item.pattern_id),
        )));
    }

    // update the node itself
    mgr.update_associations(
        org,
        stype,
        stream,
        update.remove.clone(),
        update.add.clone(),
    )?;

    let serialized = serde_json::to_vec(&update)?;
    let added = update
        .add
        .into_iter()
        .map(|item| PatternAssociationEntry {
            id: 0,
            org: org.to_string(),
            stream: stream.to_string(),
            stream_type: stype,
            field: item.field,
            pattern_id: item.pattern_id,
            policy: PatternPolicy::from(&item.policy),
            policy_repr: Some(item.policy),
            apply_at: ApplyPolicy::from(item.apply_at),
        })
        .collect();
    let removed = update
        .remove
        .into_iter()
        .map(|item| PatternAssociationEntry {
            id: 0,
            org: org.to_string(),
            stream: stream.to_string(),
            stream_type: stype,
            field: item.field,
            pattern_id: item.pattern_id,
            policy: PatternPolicy::from(&item.policy),
            policy_repr: Some(item.policy),
            apply_at: ApplyPolicy::from(item.apply_at),
        })
        .collect();

    re_pattern_stream_map::batch_process(added, removed).await?;
    // Before the put, so a coordinator failure still invalidates; the watchers bump again.
    invalidate_public_dashboards(org).await;

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .put(
            &format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{org}/{stype}/{stream}",),
            bytes::Bytes::from_owner(serialized.clone()),
            true,
            None,
        )
        .await?;

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::pattern_associations_update(
                org, stype, stream, serialized,
            )
            .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent association update notification to super cluster queue for {org}/{stype}/{stream}",
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending association update notification to super cluster queue for {org}/{stype}/{stream} : {e}",
                    );
                }
            }
        }
    }
    Ok(())
}

pub async fn remove_stream_associations_after_deletion(
    org: &str,
    stream: &str,
    stype: StreamType,
) -> Result<(), anyhow::Error> {
    let mgr = get_pattern_manager().await?;
    mgr.remove_stream_associations(org, stype, stream);

    re_pattern_stream_map::remove_associations_by_stream(org, stream, stype).await?;

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .delete(
            &format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{org}/{stype}/{stream}",),
            false,
            true,
            None,
        )
        .await?;
    // we do not need to trigger for super cluster, because the stream deletion handler
    // for super cluster takes care of calling this function
    Ok(())
}

/// Saved associations that cannot work: any beyond logs and traces, and a search-time one on a
/// non-string field, which the scan skips, or on a partition key, whose raw value is in the path.
pub async fn warn_unenforceable_associations() {
    let entries = match re_pattern_stream_map::list_all().await {
        Ok(entries) => entries,
        Err(e) => {
            log::warn!("[SDR] could not list pattern associations to check them: {e}");
            return;
        }
    };
    for entry in &entries {
        if let Some(warning) = no_effect_warning(entry) {
            log::warn!("{warning}");
            continue;
        }
        if !is_search_rewrite(entry.apply_at, entry.policy) {
            continue;
        }
        let Ok(schema) = infra::schema::get(&entry.org, &entry.stream, entry.stream_type).await
        else {
            continue;
        };
        let settings = infra::schema::unwrap_stream_settings(&schema).unwrap_or_default();
        let partition_keys: Vec<&str> = settings
            .partition_keys
            .iter()
            .filter(|p| !p.disabled)
            .map(|p| p.field.as_str())
            .collect();
        if let Some(conflict) = search_association_conflict(&schema, &partition_keys, &entry.field)
        {
            log::warn!(
                "[SDR] search-time pattern {} on {}/{}/{} is not fully enforced: {conflict}",
                entry.pattern_id,
                entry.org,
                entry.stream_type,
                entry.stream
            );
        }
    }
}

pub async fn watch_patterns() -> Result<(), anyhow::Error> {
    let prefix = RE_PATTERN_PREFIX;
    let cluster_coordinator = get_coordinator().await;
    let mut events = cluster_coordinator.watch(prefix).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching re_patterns");

    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_re_patterns: event channel closed");
                return Ok(());
            }
        };

        match ev {
            Event::Put(ev) => {
                let pattern_id = ev.key.strip_prefix(prefix).unwrap();
                let new_pattern = match infra::table::re_pattern::get(pattern_id).await {
                    Ok(Some(val)) => val,
                    Ok(None) => {
                        log::error!("unexpected missing pattern for id {pattern_id}");
                        continue;
                    }
                    Err(e) => {
                        log::error!("Error getting value: {e}");
                        continue;
                    }
                };
                let Some(mgr) = loaded_pattern_manager().await else {
                    continue;
                };
                if mgr.check_pattern_exists(&new_pattern.id) {
                    let org = new_pattern.org.clone();
                    // Returning would leave this node on its old patterns until it restarts.
                    if let Err(e) = mgr.update_pattern(new_pattern.id, new_pattern.pattern) {
                        log::error!("error updating pattern {pattern_id}: {e}");
                    }
                    // Each node bumps once it holds the new regex, so the last bump follows it.
                    invalidate_public_dashboards(&org).await;
                } else {
                    mgr.insert_pattern(new_pattern);
                }
            }
            Event::Delete(ev) => {
                let pattern_id = ev.key.strip_prefix(prefix).unwrap();
                let Some(mgr) = loaded_pattern_manager().await else {
                    continue;
                };
                mgr.remove_pattern(pattern_id);
            }
            Event::Empty => {}
        }
    }
}

pub async fn watch_pattern_associations() -> Result<(), anyhow::Error> {
    let prefix = RE_PATTERN_ASSOCIATIONS_PREFIX;
    let cluster_coordinator = get_coordinator().await;
    let mut events = cluster_coordinator.watch(prefix).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching re_pattern_associations");

    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_re_pattern_associations: event channel closed");
                return Ok(());
            }
        };

        // there is no separate delete event for associations,
        // everything is notified via put event only

        match ev {
            Event::Put(ev) => {
                let combo = ev.key.strip_prefix(prefix).unwrap();
                let splits = combo.split('/').collect::<Vec<_>>();
                let org = splits[0];
                let stype = StreamType::from(splits[1]);
                let stream = splits[2];

                let v = match ev.value.as_ref() {
                    Some(v) => v,
                    None => {
                        log::error!(
                            "expected value with pattern association message, found none, event : {ev:?}"
                        );
                        continue;
                    }
                };

                let mut updates: UpdateSettingsWrapper<PatternAssociation> =
                    match serde_json::from_slice(v) {
                        Ok(v) => v,
                        Err(e) => {
                            log::error!(
                                "error deserializing pattern association message : error: {e} event: {ev:?}"
                            );
                            continue;
                        }
                    };

                degrade_unsupported_policies(org, stream, stype, &mut updates.add);

                let Some(mgr) = loaded_pattern_manager().await else {
                    continue;
                };
                // The pattern event may arrive later, and its insert never rebuilds this block.
                for item in updates.add.iter() {
                    if let Err(e) = ensure_pattern_loaded(mgr, org, &item.pattern_id).await {
                        log::error!(
                            "[SDR] could not load pattern {} for association {org}/{stype}/{stream}: {e}",
                            item.pattern_id
                        );
                    }
                }
                // Returning would leave this node on its old associations until it restarts.
                if let Err(e) =
                    mgr.update_associations(org, stype, stream, updates.remove, updates.add)
                {
                    log::error!("error updating pattern associations of {combo}: {e}");
                }
                invalidate_public_dashboards(org).await;
            }
            Event::Delete(ev) => {
                let combo = ev.key.strip_prefix(prefix).unwrap();
                let splits = combo.split('/').collect::<Vec<_>>();
                let org = splits[0];
                let stype = StreamType::from(splits[1]);
                let stream = splits[2];

                let Some(mgr) = loaded_pattern_manager().await else {
                    continue;
                };
                mgr.remove_stream_associations(org, stype, stream);
            }
            _ => {}
        }
    }
}

/// Skipping an event on `None` loses nothing: the next successful load reads the stored state.
async fn loaded_pattern_manager() -> Option<&'static PatternManager> {
    get_pattern_manager()
        .await
        .inspect_err(|e| log::error!("error loading the pattern manager: {e}"))
        .ok()
}

/// Add-list only: rejecting a remove would strand a bad row, and an edit is a remove plus an add.
fn validate_associations_to_add(
    org: &str,
    stream: &str,
    stype: StreamType,
    add: &[PatternAssociation],
) -> Result<(), errors::Error> {
    if !add.is_empty() && !stype.support_sdr() {
        return Err(errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(
            format!(
                "sensitive data redaction is only available on logs and traces streams, not {stype}; drop or hash sensitive fields before sending them"
            ),
        )));
    }
    for item in add.iter() {
        let policy = PatternPolicy::parse_strict(&item.policy).map_err(|e| {
            errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(format!(
                "invalid policy for field {}: {e}",
                item.field
            )))
        })?;
        ApplyPolicy::parse_strict(&item.apply_at).map_err(|e| {
            errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(format!(
                "invalid apply_at for field {}: {e}",
                item.field
            )))
        })?;
        if policy == PatternPolicy::Detect {
            log::warn!(
                "[SDR] accepting Detect association for {org}/{stype}/{stream} field {} pattern {}; this propagates cluster-wide and a node predating Detect will stop redacting this field",
                item.field,
                item.pattern_id
            );
        }
    }
    Ok(())
}

/// A pattern saved moments ago may not have reached this node's manager through the watcher yet.
async fn ensure_pattern_loaded(
    mgr: &PatternManager,
    org: &str,
    pattern_id: &str,
) -> Result<(), errors::Error> {
    if mgr.check_pattern_exists(pattern_id) {
        return Ok(());
    }
    match infra::table::re_pattern::get(pattern_id).await? {
        Some(entry) if entry.org == org => {
            mgr.insert_pattern(entry);
            Ok(())
        }
        // An unknown id is caller input, so it must not surface as a server error.
        _ => Err(errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(
            format!("pattern with id {pattern_id} not found"),
        ))),
    }
}

/// The row already exists in the DB, so refusing it would only leave this node's map stale.
pub fn degrade_unsupported_policies(
    org: &str,
    stream: &str,
    stype: StreamType,
    add: &mut [PatternAssociation],
) {
    for item in add.iter_mut() {
        if !PatternPolicy::is_recognised(&item.policy) {
            log::error!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} carries policy {:?}, which this build cannot decode; degrading it to Detect, so this field is counted but NOT redacted on this node",
                item.field,
                item.pattern_id,
                item.policy
            );
            item.policy = PatternPolicy::Detect.to_string();
        } else if item.policy == PatternPolicy::Detect.to_string()
            && !config::get_config().common.sdr_detect_policy_enabled
        {
            log::warn!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} uses Detect while ZO_SDR_DETECT_POLICY_ENABLED is false here; the flag gates authoring only, so this node honours it as count-only",
                item.field,
                item.pattern_id
            );
        }
        if let Err(e) = ApplyPolicy::parse_strict(&item.apply_at) {
            log::error!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} carries apply_at {e}; applying it at ingestion",
                item.field,
                item.pattern_id
            );
            item.apply_at = ApplyPolicy::AtIngestion.to_string();
        }
    }
}

/// `None` for an association on a stream type that SDR applies to.
fn no_effect_warning(entry: &PatternAssociationEntry) -> Option<String> {
    (!entry.stream_type.support_sdr()).then(|| {
        format!(
            "[SDR] pattern {} on field {} of {}/{}/{} has no effect: SDR only applies to logs and traces streams; drop or hash sensitive fields before sending them",
            entry.pattern_id,
            entry.field,
            entry.org,
            entry.stream_type,
            entry.stream
        )
    })
}

#[cfg(test)]
mod tests {
    use config::meta::stream::ALL_STREAM_TYPES;

    use super::*;

    #[test]
    fn test_re_pattern_prefix_value() {
        assert_eq!(RE_PATTERN_PREFIX, "/re_patterns/");
    }

    #[test]
    fn test_re_pattern_associations_prefix_value() {
        assert_eq!(RE_PATTERN_ASSOCIATIONS_PREFIX, "/re_pattern_associations/");
    }

    #[test]
    fn test_prefixes_are_distinct() {
        assert_ne!(RE_PATTERN_PREFIX, RE_PATTERN_ASSOCIATIONS_PREFIX);
    }

    fn association(policy: &str, apply_at: &str) -> PatternAssociation {
        PatternAssociation {
            field: "message".to_string(),
            pattern_name: "card".to_string(),
            description: String::new(),
            pattern: "[0-9]{16}".to_string(),
            pattern_id: "p1".to_string(),
            policy: policy.to_string(),
            apply_at: apply_at.to_string(),
        }
    }

    #[test]
    fn a_replicated_undecodable_policy_is_degraded_before_it_reaches_the_manager() {
        let mut add = vec![association("SomeFuturePolicy", "AtIngestion")];
        degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
        assert_eq!(add[0].policy, "Detect");
        assert_ne!(add[0].policy, "Redact");
    }

    #[test]
    fn a_replicated_supported_policy_is_passed_through_untouched() {
        for policy in ["DropField", "Redact", "Hash", "Detect"] {
            let mut add = vec![association(policy, "Both")];
            degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
            assert_eq!(add[0].policy, policy);
            assert_eq!(add[0].apply_at, "Both");
        }
    }

    #[test]
    fn a_replicated_undecodable_apply_at_falls_back_to_ingestion() {
        let mut add = vec![association("Redact", "SomeFutureTime")];
        degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
        assert_eq!(add[0].apply_at, "AtIngestion");
        assert_eq!(add[0].policy, "Redact");
    }

    #[test]
    fn adding_any_association_to_an_unsupported_stream_type_is_refused() {
        for policy in ["DropField", "Redact", "Hash", "Detect"] {
            for apply_at in ["AtIngestion", "AtSearch", "Both"] {
                let add = [association(policy, apply_at)];
                for stype in ALL_STREAM_TYPES.into_iter().filter(|t| !t.support_sdr()) {
                    let result = validate_associations_to_add("org", "cpu", stype, &add);
                    let Err(errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(msg))) =
                        result
                    else {
                        panic!("{stype} {policy} {apply_at}: only InvalidParams becomes a 400");
                    };
                    assert!(
                        msg.contains("only available on logs and traces streams"),
                        "{msg}"
                    );
                }
            }
        }
        let add = [association("Redact", "Both")];
        for stype in [StreamType::Logs, StreamType::Traces] {
            assert!(validate_associations_to_add("org", "app", stype, &add).is_ok());
        }
    }

    #[test]
    fn an_association_can_still_be_removed_from_an_unsupported_stream_type() {
        // a remove-only update reaches validation with an empty add list
        assert!(validate_associations_to_add("org", "cpu", StreamType::Metrics, &[]).is_ok());
    }

    #[test]
    fn startup_warns_about_every_association_that_has_no_effect() {
        let entry = |stream_type, apply_at| PatternAssociationEntry {
            id: 0,
            org: "org".to_string(),
            stream: "cpu".to_string(),
            stream_type,
            field: "user".to_string(),
            pattern_id: "p1".to_string(),
            policy: PatternPolicy::Redact,
            policy_repr: None,
            apply_at,
        };
        for apply_at in [
            ApplyPolicy::AtIngestion,
            ApplyPolicy::AtSearch,
            ApplyPolicy::Both,
        ] {
            for stype in ALL_STREAM_TYPES {
                let warning = no_effect_warning(&entry(stype, apply_at));
                assert_eq!(warning.is_none(), stype.support_sdr(), "{stype}");
                if let Some(warning) = warning {
                    assert!(warning.contains(&format!("org/{stype}/cpu")), "{warning}");
                    assert!(warning.contains("has no effect"), "{warning}");
                    assert!(warning.contains("drop or hash"), "{warning}");
                }
            }
        }
    }

    /// Repeats the event, because the watcher may not have subscribed yet.
    async fn put_until(key: &str, value: &[u8], done: impl Fn() -> bool) -> bool {
        for _ in 0..50 {
            get_coordinator()
                .await
                .put(key, value.to_vec().into(), true, None)
                .await
                .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if done() {
                return true;
            }
        }
        false
    }

    #[tokio::test]
    async fn a_failed_update_does_not_end_the_watchers() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        get_coordinator().await.create_table().await.unwrap();
        let org = format!("t_watch_{}", config::utils::time::now_micros());
        let id = format!("{org}_p");
        infra::table::re_pattern::add(PatternEntry {
            id: id.clone(),
            org: org.clone(),
            name: id.clone(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: "first".to_string(),
        })
        .await
        .unwrap();
        let mgr = get_pattern_manager().await.unwrap();
        let pattern_of = |stream: &str| {
            let found = mgr.get_associations(&org, StreamType::Logs, stream);
            found.first().map(|a| a.pattern.clone())
        };
        tokio::spawn(watch_patterns());
        tokio::spawn(watch_pattern_associations());

        let update = serde_json::to_vec(&UpdateSettingsWrapper {
            add: vec![PatternAssociation {
                pattern_id: id.clone(),
                ..association("Redact", "AtIngestion")
            }],
            remove: vec![],
        })
        .unwrap();
        let associate =
            |stream: &str| format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{org}/logs/{stream}");
        assert!(put_until(&associate("a"), &update, || pattern_of("a").is_some()).await);

        // "(" does not compile, so both watchers meet an update that fails.
        let key = format!("{RE_PATTERN_PREFIX}{id}");
        infra::table::re_pattern::update_pattern(&id, "(")
            .await
            .unwrap();
        assert!(put_until(&key, b"", || pattern_of("a").as_deref() == Some("(")).await);
        assert!(put_until(&associate("b"), &update, || pattern_of("b").is_some()).await);

        assert!(put_until(&associate("c"), &update, || pattern_of("c").is_some()).await);
        infra::table::re_pattern::update_pattern(&id, "second")
            .await
            .unwrap();
        assert!(put_until(&key, b"", || pattern_of("a").as_deref() == Some("second")).await);
    }
}
