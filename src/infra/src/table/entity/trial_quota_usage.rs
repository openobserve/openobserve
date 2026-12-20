use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "trial_quota_usage")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub org_id: String,
    #[sea_orm(primary_key, auto_increment = false)]
    pub feature: String,
    pub usage_count: i64,
    pub usage_limit: Option<i64>,
    pub paid_overage_enabled: bool,
    pub updated_at: i64,
    pub notified_checkpoint: i16,
    /// `0` is a lifetime row. A monthly pool carries the `YYYYMM` its count belongs to.
    pub period: i32,
    /// Who last turned the pool's paid usage on, and when; set on the pool's seed row only.
    pub paid_overage_enabled_by: Option<String>,
    pub paid_overage_enabled_at: Option<i64>,
    /// Who last turned it off; a change clears the other side, so only the last one shows.
    pub paid_overage_disabled_by: Option<String>,
    pub paid_overage_disabled_at: Option<i64>,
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
            org_id: "org".to_string(),
            feature: "ingest".to_string(),
            usage_count: 100,
            usage_limit: Some(1_000),
            paid_overage_enabled: false,
            updated_at: 1000,
            notified_checkpoint: 0,
            period: 0,
            paid_overage_enabled_by: None,
            paid_overage_enabled_at: None,
            paid_overage_disabled_by: None,
            paid_overage_disabled_at: None,
        };
        assert_eq!(m.org_id, "org");
        assert_eq!(m.usage_count, 100);
        assert_eq!(m.usage_limit, Some(1_000));
        assert!(!m.paid_overage_enabled);
        assert_eq!(m.notified_checkpoint, 0);
        assert_eq!(m.period, 0);
    }
}
