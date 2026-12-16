use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "mobile_sessions")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub user_email: String,
    pub install_id: String,
    pub device_name: String,
    pub platform: i16,
    #[sea_orm(column_type = "Text")]
    pub device_public_key: String,
    #[sea_orm(unique)]
    pub access_hash: String,
    pub access_expires_at: i64,
    #[sea_orm(unique)]
    pub refresh_hash: String,
    #[sea_orm(unique)]
    pub prev_refresh_hash: Option<String>,
    pub refresh_expires_at: i64,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub revoked_at: Option<i64>,
    /// The `refresh_expires_at` already emailed a sign-out reminder (MD-12).
    pub expiry_reminded_for: Option<i64>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
