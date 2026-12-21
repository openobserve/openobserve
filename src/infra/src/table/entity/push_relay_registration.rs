use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "push_relay_registration")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub relay_url: String,
    pub installation_id: String,
    pub registered_at: i64,
    pub instance_key_id: String,
    pub license_id: String,
    pub push_stops_at: Option<i64>,
    pub clock_skew_at: Option<i64>,
    pub clock_skew_secs: Option<i64>,
    pub relay_min_protocol: Option<i16>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
