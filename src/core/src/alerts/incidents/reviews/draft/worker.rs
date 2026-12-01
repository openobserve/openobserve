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

use std::time::Duration;

use common::meta::organization::OrgAiSettings;
use config::{meta::alerts::reviews::DRAFT_LEASE_US, utils::time::now_micros};
use infra::{
    db::get_orm_client_rw,
    table::{
        entity::incident_reviews::{Column, Entity, Model},
        incident_reviews as table,
    },
};
use o2_enterprise::enterprise::{
    ai::client::{
        QueryRequest, REVIEW_AGENT_TYPE, get_agent_client, is_agent_unreachable,
        upstream_error_status, upstream_retry_after,
    },
    alerts::incident_membership::judge,
};
use sea_orm::{
    ColumnTrait, Condition, EntityTrait, QueryFilter, TransactionTrait, prelude::Uuid,
    sea_query::Expr,
};
use serde_json::{Map, Value};
use tokio::{sync::Semaphore, time::Instant};

use super::{context, response};
use crate::alerts::incidents::{
    housekeeping::delivery::sqlite_review_turn,
    reviews::{Error, approval_changed, check_size, invalidate_approval, review_from_row},
};

const QUERY: &str = "Draft the post-incident review.";
const CALL_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_ATTEMPTS: i32 = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);
static IN_FLIGHT: Semaphore = Semaphore::const_new(2);

struct Failure {
    code: &'static str,
    retry_after: Duration,
    retriable: bool,
}

impl Failure {
    fn new(code: &'static str) -> Self {
        Self {
            code,
            retry_after: Duration::ZERO,
            retriable: matches!(
                code,
                "invalid_response" | "agent_unavailable" | "timeout" | "upstream_error"
            ),
        }
    }

    fn http(status: u16, retry_after: Option<u64>) -> Self {
        match status {
            401 | 403 => Self::new("credentials"),
            402 | 429 => Self {
                retry_after: Duration::from_secs(retry_after.unwrap_or_default()),
                ..Self::new("upstream_error")
            },
            400..=499 => Self {
                retriable: false,
                ..Self::new("upstream_error")
            },
            _ => Self::new("upstream_error"),
        }
    }

    fn retry_delay(&self, row: &Model) -> Option<Duration> {
        if !self.retriable
            || row.draft_attempts >= MAX_ATTEMPTS
            || (self.code == "invalid_response" && row.draft_error.as_deref() == Some(self.code))
        {
            return None;
        }
        Some(backoff(row.draft_attempts).max(self.retry_after.min(MAX_RETRY_AFTER)))
    }
}

pub(super) async fn run_draft(org: &str, review_id: &str) -> Result<(), Error> {
    let mut wait_since = Instant::now();
    let mut busy_attempt = 1;
    while wait_since.elapsed() < Duration::from_micros(DRAFT_LEASE_US as u64) {
        let Ok(permit) = IN_FLIGHT.try_acquire() else {
            tokio::time::sleep(backoff(busy_attempt)).await;
            busy_attempt = 2;
            continue;
        };
        let token = Uuid::new_v4().to_string();
        let Some(row) = claim(org, review_id, &token).await? else {
            return Ok(());
        };
        wait_since = Instant::now();
        busy_attempt = 1;
        let outcome = attempt(&row).await;
        drop(permit);
        let Some(delay) = finish_attempt(&row, &token, outcome).await? else {
            return Ok(());
        };
        tokio::time::sleep(delay).await;
    }
    Ok(())
}

fn backoff(attempt: i32) -> Duration {
    Duration::from_secs(if attempt <= 1 { 15 } else { 60 })
}

fn claimable(now: i64) -> Condition {
    Condition::any()
        .add(Column::DraftState.eq("requested"))
        .add(
            Condition::all()
                .add(Column::DraftState.eq("drafting"))
                .add(Column::DraftClaimedAt.lt(now.saturating_sub(DRAFT_LEASE_US))),
        )
}

fn owns_claim(row: &Model, token: &str) -> bool {
    row.state != "skipped"
        && row.draft_state.as_deref() == Some("drafting")
        && row.draft_token.as_deref() == Some(token)
}

async fn claim(org: &str, id: &str, token: &str) -> Result<Option<Model>, Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let now = now_micros();
    let updated = Entity::update_many()
        .col_expr(Column::DraftState, Expr::value("drafting"))
        .col_expr(Column::DraftToken, Expr::value(token))
        .col_expr(Column::DraftClaimedAt, Expr::value(now))
        .col_expr(
            Column::DraftAttempts,
            Expr::col(Column::DraftAttempts).add(1),
        )
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::DeletedAt.is_null())
        .filter(Column::State.ne("skipped"))
        .filter(claimable(now))
        .exec(&txn)
        .await?;
    let row = if updated.rows_affected == 0 {
        None
    } else {
        table::get_by_id_locked_in(&txn, org, id).await?
    };
    txn.commit().await?;
    Ok(row)
}

async fn attempt(row: &Model) -> Result<Map<String, Value>, Failure> {
    if !judge::available() {
        return Err(Failure::new("ai_unavailable"));
    }
    let client = get_agent_client().ok_or_else(|| Failure::new("ai_unavailable"))?;
    let settings = settings(&row.org_id).await?;
    let requested = row
        .draft_sections
        .as_deref()
        .map(serde_json::from_str::<Vec<String>>)
        .transpose()
        .map_err(|_| Failure::new("invalid_response"))?;
    let input = context::build(row, requested.as_deref(), settings.data_sharing_level)
        .await
        .map_err(|error| {
            log::warn!(
                "[Incident review] Could not build context for {}: {error}",
                row.id
            );
            Failure::new("invalid_response")
        })?;
    let (email, token) = crate::organization::get_sre_agent_credentials(&row.org_id)
        .await
        .map_err(|_| Failure::new("credentials"))?;
    authorize_quota(&row.org_id).await?;
    let auth = crate::auth::build_basic_auth_header(&email, &token);
    let request = build_query_request(row, input);
    let reply = tokio::time::timeout(
        CALL_TIMEOUT,
        client.query(REVIEW_AGENT_TYPE, request, &auth),
    )
    .await
    .map_err(|_| Failure::new("timeout"))?
    .map_err(|error| upstream_failure(&error))?;
    response::parse(&reply.response, requested.as_deref())
        .ok_or_else(|| Failure::new("invalid_response"))
}

fn build_query_request(row: &Model, mut context: Value) -> QueryRequest {
    // The draft context builder always returns an object.
    context["org_id"] = Value::String(row.org_id.clone());
    let mut request = QueryRequest::new(QUERY.to_string(), context);
    request.ephemeral = true;
    request
}

async fn settings(org: &str) -> Result<OrgAiSettings, Failure> {
    let settings = crate::ai_chat::org_settings(org)
        .await
        .map_err(|_| Failure::new("ai_unavailable"))?;
    if !settings.enabled {
        return Err(Failure::new("ai_unavailable"));
    }
    Ok(settings)
}

fn upstream_failure(error: &anyhow::Error) -> Failure {
    if let Some(status) = upstream_error_status(error) {
        return Failure::http(status, upstream_retry_after(error));
    }
    if let Some(error) = error.downcast_ref::<reqwest::Error>() {
        if error.is_timeout() {
            return Failure::new("timeout");
        }
        if error.is_connect() {
            return Failure::new("agent_unavailable");
        }
        if error.is_decode() {
            return Failure::new("invalid_response");
        }
    }
    if is_agent_unreachable(error) {
        return Failure::new("agent_unavailable");
    }
    Failure::new("upstream_error")
}

#[cfg(feature = "cloud")]
async fn authorize_quota(org: &str) -> Result<(), Failure> {
    use crate::trial_quota::{AiUsageContext, TrialQuotaFeature, authorize_ai_usage};

    let usage = AiUsageContext {
        user_email: crate::alerts::incidents::SYSTEM_USER_EMAIL.to_string(),
        ..Default::default()
    };
    authorize_ai_usage(org, TrialQuotaFeature::IncidentReAnalysis, &usage)
        .await
        .map(|_| ())
        .map_err(|_| Failure::new("quota"))
}

#[cfg(not(feature = "cloud"))]
async fn authorize_quota(_org: &str) -> Result<(), Failure> {
    Ok(())
}

async fn finish_attempt(
    claimed: &Model,
    token: &str,
    outcome: Result<Map<String, Value>, Failure>,
) -> Result<Option<Duration>, Error> {
    let (org, id) = (claimed.org_id.as_str(), claimed.id.as_str());
    let _sqlite_delivery_turn = sqlite_review_turn(&claimed.incident_id).await;
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(row) = table::get_by_id_locked_in(&txn, org, id).await? else {
        log::info!("[Incident review] Discarded draft for missing review {org}/{id}");
        return Ok(None);
    };
    if !owns_claim(&row, token) {
        log::info!("[Incident review] Discarded lost draft claim for {org}/{id}");
        return Ok(None);
    }
    let mut next = row.clone();
    let delay = match outcome {
        Ok(sections) => {
            write_sections(&mut next, sections)?;
            let _ = record_outcome(&mut next, Ok(()));
            match check_size(&next) {
                Ok(()) => None,
                Err(Error::TooLarge) => {
                    next = row.clone();
                    record_outcome(&mut next, Err(Failure::new("invalid_response")))
                }
                Err(error) => return Err(error),
            }
        }
        Err(failure) => record_outcome(&mut next, Err(failure)),
    };
    if !table::update_in(&txn, next.clone(), row.version, &row.state).await? {
        return Ok(None);
    }
    txn.commit().await?;
    approval_changed(&row, &next);
    Ok(delay)
}

fn write_sections(row: &mut Model, sections: Map<String, Value>) -> Result<(), Error> {
    let mut review = review_from_row(row)?;
    if response::apply(&mut review, sections) {
        row.sections = serde_json::to_string(&review.sections)?;
        row.leadership_summary = review.leadership_summary;
        row.customer_statement = review.customer_statement;
        row.ai_sections = serde_json::to_string(&review.ai_sections)?;
        row.version = row
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("Review version exhausted"))?;
        row.updated_at = now_micros();
        invalidate_approval(row);
    }
    Ok(())
}

fn record_outcome(row: &mut Model, outcome: Result<(), Failure>) -> Option<Duration> {
    row.draft_token = None;
    let (state, error, delay) = match outcome {
        Ok(()) => ("ready", None, None),
        Err(failure) => {
            let delay = failure.retry_delay(row);
            let state = if delay.is_some() {
                "requested"
            } else {
                "failed"
            };
            (state, Some(failure.code.to_string()), delay)
        }
    };
    if delay.is_none() {
        row.draft_claimed_at = None;
    }
    row.draft_state = Some(state.to_string());
    row.draft_error = error;
    delay
}

#[cfg(test)]
mod tests {
    use sea_orm::{DbBackend, QueryTrait};

    use super::*;

    #[test]
    fn gaps_b1_review_request_carries_its_org_in_context() {
        let row = Model {
            org_id: "review-org".into(),
            ..Default::default()
        };
        let context = serde_json::json!({"review_draft_version": 1});
        let request = build_query_request(&row, context);
        assert_eq!(request.query, QUERY);
        assert!(request.ephemeral);
        assert_eq!(request.context["org_id"], row.org_id.as_str());
        assert_eq!(request.context["review_draft_version"], 1);
    }

    #[test]
    fn claim_sql_requires_request_or_expired_claim() {
        let now = DRAFT_LEASE_US + 41;
        let sql = Entity::find()
            .filter(claimable(now))
            .build(DbBackend::Postgres)
            .to_string();
        assert!(sql.contains("\"draft_state\" = 'requested' OR ("));
        assert!(sql.contains("\"draft_state\" = 'drafting' AND "));
        assert!(sql.contains("\"draft_claimed_at\" < 41"));
    }

    #[test]
    fn only_a_current_drafting_token_can_finish() {
        let mut row = Model {
            draft_state: Some("drafting".into()),
            draft_token: Some("current".into()),
            ..Default::default()
        };
        assert!(owns_claim(&row, "current"));
        assert!(!owns_claim(&row, "expired"));
        row.draft_state = Some("requested".into());
        assert!(!owns_claim(&row, "current"));
        row.draft_state = Some("drafting".into());
        row.state = "skipped".into();
        assert!(!owns_claim(&row, "current"));
    }

    #[test]
    fn respects_retry_caps_and_retries_invalid_response_once() {
        let mut row = Model {
            draft_attempts: 1,
            draft_claimed_at: Some(20),
            ..Default::default()
        };
        assert_eq!(
            record_outcome(&mut row, Err(Failure::new("invalid_response"))),
            Some(Duration::from_secs(15))
        );
        assert_eq!(row.draft_claimed_at, Some(20));
        row.draft_attempts = 2;
        assert_eq!(
            record_outcome(&mut row, Err(Failure::new("invalid_response"))),
            None
        );
        assert_eq!(row.draft_state.as_deref(), Some("failed"));
        assert_eq!(row.draft_claimed_at, None);
        let upstream = Failure::http(429, Some(900));
        assert_eq!(upstream.retry_delay(&row), Some(Duration::from_secs(300)));
        row.draft_attempts = 3;
        assert_eq!(upstream.retry_delay(&row), None);
        assert_eq!(Failure::new("credentials").retry_delay(&row), None);
    }

    #[test]
    fn upstream_4xx_only_retries_payment_required_and_rate_limiting() {
        let row = Model {
            draft_attempts: 1,
            ..Default::default()
        };
        for status in 400..500 {
            let failure = Failure::http(status, Some(30));
            let code = if matches!(status, 401 | 403) {
                "credentials"
            } else {
                "upstream_error"
            };
            assert_eq!(failure.code, code, "{status}");
            assert_eq!(
                failure.retry_delay(&row),
                matches!(status, 402 | 429).then_some(Duration::from_secs(30)),
                "{status}"
            );
        }
        assert_eq!(
            Failure::http(503, None).retry_delay(&row),
            Some(Duration::from_secs(15))
        );
    }
}
