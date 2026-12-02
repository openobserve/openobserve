//! `SeaORM` Entity for synthetics_jobs table.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "synthetics_jobs")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub synthetics_id: String,
    pub synthetics_name: String,
    pub org_id: String,
    pub location: String,
    pub env: Option<String>,
    pub pool: String,
    pub scheduled_ts: i64,
    pub valid_until: i64,
    /// 0=Pending, 1=Leased, 2=Dead, 3=Passed, 4=Failed, 5=Warning
    pub status: i32,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<i64>,
    pub lease_expires_at: Option<i64>,
    /// How many times the control plane has tried to *dispatch* this job to a
    /// runner (Lambda invoke failed, or invoked-but-never-acked timeout).
    /// Unrelated to Playwright-level journey retries — see `Synthetic.retries`.
    pub dispatch_attempts: i32,
    /// KSUID of the parent run (all jobs for one scheduled slot share this).
    pub run_id: String,
    /// JSON array of BrowserDevice {execution_id, engine, device} — browser checks only.
    pub browser_devices: Option<String>,
    /// Steps the journey defined at ENQUEUE time — 1 for protocol checks. Frozen
    /// here rather than read live at ack: the ack clamps the probe's count at
    /// `steps_configured x (retries + 1)`, so an edit would reprice dispatched work.
    pub steps_configured: i32,
    /// JSON blob of check metadata copied at enqueue time e.g. {"tags": ["prod"]}.
    pub metadata: String,
    /// JSON execution summaries written at ack time (no full step data — that's in the stream).
    pub result: Option<String>,
    /// UTC µs: when Lambda first resolved this job.
    pub started_at: Option<i64>,
    /// UTC µs: when the job was acked (completed or dead-lettered).
    pub completed_at: Option<i64>,
    /// NULL for an attempt claimed by a runner that predates lease tokens.
    pub lease_token_sha256: Option<String>,
    pub lease_issuer: Option<String>,
    pub env_incarnation: Option<String>,
    /// `BrowserConfig.runtime` frozen at enqueue; `playwright-test` for script jobs.
    pub runtime: Option<String>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_model_construction() {
        let m = Model {
            runtime: None,
            id: "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
            synthetics_id: "mon-1".to_string(),
            synthetics_name: "Login Flow".to_string(),
            org_id: "org1".to_string(),
            location: "aws-us-east-1".to_string(),
            env: None,
            pool: "aws-browser".to_string(),
            scheduled_ts: 1750000000000000,
            valid_until: 1750000300000000,
            status: 0,
            claimed_by: None,
            claimed_at: None,
            lease_expires_at: None,
            dispatch_attempts: 0,
            run_id: "3Fzn001XXXXXXXXXXXXXXXX".to_string(),
            browser_devices: Some(
                r#"[{"execution_id":"3Fze001XX","engine":"chromium","device":"desktop"}]"#
                    .to_string(),
            ),
            steps_configured: 14,
            metadata: "{}".to_string(),
            result: None,
            started_at: None,
            completed_at: None,
            lease_token_sha256: None,
            lease_issuer: None,
            env_incarnation: None,
        };
        assert_eq!(m.id, "2MNfNTxePfZ1pnY5gKVLkwsVRXv");
        assert_eq!(m.synthetics_id, "mon-1");
        assert_eq!(m.synthetics_name, "Login Flow");
        assert_eq!(m.status, 0);
        assert_eq!(m.pool, "aws-browser");
        assert_eq!(m.steps_configured, 14);
        assert!(m.claimed_by.is_none());
    }
}
