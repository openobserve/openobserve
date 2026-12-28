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

use std::collections::{HashMap, HashSet};

use config::meta::{
    dashboards::{
        Dashboard, ListDashboardsParams, v1::Dashboard as DashboardV1,
        v2::Dashboard as DashboardV2, v3::Dashboard as DashboardV3, v4::Dashboard as DashboardV4,
        v5::Dashboard as DashboardV5, v6::Dashboard as DashboardV6, v7::Dashboard as DashboardV7,
        v8::Dashboard as DashboardV8,
    },
    folder::{Folder, FolderType},
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait,
    IntoActiveModel, JoinType, ModelTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
    RelationTrait, Set, TransactionTrait, TryIntoModel, prelude::Expr, sea_query::Func,
};
use serde_json::Value as JsonValue;
use svix_ksuid::KsuidLike;

use super::{
    distinct_values::{self, OriginType},
    entity::{dashboards, folders, report_dashboards, reports},
    folders::folder_type_into_i16,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, GetDashboardError},
};

impl TryFrom<dashboards::Model> for Dashboard {
    type Error = errors::Error;

    fn try_from(mut value: dashboards::Model) -> Result<Self, Self::Error> {
        if let Some(obj) = value.data.as_object_mut() {
            // The domain model JSON deserialization logic for v1-v8 expects
            // some or all these fields to be present in the JSON even though we
            // store them in DB columns. Therefore we add these values back into
            // the JSON object so that deserializing the JSON can succeed.
            obj.insert("dashboardId".to_owned(), value.dashboard_id.into());
            obj.insert("version".to_owned(), value.version.into());
            obj.insert("owner".to_owned(), value.owner.into());
            obj.insert("role".to_owned(), value.role.unwrap_or_default().into());
            obj.insert("title".to_owned(), value.title.into());
            obj.insert(
                "description".to_owned(),
                value.description.unwrap_or_default().into(),
            );
            obj.insert("updatedAt".to_owned(), value.updated_at.into());
        }

        match value.version {
            1 => {
                let inner: DashboardV1 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            2 => {
                let inner: DashboardV2 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            3 => {
                let inner: DashboardV3 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            4 => {
                let inner: DashboardV4 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            5 => {
                let inner: DashboardV5 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            6 => {
                let inner: DashboardV6 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            7 => {
                let inner: DashboardV7 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            8 => {
                let inner: DashboardV8 = serde_json::from_value(value.data)?;
                let dash = inner.into();
                Ok(dash)
            }
            _ => Err(GetDashboardError::UnsupportedVersion(value.version).into()),
        }
    }
}

/// Whether [`put`] creates the dashboard row, updates it, or does either.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PutMode {
    Create,
    /// Writes only while the row still has `expected_updated_at`, so a concurrent save conflicts.
    Update {
        expected_updated_at: i64,
    },
    /// Super cluster replay, which carries both creates and updates.
    Upsert,
}

/// A dashboard's identity without its body; `folder_id` is the folder's public id.
#[derive(Clone, Debug, PartialEq, Eq, sea_orm::FromQueryResult)]
pub struct DashboardRef {
    pub org_id: String,
    pub dashboard_id: String,
    pub title: String,
    pub folder_id: String,
}

/// Gets a dashboard by it's folder ID and dashboard ID.
///
/// This method differs from [get_by_id] in that it will only return the
/// dashboard if it is found in the specified folder, whereas [get_by_id] will
/// return the dashboard if it is found in any folder.
pub async fn get_from_folder(
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Option<Dashboard>, errors::Error> {
    get_from_folder_with(get_orm_client_ro().await, org_id, folder_id, dashboard_id).await
}

/// [`get_from_folder`] from the primary, for a read that guards a write.
pub async fn get_from_folder_primary(
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Option<Dashboard>, errors::Error> {
    get_from_folder_with(get_orm_client_rw().await, org_id, folder_id, dashboard_id).await
}

/// Gets a dashboard by it's dashboard ID.
///
/// This method differs from [get] in that it will return the dashboard if it is
/// found in any folder, whereas [get] will only return the dashboard if it is
/// found in the specified folder.
pub async fn get_by_id(
    org_id: &str,
    dashboard_id: &str,
) -> Result<Option<(Folder, Dashboard)>, errors::Error> {
    let client = get_orm_client_ro().await;
    let Some((folder_m, dash_m)) = get_model_by_id(client, org_id, dashboard_id).await? else {
        return Ok(None);
    };
    let folder = folder_m.into();
    let dash = dash_m.try_into()?;
    Ok(Some((folder, dash)))
}

/// [`get_by_id`] from the primary, for a build that must see the latest saved dashboard.
pub async fn get_by_id_primary(
    org_id: &str,
    dashboard_id: &str,
) -> Result<Option<(Folder, Dashboard)>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some((folder_m, dash_m)) = get_model_by_id(client, org_id, dashboard_id).await? else {
        return Ok(None);
    };
    Ok(Some((folder_m.into(), dash_m.try_into()?)))
}

/// Lists dashboards.
pub async fn list(params: ListDashboardsParams) -> Result<Vec<(Folder, Dashboard)>, errors::Error> {
    list_with(get_orm_client_ro().await, params).await
}

/// [`list`] from the primary, for a read that guards a write.
pub async fn list_primary(
    params: ListDashboardsParams,
) -> Result<Vec<(Folder, Dashboard)>, errors::Error> {
    list_with(get_orm_client_rw().await, params).await
}

/// A dashboard's title and its current folder, as listed next to its public links.
#[derive(Clone, Debug)]
pub struct DashboardLabel {
    pub title: String,
    pub folder_id: String,
    pub folder_name: String,
}

/// Title and folder for each given dashboard in one query; deleted ones are absent from the map.
pub async fn labels_by_ids(
    org_id: &str,
    dashboard_ids: &[String],
) -> Result<HashMap<String, DashboardLabel>, errors::Error> {
    if dashboard_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let client = get_orm_client_ro().await;
    let rows: Vec<(String, String, String, String)> = dashboards::Entity::find()
        .select_only()
        .column(dashboards::Column::DashboardId)
        .column(dashboards::Column::Title)
        .column(folders::Column::FolderId)
        .column(folders::Column::Name)
        .join(JoinType::InnerJoin, dashboards::Relation::Folders.def())
        .filter(folders::Column::Org.eq(org_id))
        .filter(dashboards::Column::DashboardId.is_in(dashboard_ids.iter().cloned()))
        .into_tuple()
        .all(client)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(id, title, folder_id, folder_name)| {
            (
                id,
                DashboardLabel {
                    title,
                    folder_id,
                    folder_name,
                },
            )
        })
        .collect())
}

pub async fn list_ids_by_org(org_id: &str) -> Result<Vec<(String, String)>, errors::Error> {
    Ok(list_ids_by_org_with(get_orm_client_ro().await, org_id).await?)
}

/// The number of dashboards across all orgs.
pub async fn count_all() -> Result<u64, errors::Error> {
    Ok(count_all_with(get_orm_client_ro().await).await?)
}

/// Every dashboard's [`DashboardRef`], read from the primary.
pub async fn list_refs_primary() -> Result<Vec<DashboardRef>, errors::Error> {
    Ok(list_refs_with(get_orm_client_rw().await).await?)
}

/// One dashboard's [`DashboardRef`], read from the primary.
pub async fn get_ref_primary(
    org_id: &str,
    dashboard_id: &str,
) -> Result<Option<DashboardRef>, errors::Error> {
    Ok(get_ref_with(get_orm_client_rw().await, org_id, dashboard_id).await?)
}

/// Lists dashboards like [`list`], but logs and skips rows that do not convert.
pub async fn list_skipping_invalid(
    params: ListDashboardsParams,
) -> Result<Vec<(Folder, Dashboard)>, errors::Error> {
    let client = get_orm_client_ro().await;
    Ok(convert_skipping_invalid(list_models(client, params).await?))
}

/// Lists all existing dashboards
pub async fn list_all() -> Result<Vec<(String, Dashboard)>, errors::Error> {
    let client = get_orm_client_ro().await;
    let dashboards = list_all_models(client)
        .await?
        .into_iter()
        .map(|(org, db)| Ok((org, Dashboard::try_from(db)?)))
        .collect::<Result<_, errors::Error>>()?;
    Ok(dashboards)
}

/// Creates a new dashboard or updates an existing dashboard in the database.
/// Returns the new or updated dashboard.
///
/// `clone` is a boolean that determines whether the dashboard should be cloned.
/// if `clone` is true, the given dashboard will be used as it is when saving to db.
/// `clone` should be always true for super cluster.
pub async fn put(
    org_id: &str,
    folder_id: &str,
    new_folder_id: Option<&str>,
    dashboard: Dashboard,
    clone: bool,
    mode: PutMode,
) -> Result<Dashboard, errors::Error> {
    let client = get_orm_client_rw().await;
    put_with(
        client,
        org_id,
        folder_id,
        new_folder_id,
        dashboard,
        clone,
        mode,
    )
    .await
}

/// Deletes a dashboard and the reports it leaves without dashboards; returns their `(id, folder)`.
pub async fn delete_from_folder(
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Vec<(String, String)>, errors::Error> {
    Ok(delete_from_folder_with(get_orm_client_rw().await, org_id, folder_id, dashboard_id).await?)
}

/// Deletes all dashboards.
pub async fn delete_all() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;

    let dashboards = list_all().await?;
    let ids: Vec<_> = dashboards
        .iter()
        .map(|(_, d)| d.dashboard_id().unwrap())
        .collect();
    // remove all distinct values
    for id in ids {
        distinct_values::batch_remove(OriginType::Dashboard, id).await?;
    }

    dashboards::Entity::delete_many().exec(client).await?;
    Ok(())
}

/// Tries to get a dashboard ORM entity and its parent folder ORM entity.
pub async fn get_model_from_folder<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Option<(folders::Model, Option<dashboards::Model>)>, sea_orm::DbErr> {
    let select_folders = folders::Entity::find()
        .filter(folders::Column::Org.eq(org_id))
        .filter(folders::Column::Type.eq::<i16>(folder_type_into_i16(FolderType::Dashboards)))
        .filter(folders::Column::FolderId.eq(folder_id));

    let Some(folder) = select_folders.one(db).await? else {
        return Ok(None);
    };

    let maybe_dashboard = folder
        .find_related(dashboards::Entity)
        .filter(dashboards::Column::DashboardId.eq(dashboard_id))
        .one(db)
        .await?;

    Ok(Some((folder, maybe_dashboard)))
}

/// Tries to get a dashboard ORM entity and its parent folder ORM entity by the
/// dashboard ID.
async fn get_model_by_id(
    db: &DatabaseConnection,
    org_id: &str,
    dashboard_id: &str,
) -> Result<Option<(folders::Model, dashboards::Model)>, sea_orm::DbErr> {
    let f_and_d = dashboards::Entity::find()
        .filter(dashboards::Column::DashboardId.eq(dashboard_id))
        .find_also_related(folders::Entity)
        .filter(folders::Column::Org.eq(org_id))
        .one(db)
        .await?
        .and_then(|(d, maybe_f)| maybe_f.map(|f| (f, d)));
    Ok(f_and_d)
}

/// Lists dashboard ORM models using the given parameters. Returns each
/// dashboard and its parent folder.
async fn list_models(
    db: &DatabaseConnection,
    params: ListDashboardsParams,
) -> Result<Vec<(folders::Model, dashboards::Model)>, sea_orm::DbErr> {
    let query = dashboards::Entity::find()
        .find_also_related(folders::Entity)
        .filter(folders::Column::Org.eq(params.org_id))
        .filter(folders::Column::Type.eq::<i16>(folder_type_into_i16(FolderType::Dashboards)));

    // Apply the optional folder_id filter.
    let query = if let Some(folder_id) = &params.folder_id {
        query.filter(folders::Column::FolderId.eq(folder_id))
    } else {
        query
    };

    // Apply the optional title substring filter.
    let title_pat = params.title_pat.filter(|p| !p.is_empty());
    let query = if let Some(title_pat) = title_pat {
        let pattern = format!("%{}%", title_pat.to_lowercase());
        query.filter(Expr::expr(Func::lower(Expr::col(dashboards::Column::Title))).like(pattern))
    } else {
        query
    };

    // Apply ordering.
    let query = query
        .order_by_asc(dashboards::Column::Title)
        .order_by_asc(folders::Column::Name);

    // Execute the query, either getting all results or a specific page of results.
    let results = if let Some((page_size, page_idx)) = params.page_size_and_idx
        && page_size > 0
        && page_size.checked_mul(page_idx).is_some()
    {
        query.paginate(db, page_size).fetch_page(page_idx).await?
    } else {
        query.all(db).await?
    };

    // Flatten the results so that each dashboard is returned alongside its
    // parent folder.
    let folders_and_dashboards = results
        .into_iter()
        .filter_map(|(d, maybe_f)| maybe_f.map(|f| (f, d)))
        .collect();
    Ok(folders_and_dashboards)
}

async fn get_from_folder_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Option<Dashboard>, errors::Error> {
    get_model_from_folder(db, org_id, folder_id, dashboard_id)
        .await?
        .and_then(|(_folder, maybe_dash)| maybe_dash)
        .map(Dashboard::try_from)
        .transpose()
}

async fn list_with(
    db: &DatabaseConnection,
    params: ListDashboardsParams,
) -> Result<Vec<(Folder, Dashboard)>, errors::Error> {
    list_models(db, params)
        .await?
        .into_iter()
        .map(|(f, d)| Ok((Folder::from(f), Dashboard::try_from(d)?)))
        .collect()
}

async fn put_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    new_folder_id: Option<&str>,
    mut dashboard: Dashboard,
    clone: bool,
    mode: PutMode,
) -> Result<Dashboard, errors::Error> {
    let dashboard_id = dashboard
        .dashboard_id()
        .filter(|&s| !s.is_empty())
        .ok_or(errors::PutDashboardError::MissingDashboardId)?
        .to_owned();
    let owner = dashboard
        .owner()
        .filter(|&s| !s.is_empty())
        .ok_or(errors::PutDashboardError::MissingOwner)?
        .to_owned();
    let title = dashboard
        .title()
        .filter(|&s| !s.is_empty())
        .ok_or(errors::PutDashboardError::MissingTitle)?
        .to_owned();
    let role = dashboard
        .role()
        .filter(|&s| !s.is_empty())
        .map(|r| r.to_owned());
    let description = dashboard
        .description()
        .filter(|&s| !s.is_empty())
        .map(|d| d.to_owned());
    let version = dashboard.version;
    let created_at_depricated = dashboard.created_at_deprecated();
    if clone {
        dashboard.set_updated_at();
    }
    let updated_at = match mode {
        // A same-microsecond or clock-stepped-back save must still move the stamp its check reads.
        PutMode::Update {
            expected_updated_at,
        } => dashboard
            .updated_at
            .max(expected_updated_at.saturating_add(1)),
        PutMode::Create | PutMode::Upsert => dashboard.updated_at,
    };
    let data = inner_data_as_json(dashboard)?;

    let maybe_new_folder_model = if let Some(new_folder_id) = new_folder_id {
        let new_folder_model = folders::Entity::find()
            .filter(folders::Column::Org.eq(org_id))
            .filter(folders::Column::Type.eq::<i16>(folder_type_into_i16(FolderType::Dashboards)))
            .filter(folders::Column::FolderId.eq(new_folder_id))
            .one(db)
            .await?
            .ok_or(errors::PutDashboardError::FolderDoesNotExist)?;
        Some(new_folder_model)
    } else {
        None
    };

    let dashboard_model = match (
        get_model_from_folder(db, org_id, folder_id, &dashboard_id).await?,
        mode,
    ) {
        (None, _) => Err(errors::PutDashboardError::FolderDoesNotExist.into()),
        (Some((_, None)), PutMode::Update { .. }) => {
            Err(errors::PutDashboardError::NotFound.into())
        }
        (Some((_, Some(_))), PutMode::Create) => Err(errors::PutDashboardError::Conflict.into()),
        (Some((folder_m, Some(dash_m))), mode) => {
            let folder_id = if let Some(new_folder_model) = maybe_new_folder_model {
                new_folder_model.id
            } else {
                folder_m.id
            };

            let pk = dash_m.id.clone();
            let mut dash_am = dash_m.into_active_model();
            dash_am.folder_id = Set(folder_id);
            dash_am.owner = Set(owner);
            dash_am.role = Set(role);
            dash_am.title = Set(title);
            dash_am.description = Set(description);
            dash_am.data = Set(data);
            dash_am.version = Set(version);
            dash_am.updated_at = Set(updated_at);
            update_model(db, pk, dash_am, mode).await
        }
        (Some((folder_m, None)), _) => {
            // TODO: Use timestamp in microseconds like all other resources
            let created_at_unix: i64 = if let Some(created_at_tz) = created_at_depricated {
                created_at_tz.timestamp()
            } else {
                chrono::Utc::now().timestamp()
            };

            let dash_am = dashboards::ActiveModel {
                id: Set(svix_ksuid::Ksuid::new(None, None).to_string()),
                dashboard_id: Set(dashboard_id.to_owned()),
                folder_id: Set(folder_m.id),
                owner: Set(owner),
                role: Set(role),
                title: Set(title),
                description: Set(description),
                data: Set(data),
                version: Set(version),
                created_at: Set(created_at_unix),
                updated_at: Set(updated_at),
            };
            let model: dashboards::Model = dash_am.insert(db).await?.try_into_model()?;
            Ok(model)
        }
    }?;

    let dash = dashboard_model.try_into()?;
    Ok(dash)
}

/// Saves the edited row; a [`PutMode::Update`] writes only if no other save landed since its read.
async fn update_model<C: ConnectionTrait>(
    db: &C,
    pk: String,
    dash_am: dashboards::ActiveModel,
    mode: PutMode,
) -> Result<dashboards::Model, errors::Error> {
    let PutMode::Update {
        expected_updated_at,
    } = mode
    else {
        return Ok(dash_am.update(db).await?.try_into_model()?);
    };
    match dashboards::Entity::update(dash_am)
        .filter(dashboards::Column::UpdatedAt.eq(expected_updated_at))
        .exec(db)
        .await
    {
        Ok(model) => Ok(model),
        Err(sea_orm::DbErr::RecordNotUpdated) => {
            if dashboards::Entity::find_by_id(pk).one(db).await?.is_some() {
                Err(errors::PutDashboardError::Conflict.into())
            } else {
                Err(errors::PutDashboardError::NotFound.into())
            }
        }
        Err(e) => Err(e.into()),
    }
}

async fn list_ids_by_org_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
) -> Result<Vec<(String, String)>, sea_orm::DbErr> {
    dashboards::Entity::find()
        .select_only()
        .column(dashboards::Column::DashboardId)
        .column_as(
            Expr::col((folders::Entity, folders::Column::FolderId)),
            "folder_id",
        )
        .left_join(folders::Entity)
        .filter(folders::Column::Org.eq(org_id))
        .into_tuple::<(String, String)>()
        .all(db)
        .await
}

/// SeaORM counts over a subquery, so only the id is selected to keep dashboard bodies out of it.
async fn count_all_with<C: ConnectionTrait>(db: &C) -> Result<u64, sea_orm::DbErr> {
    dashboards::Entity::find()
        .select_only()
        .column(dashboards::Column::Id)
        .count(db)
        .await
}

async fn list_refs_with<C: ConnectionTrait>(db: &C) -> Result<Vec<DashboardRef>, sea_orm::DbErr> {
    refs_select().into_model().all(db).await
}

async fn get_ref_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    dashboard_id: &str,
) -> Result<Option<DashboardRef>, sea_orm::DbErr> {
    refs_select()
        .filter(folders::Column::Org.eq(org_id))
        .filter(dashboards::Column::DashboardId.eq(dashboard_id))
        .into_model()
        .one(db)
        .await
}

/// Selects the [`DashboardRef`] columns only, so no dashboard body is read.
fn refs_select() -> sea_orm::Select<dashboards::Entity> {
    dashboards::Entity::find()
        .select_only()
        .column_as(folders::Column::Org, "org_id")
        .column(dashboards::Column::DashboardId)
        .column(dashboards::Column::Title)
        .column_as(folders::Column::FolderId, "folder_id")
        .inner_join(folders::Entity)
        .filter(folders::Column::Type.eq::<i16>(folder_type_into_i16(FolderType::Dashboards)))
}

async fn delete_from_folder_with<C: TransactionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    dashboard_id: &str,
) -> Result<Vec<(String, String)>, sea_orm::DbErr> {
    let txn = db.begin().await?;
    let maybe_dashboard_model = get_model_from_folder(&txn, org_id, folder_id, dashboard_id)
        .await?
        .and_then(|(_folder, maybe_dash)| maybe_dash);
    let Some(dashboard_model) = maybe_dashboard_model else {
        return Ok(vec![]);
    };
    let orphaned = unlink_reports(&txn, &dashboard_model.id).await?;
    dashboard_model.delete(&txn).await?;
    txn.commit().await?;
    Ok(orphaned)
}

/// Unlinks a dashboard from its reports and deletes those left without dashboards.
async fn unlink_reports<C: ConnectionTrait>(
    txn: &C,
    dashboard_pk: &str,
) -> Result<Vec<(String, String)>, sea_orm::DbErr> {
    // A new link's foreign key waits on this lock, so no report gets linked while this runs.
    dashboards::Entity::find_by_id(dashboard_pk)
        .lock_exclusive()
        .one(txn)
        .await?;
    // Two deletes of dashboards sharing a report would each count the other's link without it.
    let report_ids: Vec<String> = reports::Entity::find()
        .select_only()
        .column(reports::Column::Id)
        .inner_join(report_dashboards::Entity)
        .filter(report_dashboards::Column::DashboardId.eq(dashboard_pk))
        .order_by_asc(reports::Column::Id)
        .lock_exclusive()
        .into_tuple()
        .all(txn)
        .await?;
    if report_ids.is_empty() {
        return Ok(vec![]);
    }
    report_dashboards::Entity::delete_many()
        .filter(report_dashboards::Column::DashboardId.eq(dashboard_pk))
        .exec(txn)
        .await?;
    let still_linked: HashSet<String> = report_dashboards::Entity::find()
        .select_only()
        .column(report_dashboards::Column::ReportId)
        .filter(report_dashboards::Column::ReportId.is_in(report_ids.clone()))
        .into_tuple::<String>()
        .all(txn)
        .await?
        .into_iter()
        .collect();
    let orphan_ids: Vec<String> = report_ids
        .into_iter()
        .filter(|id| !still_linked.contains(id))
        .collect();
    if orphan_ids.is_empty() {
        return Ok(vec![]);
    }
    let orphaned: Vec<(String, String)> = reports::Entity::find()
        .select_only()
        .column(reports::Column::Id)
        .column_as(
            Expr::col((folders::Entity, folders::Column::FolderId)),
            "folder_id",
        )
        .inner_join(folders::Entity)
        .filter(reports::Column::Id.is_in(orphan_ids.clone()))
        .order_by_asc(reports::Column::Id)
        .into_tuple()
        .all(txn)
        .await?;
    reports::Entity::delete_many()
        .filter(reports::Column::Id.is_in(orphan_ids))
        .exec(txn)
        .await?;
    Ok(orphaned)
}

fn convert_skipping_invalid(
    rows: Vec<(folders::Model, dashboards::Model)>,
) -> Vec<(Folder, Dashboard)> {
    rows.into_iter()
        .filter_map(|(f, d)| {
            let id = d.id.clone();
            match Dashboard::try_from(d) {
                Ok(d) => Some((Folder::from(f), d)),
                Err(e) => {
                    log::warn!("[dashboards] skipping dashboard {id} that does not convert: {e}");
                    None
                }
            }
        })
        .collect()
}

/// Lists all existing dashboard ORM models
async fn list_all_models(
    db: &DatabaseConnection,
) -> Result<Vec<(String, dashboards::Model)>, sea_orm::DbErr> {
    let query = folders::Entity::find()
        .filter(folders::Column::Type.eq::<i16>(folder_type_into_i16(FolderType::Dashboards)));

    // Apply ordering. Confusingly, it is necessary to apply the ordering BEFORE
    // adding a join to the query builder. If we don't do this then Sea ORM will
    // always sort on the join key (folder.id) before any other sorting
    // conditions.
    let query = query.order_by(dashboards::Column::Title, sea_orm::Order::Asc);

    // Left join on dashboards table.
    let query = query.find_with_related(dashboards::Entity);

    let dashboards = query
        .all(db)
        .await?
        .into_iter()
        .flat_map(|(folder, ds)| ds.into_iter().map(move |d| (folder.org.clone(), d)))
        .collect();
    Ok(dashboards)
}

/// Converts the [Dashboard] into the JSON represention of the inner data that
/// will be stored in the data column of the database.
///
/// The returned JSON object should exclude any field that will be stored in
/// database columns. The schema of the JSON object will vary depending on the
/// dashboard version.
fn inner_data_as_json(dashboard: Dashboard) -> Result<JsonValue, errors::Error> {
    let mut data: JsonValue = match dashboard {
        Dashboard {
            version: 1,
            v1: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 2,
            v2: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 3,
            v3: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 4,
            v4: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 5,
            v5: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 6,
            v6: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 7,
            v7: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard {
            version: 8,
            v8: Some(inner),
            ..
        } => serde_json::to_value(inner).map_err(errors::Error::SerdeJsonError),
        Dashboard { version: v, .. } => Err(errors::PutDashboardError::MissingInnerData(v).into()),
    }?;

    // Remove fields that will be saved in DB columns from the JSON blob so that
    // we are not storing the same value in two different places and risking
    // desynchronization.
    if let Some(obj) = data.as_object_mut() {
        obj.remove("dashboard_id");
        obj.remove("version");
        obj.remove("owner");
        obj.remove("role");
        obj.remove("title");
        obj.remove("description");
    }

    Ok(data)
}

/// Deletes all dashboards of the org (via folder join); returns each `(dashboard_id, folder_id)`.
pub async fn delete_by_org(org_id: &str) -> Result<Vec<(String, String)>, errors::Error> {
    use sea_orm::{QuerySelect, sea_query::Query};
    let txn = get_orm_client_rw().await.begin().await?;
    let folder_ids: std::collections::HashMap<String, String> = folders::Entity::find()
        .select_only()
        .column(folders::Column::Id)
        .column(folders::Column::FolderId)
        .filter(folders::Column::Org.eq(org_id))
        .into_tuple::<(String, String)>()
        .all(&txn)
        .await?
        .into_iter()
        .collect();
    let org_folders = Query::select()
        .column(folders::Column::Id)
        .from(folders::Entity)
        .and_where(folders::Column::Org.eq(org_id))
        .to_owned();
    let delete = dashboards::Entity::delete_many()
        .filter(dashboards::Column::FolderId.in_subquery(org_folders));
    let deleted: Vec<(String, String)> = super::delete_returning(
        &txn,
        delete,
        &[
            dashboards::Column::DashboardId,
            dashboards::Column::FolderId,
        ],
    )
    .await?;
    txn.commit().await?;
    Ok(deleted
        .into_iter()
        .map(|(dashboard_id, pk)| {
            let folder_id = folder_ids.get(&pk).cloned().unwrap_or(pk);
            (dashboard_id, folder_id)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseBackend, MockDatabase, Transaction, entity::prelude::*};

    use super::*;

    fn make_model(version: i32, data: serde_json::Value) -> dashboards::Model {
        dashboards::Model {
            id: "id-1".to_string(),
            dashboard_id: "dash-1".to_string(),
            folder_id: "folder-1".to_string(),
            owner: "alice".to_string(),
            role: None,
            title: "My Dashboard".to_string(),
            description: None,
            data,
            version,
            created_at: 1_000_000,
            updated_at: 2_000_000,
        }
    }

    #[test]
    fn test_try_from_unsupported_version_returns_err() {
        let model = make_model(999, serde_json::json!({}));
        assert!(Dashboard::try_from(model).is_err());
    }

    #[test]
    fn test_try_from_data_not_object_version1_returns_err() {
        // data is null, not an object — injection is skipped, deserialization must fail
        let model = make_model(1, serde_json::Value::Null);
        assert!(Dashboard::try_from(model).is_err());
    }

    #[test]
    fn default_refresh_interval_survives_db_save_and_load() {
        let inner: DashboardV8 = serde_json::from_value(serde_json::json!({
            "version": 8,
            "title": "My Dashboard",
            "description": "",
            "defaultRefreshInterval": 30
        }))
        .unwrap();
        let data = inner_data_as_json(inner.into()).unwrap();
        let loaded = Dashboard::try_from(make_model(8, data)).unwrap();
        assert_eq!(loaded.v8.unwrap().default_refresh_interval, Some(30));
    }

    #[test]
    fn an_annotation_source_with_a_newer_operator_still_loads() {
        let data = serde_json::json!({"annotationSources": [{
            "id": "s1", "name": "Deploys", "mode": "builder", "streamType": "logs",
            "stream": "k8s_events", "title": "deploy",
            "filters": {"filterType": "group", "logicalOperator": "AND", "conditions": [
                {"filterType": "condition", "column": "event", "operator": "in",
                 "value": "deploy,rollback", "case_insensitive": true,
                 "logicalOperator": "AND"}]}
        }]});
        let dashboard = Dashboard::try_from(make_model(8, data)).unwrap();
        let sources = dashboard.v8.unwrap().annotation_sources.unwrap();
        let config::meta::dashboards::v8::AnnotationConditionItem::Condition(leaf) =
            &sources[0].filters.conditions[0]
        else {
            panic!("expected a leaf condition");
        };
        assert_eq!(leaf.operator, "in");
    }

    #[test]
    fn convert_skipping_invalid_drops_only_the_bad_row() {
        let folder = folders::Model {
            id: "folder-1".to_string(),
            org: "org".to_string(),
            folder_id: "f1".to_string(),
            name: "F".to_string(),
            description: None,
            icon: None,
            r#type: 0,
        };
        let good = make_model(8, serde_json::json!({}));
        let mut bad = make_model(999, serde_json::json!({}));
        bad.id = "id-2".to_string();
        let kept = convert_skipping_invalid(vec![(folder.clone(), bad), (folder, good)]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].1.dashboard_id(), Some("dash-1"));
    }

    #[tokio::test]
    async fn list_ids_by_org_includes_malformed_dashboards_and_scopes_the_org() {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = sea_orm::Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(folders::Entity)))
            .await
            .unwrap();
        db.execute(backend.build(&schema.create_table_from_entity(dashboards::Entity)))
            .await
            .unwrap();
        for (org, id, version, data) in [
            ("org", "valid", 8, serde_json::json!({})),
            ("org", "invalid", 999, serde_json::Value::Null),
            ("other", "untouched", 8, serde_json::json!({})),
        ] {
            folders::ActiveModel {
                id: Set(format!("folder-{id}")),
                org: Set(org.to_string()),
                folder_id: Set(format!("f-{id}")),
                name: Set(id.to_string()),
                description: Set(None),
                icon: Set(None),
                r#type: Set(0),
            }
            .insert(&db)
            .await
            .unwrap();
            let mut model = make_model(version, data);
            model.id = id.to_string();
            model.dashboard_id = id.to_string();
            model.folder_id = format!("folder-{id}");
            model.into_active_model().insert(&db).await.unwrap();
        }
        let mut ids = list_ids_by_org_with(&db, "org").await.unwrap();
        ids.sort();
        assert_eq!(
            ids,
            [
                ("invalid".to_string(), "f-invalid".to_string()),
                ("valid".to_string(), "f-valid".to_string())
            ]
        );
    }

    /// Two orgs' dashboards, one whose body does not decode, and an alerts folder that is skipped.
    async fn refs_test_db() -> DatabaseConnection {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = sea_orm::Schema::new(backend);
        for statement in [
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(dashboards::Entity),
        ] {
            db.execute(backend.build(&statement)).await.unwrap();
        }
        for (org, id, folder_type, version, data) in [
            ("org", "valid", 0, 8, serde_json::json!({})),
            ("org", "invalid", 0, 999, serde_json::Value::Null),
            ("other", "elsewhere", 0, 8, serde_json::json!({})),
            ("org", "in-alerts-folder", 1, 8, serde_json::json!({})),
        ] {
            folders::ActiveModel {
                id: Set(format!("folder-{id}")),
                org: Set(org.to_string()),
                folder_id: Set(format!("f-{id}")),
                name: Set(id.to_string()),
                description: Set(None),
                icon: Set(None),
                r#type: Set(folder_type),
            }
            .insert(&db)
            .await
            .unwrap();
            let mut model = make_model(version, data);
            model.id = id.to_string();
            model.dashboard_id = id.to_string();
            model.title = format!("Title {id}");
            model.folder_id = format!("folder-{id}");
            model.into_active_model().insert(&db).await.unwrap();
        }
        db
    }

    fn dashboard_ref(org: &str, id: &str) -> DashboardRef {
        DashboardRef {
            org_id: org.to_string(),
            dashboard_id: id.to_string(),
            title: format!("Title {id}"),
            folder_id: format!("f-{id}"),
        }
    }

    #[tokio::test]
    async fn list_refs_reads_every_org_without_decoding_bodies() {
        let db = refs_test_db().await;
        let mut refs = list_refs_with(&db).await.unwrap();
        refs.sort_by(|a, b| a.dashboard_id.cmp(&b.dashboard_id));
        assert_eq!(
            refs,
            [
                dashboard_ref("other", "elsewhere"),
                dashboard_ref("org", "invalid"),
                dashboard_ref("org", "valid"),
            ]
        );
    }

    #[tokio::test]
    async fn count_all_counts_every_org() {
        let db = refs_test_db().await;
        assert_eq!(count_all_with(&db).await.unwrap(), 4);
        dashboards::Entity::delete_many().exec(&db).await.unwrap();
        assert_eq!(count_all_with(&db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn get_ref_finds_only_the_named_orgs_dashboard() {
        let db = refs_test_db().await;
        assert_eq!(
            get_ref_with(&db, "org", "invalid").await.unwrap(),
            Some(dashboard_ref("org", "invalid"))
        );
        assert_eq!(get_ref_with(&db, "other", "valid").await.unwrap(), None);
    }

    async fn put_test_db() -> DatabaseConnection {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = sea_orm::Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(folders::Entity)))
            .await
            .unwrap();
        db.execute(backend.build(&schema.create_table_from_entity(dashboards::Entity)))
            .await
            .unwrap();
        folders::ActiveModel {
            id: Set("folder-pk".to_string()),
            org: Set("org".to_string()),
            folder_id: Set("f1".to_string()),
            name: Set("f1".to_string()),
            description: Set(None),
            icon: Set(None),
            r#type: Set(folder_type_into_i16(FolderType::Dashboards)),
        }
        .insert(&db)
        .await
        .unwrap();
        db
    }

    fn put_test_dashboard(title: &str) -> Dashboard {
        let inner: DashboardV8 = serde_json::from_value(serde_json::json!({
            "version": 8,
            "dashboardId": "dash-1",
            "owner": "alice",
            "title": title,
            "description": "",
        }))
        .unwrap();
        let mut dashboard: Dashboard = inner.into();
        dashboard.set_updated_at();
        dashboard
    }

    async fn put_test(
        db: &DatabaseConnection,
        dashboard: Dashboard,
        mode: PutMode,
    ) -> Result<Dashboard, errors::Error> {
        put_with(db, "org", "f1", None, dashboard, false, mode).await
    }

    fn put_error(result: &Result<Dashboard, errors::Error>) -> Option<&errors::PutDashboardError> {
        match result {
            Err(errors::Error::DbError(errors::DbError::PutDashboard(e))) => Some(e),
            _ => None,
        }
    }

    #[tokio::test]
    async fn concurrent_updates_from_one_version_let_only_one_win() {
        let db = put_test_db().await;
        let created = put_test(&db, put_test_dashboard("v0"), PutMode::Create)
            .await
            .unwrap();
        let base = PutMode::Update {
            expected_updated_at: created.updated_at,
        };
        let mut first = put_test_dashboard("first");
        first.updated_at = created.updated_at + 1;
        let mut second = put_test_dashboard("second");
        second.updated_at = created.updated_at + 2;
        let (a, b) = tokio::join!(put_test(&db, first, base), put_test(&db, second, base));
        assert_eq!(
            [&a, &b].iter().filter(|r| r.is_ok()).count(),
            1,
            "{a:?} {b:?}"
        );
        assert!(
            [put_error(&a), put_error(&b)]
                .iter()
                .any(|e| matches!(e, Some(errors::PutDashboardError::Conflict)))
        );
    }

    #[tokio::test]
    async fn update_of_a_deleted_dashboard_is_not_found_and_not_reinserted() {
        let db = put_test_db().await;
        let created = put_test(&db, put_test_dashboard("v0"), PutMode::Create)
            .await
            .unwrap();
        dashboards::Entity::delete_many().exec(&db).await.unwrap();
        let result = put_test(
            &db,
            put_test_dashboard("edit"),
            PutMode::Update {
                expected_updated_at: created.updated_at,
            },
        )
        .await;
        assert!(
            matches!(
                put_error(&result),
                Some(errors::PutDashboardError::NotFound)
            ),
            "{result:?}"
        );
        assert_eq!(dashboards::Entity::find().count(&db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn an_update_in_the_same_microsecond_still_moves_the_stamp() {
        let db = put_test_db().await;
        let created = put_test(&db, put_test_dashboard("v0"), PutMode::Create)
            .await
            .unwrap();
        let mut edit = put_test_dashboard("edit");
        edit.updated_at = created.updated_at;
        let saved = put_test(
            &db,
            edit,
            PutMode::Update {
                expected_updated_at: created.updated_at,
            },
        )
        .await
        .unwrap();
        assert_eq!(saved.updated_at, created.updated_at + 1);
    }

    #[tokio::test]
    async fn a_row_deleted_before_the_conditional_write_is_not_found() {
        let db = put_test_db().await;
        put_test(&db, put_test_dashboard("v0"), PutMode::Create)
            .await
            .unwrap();
        let row = dashboards::Entity::find().one(&db).await.unwrap().unwrap();
        let expected_updated_at = row.updated_at;
        let pk = row.id.clone();
        dashboards::Entity::delete_many().exec(&db).await.unwrap();
        let mut dash_am = row.into_active_model();
        dash_am.title = Set("edit".to_string());
        let result = update_model(
            &db,
            pk,
            dash_am,
            PutMode::Update {
                expected_updated_at,
            },
        )
        .await;
        assert!(
            matches!(
                result,
                Err(errors::Error::DbError(errors::DbError::PutDashboard(
                    errors::PutDashboardError::NotFound
                )))
            ),
            "{result:?}"
        );
    }

    #[tokio::test]
    async fn list_models_psql() -> Result<(), DbErr> {
        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results([Vec::<dashboards::Model>::new()])
            .into_connection();
        let params = ListDashboardsParams {
            org_id: "orgId".to_owned(),
            folder_id: Some("folderId".to_owned()),
            title_pat: Some("tItLePat".to_owned()),
            page_size_and_idx: Some((100, 2)),
        };
        list_models(&db, params).await?;
        assert_eq!(
            db.into_transaction_log(),
            vec![Transaction::from_sql_and_values(
                DatabaseBackend::Postgres,
                r#"SELECT "dashboards"."id" AS "A_id", "dashboards"."dashboard_id" AS "A_dashboard_id", "dashboards"."folder_id" AS "A_folder_id", "dashboards"."owner" AS "A_owner", "dashboards"."role" AS "A_role", "dashboards"."title" AS "A_title", "dashboards"."description" AS "A_description", "dashboards"."data" AS "A_data", "dashboards"."version" AS "A_version", "dashboards"."created_at" AS "A_created_at", "dashboards"."updated_at" AS "A_updated_at", "folders"."id" AS "B_id", "folders"."org" AS "B_org", "folders"."folder_id" AS "B_folder_id", "folders"."name" AS "B_name", "folders"."description" AS "B_description", "folders"."icon" AS "B_icon", "folders"."type" AS "B_type" FROM "dashboards" LEFT JOIN "folders" ON "dashboards"."folder_id" = "folders"."id" WHERE "folders"."org" = $1 AND "folders"."type" = $2 AND "folders"."folder_id" = $3 AND LOWER("title") LIKE $4 ORDER BY "dashboards"."title" ASC, "folders"."name" ASC LIMIT $5 OFFSET $6"#,
                [
                    "orgId".into(),
                    0i16.into(),
                    "folderId".into(),
                    "%titlepat%".into(),
                    100u64.into(),
                    200u64.into()
                ]
            )]
        );
        Ok(())
    }

    #[tokio::test]
    async fn list_models_sqlite() -> Result<(), DbErr> {
        let db = MockDatabase::new(DatabaseBackend::Sqlite)
            .append_query_results([Vec::<dashboards::Model>::new()])
            .into_connection();
        let params = ListDashboardsParams {
            org_id: "orgId".to_owned(),
            folder_id: Some("folderId".to_owned()),
            title_pat: Some("tItLePat".to_owned()),
            page_size_and_idx: Some((100, 2)),
        };
        list_models(&db, params).await?;
        assert_eq!(
            db.into_transaction_log(),
            vec![Transaction::from_sql_and_values(
                DatabaseBackend::Sqlite,
                r#"SELECT "dashboards"."id" AS "A_id", "dashboards"."dashboard_id" AS "A_dashboard_id", "dashboards"."folder_id" AS "A_folder_id", "dashboards"."owner" AS "A_owner", "dashboards"."role" AS "A_role", "dashboards"."title" AS "A_title", "dashboards"."description" AS "A_description", "dashboards"."data" AS "A_data", "dashboards"."version" AS "A_version", "dashboards"."created_at" AS "A_created_at", "dashboards"."updated_at" AS "A_updated_at", "folders"."id" AS "B_id", "folders"."org" AS "B_org", "folders"."folder_id" AS "B_folder_id", "folders"."name" AS "B_name", "folders"."description" AS "B_description", "folders"."icon" AS "B_icon", "folders"."type" AS "B_type" FROM "dashboards" LEFT JOIN "folders" ON "dashboards"."folder_id" = "folders"."id" WHERE "folders"."org" = ? AND "folders"."type" = ? AND "folders"."folder_id" = ? AND LOWER("title") LIKE ? ORDER BY "dashboards"."title" ASC, "folders"."name" ASC LIMIT ? OFFSET ?"#,
                [
                    "orgId".into(),
                    0i16.into(),
                    "folderId".into(),
                    "%titlepat%".into(),
                    100u64.into(),
                    200u64.into()
                ]
            )]
        );
        Ok(())
    }

    /// One connection, not a pool: two connections to `sqlite::memory:` are two databases.
    async fn report_links_db() -> DatabaseConnection {
        let mut opts = sea_orm::ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = sea_orm::Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = sea_orm::Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(dashboards::Entity),
            schema.create_table_from_entity(reports::Entity),
            schema.create_table_from_entity(report_dashboards::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        folders::ActiveModel {
            id: Set("f".to_string()),
            org: Set("org".to_string()),
            folder_id: Set("default".to_string()),
            name: Set("default".to_string()),
            description: Set(None),
            icon: Set(None),
            r#type: Set(folder_type_into_i16(FolderType::Dashboards)),
        }
        .insert(&db)
        .await
        .unwrap();
        db
    }

    async fn seed_dashboard(db: &DatabaseConnection, id: &str) {
        dashboards::ActiveModel {
            id: Set(id.to_string()),
            dashboard_id: Set(format!("dash-{id}")),
            folder_id: Set("f".to_string()),
            owner: Set("alice".to_string()),
            role: Set(None),
            title: Set(id.to_string()),
            description: Set(None),
            data: Set(serde_json::json!({})),
            version: Set(8),
            created_at: Set(0),
            updated_at: Set(0),
        }
        .insert(db)
        .await
        .unwrap();
    }

    async fn seed_report(db: &DatabaseConnection, id: &str, dashboard_ids: &[&str]) {
        reports::ActiveModel {
            id: Set(id.to_string()),
            org: Set("org".to_string()),
            folder_id: Set("f".to_string()),
            name: Set(id.to_string()),
            title: Set(id.to_string()),
            description: Set(None),
            enabled: Set(true),
            frequency: Set(serde_json::json!({})),
            destinations: Set(serde_json::json!([])),
            message: Set(None),
            timezone: Set("UTC".to_string()),
            tz_offset: Set(0),
            owner: Set(None),
            last_edited_by: Set(None),
            created_at: Set(0),
            updated_at: Set(None),
            start_at: Set(0),
            image_preview: Set(false),
            last_run_at: Set(None),
            last_run_status: Set(None),
            last_run_error: Set(None),
        }
        .insert(db)
        .await
        .unwrap();
        for dashboard_id in dashboard_ids {
            report_dashboards::ActiveModel {
                report_id: Set(id.to_string()),
                dashboard_id: Set((*dashboard_id).to_owned()),
                tab_names: Set(serde_json::json!([])),
                variables: Set(serde_json::json!([])),
                timerange: Set(serde_json::json!({})),
                report_type: Set(0),
                email_attachment_type: Set(0),
                attachment_dimensions: Set(None),
            }
            .insert(db)
            .await
            .unwrap();
        }
    }

    async fn links_of(db: &DatabaseConnection, report_id: &str) -> Vec<String> {
        report_dashboards::Entity::find()
            .filter(report_dashboards::Column::ReportId.eq(report_id))
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|l| l.dashboard_id)
            .collect()
    }

    async fn report_ids(db: &DatabaseConnection) -> Vec<String> {
        let mut ids: Vec<String> = reports::Entity::find()
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        ids.sort();
        ids
    }

    #[tokio::test]
    async fn delete_from_folder_keeps_reports_that_cover_other_dashboards() {
        let db = report_links_db().await;
        seed_dashboard(&db, "x").await;
        seed_dashboard(&db, "y").await;
        seed_report(&db, "both", &["x", "y"]).await;
        seed_report(&db, "only-x", &["x"]).await;
        seed_report(&db, "only-y", &["y"]).await;

        let orphaned = delete_from_folder_with(&db, "org", "default", "dash-x")
            .await
            .unwrap();

        assert_eq!(
            orphaned,
            vec![("only-x".to_string(), "default".to_string())]
        );
        assert_eq!(report_ids(&db).await, vec!["both", "only-y"]);
        assert_eq!(links_of(&db, "both").await, vec!["y"]);
        assert!(links_of(&db, "only-x").await.is_empty());
        assert_eq!(links_of(&db, "only-y").await, vec!["y"]);
        assert!(
            dashboards::Entity::find_by_id("x")
                .one(&db)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn deleting_both_dashboards_of_a_shared_report_deletes_the_report() {
        let db = report_links_db().await;
        seed_dashboard(&db, "x").await;
        seed_dashboard(&db, "y").await;
        seed_report(&db, "both", &["x", "y"]).await;

        let first = delete_from_folder_with(&db, "org", "default", "dash-x")
            .await
            .unwrap();
        let second = delete_from_folder_with(&db, "org", "default", "dash-y")
            .await
            .unwrap();

        assert!(first.is_empty());
        assert_eq!(second, vec![("both".to_string(), "default".to_string())]);
        assert!(report_ids(&db).await.is_empty());
        assert!(links_of(&db, "both").await.is_empty());
    }

    #[tokio::test]
    async fn unlink_reports_reads_the_report_ids_under_row_locks_on_postgres() {
        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results([vec![make_model(8, serde_json::json!({}))]])
            .append_query_results([
                Vec::<std::collections::BTreeMap<String, sea_orm::Value>>::new(),
            ])
            .into_connection();

        assert!(unlink_reports(&db, "id-1").await.unwrap().is_empty());

        let log: Vec<String> = db
            .into_transaction_log()
            .iter()
            .map(|t| format!("{t:?}"))
            .collect();
        assert_eq!(log.len(), 2);
        assert!(log[0].contains(r#"FROM \"dashboards\""#) && log[0].contains("FOR UPDATE"));
        assert!(
            log[1].contains(r#"INNER JOIN \"report_dashboards\""#) && log[1].contains("FOR UPDATE"),
            "{}",
            log[1]
        );
    }

    #[tokio::test]
    async fn delete_from_folder_of_a_missing_dashboard_orphans_nothing() {
        let db = report_links_db().await;
        let orphaned = delete_from_folder_with(&db, "org", "default", "dash-x")
            .await
            .unwrap();
        assert!(orphaned.is_empty());
    }
}
