use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "oncall_push_devices")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org_id: String,
    pub user_email: String,
    pub install_id: String,
    pub session_id: Option<String>,
    pub platform: i16,
    pub device_type: String,
    #[sea_orm(column_type = "Text")]
    pub push_token: String,
    #[sea_orm(column_type = "Text")]
    pub payload_key: String,
    #[sea_orm(column_type = "Text")]
    pub device_public_key: String,
    pub device_name: String,
    pub os_version: Option<String>,
    pub app_version: Option<String>,
    pub sound: String,
    pub ring_through: i16,
    pub critical_alerts: bool,
    #[sea_orm(column_type = "Text", nullable)]
    pub health: Option<String>,
    pub enabled: bool,
    pub verified_at: Option<i64>,
    #[sea_orm(column_type = "Text", nullable)]
    pub disabled_reason: Option<String>,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
