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

pub mod cache;

use config::meta::folder::{Folder, FolderType};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait,
    IntoActiveModel, QueryFilter, QueryOrder, QuerySelect, Set, TryIntoModel,
    sea_query::{Expr, Func},
};
use svix_ksuid::{Ksuid, KsuidLike};

use super::entity::folders::{ActiveModel, Column, Entity, Model};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, FromStrError},
};

/// A folder without its description or icon; `id` is the primary key other tables store.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderRef {
    pub id: String,
    pub org: String,
    pub folder_type: FolderType,
    pub folder_id: String,
    pub name: String,
}

/// `(id, org, type, folder_id, name)`, so no description or icon is read.
type RefRow = (String, String, i16, String, String);

impl From<Model> for Folder {
    fn from(value: Model) -> Self {
        Self {
            folder_id: value.folder_id.to_string(),
            name: value.name,
            description: value.description.unwrap_or_default(),
            icon: value.icon,
        }
    }
}

/// Converts the [FolderType] into its [i16] representation in the database.
pub(crate) fn folder_type_into_i16(folder_type: FolderType) -> i16 {
    match folder_type {
        FolderType::Dashboards => 0,
        FolderType::Alerts => 1,
        FolderType::Reports => 2,
        FolderType::Synthetics => 3,
        FolderType::Workflows => 4,
        FolderType::Prompts => 5,
        FolderType::Downtimes => 6,
        FolderType::Fleets => 7,
    }
}

/// The inverse of [folder_type_into_i16].
pub fn folder_type_from_i16(value: i16) -> Option<FolderType> {
    match value {
        0 => Some(FolderType::Dashboards),
        1 => Some(FolderType::Alerts),
        2 => Some(FolderType::Reports),
        3 => Some(FolderType::Synthetics),
        4 => Some(FolderType::Workflows),
        5 => Some(FolderType::Prompts),
        6 => Some(FolderType::Downtimes),
        7 => Some(FolderType::Fleets),
        _ => None,
    }
}

/// Gets a folder by its ID.
pub async fn get(
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<Option<Folder>, errors::Error> {
    let client = get_orm_client_ro().await;
    let folder = get_model(client, org_id, folder_id, folder_type)
        .await
        .map(|f| f.map(Folder::from))?;
    Ok(folder)
}

/// Gets a folder by its ID.
pub async fn get_by_name(
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
) -> Result<Option<Folder>, errors::Error> {
    let client = get_orm_client_ro().await;
    let folder = get_model_by_name(client, org_id, folder_name, folder_type)
        .await
        .map(|f| f.map(Folder::from))?;
    Ok(folder)
}

/// Whether a folder other than `except_folder_id` has `folder_name` in any letter case.
pub async fn name_taken(
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
    except_folder_id: Option<&str>,
) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;
    name_taken_with(client, org_id, folder_name, folder_type, except_folder_id).await
}

async fn name_taken_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
    except_folder_id: Option<&str>,
) -> Result<bool, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .filter(name_in_any_case(folder_name));
    if let Some(folder_id) = except_folder_id {
        query = query.filter(Column::FolderId.ne(folder_id));
    }
    Ok(query.one(client).await?.is_some())
}

/// The folder named `folder_name` in any letter case, preferring the exact spelling.
pub async fn get_by_name_any_case(
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
) -> Result<Option<Folder>, errors::Error> {
    let client = get_orm_client_ro().await;
    get_by_name_any_case_with(client, org_id, folder_name, folder_type).await
}

async fn get_by_name_any_case_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
) -> Result<Option<Folder>, errors::Error> {
    let models = Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .filter(name_in_any_case(folder_name))
        .order_by_asc(Column::Id)
        .all(client)
        .await?;
    let exact = models.iter().position(|m| m.name == folder_name);
    Ok(exact
        .map(|i| models[i].clone())
        .or_else(|| models.into_iter().next())
        .map(Folder::from))
}

/// Both sides go through the database's `LOWER`, so they fold the same way on every backend.
fn name_in_any_case(folder_name: &str) -> sea_orm::sea_query::SimpleExpr {
    Expr::expr(Func::lower(Expr::col(Column::Name)))
        .eq(Func::lower(Expr::val(folder_name.to_string())))
}

/// Checks if the folder with the given ID exists.
pub async fn exists(
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<bool, errors::Error> {
    let exists = get(org_id, folder_id, folder_type).await?.is_some();
    Ok(exists)
}

/// [`exists`] from the primary, for a check that guards a write.
pub async fn exists_primary(
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(get_model(client, org_id, folder_id, folder_type)
        .await?
        .is_some())
}

/// Lists all dashboard folders of the specified type.
pub async fn list_folders(
    org_id: &str,
    folder_type: FolderType,
) -> Result<Vec<Folder>, errors::Error> {
    let client = get_orm_client_ro().await;
    let folders = list_models(client, org_id, folder_type)
        .await?
        .into_iter()
        .map(Folder::from)
        .collect();
    Ok(folders)
}

/// Creates a new folder or updates an existing folder in the database. Returns
/// the new or updated folder.
pub async fn put(
    org_id: &str,
    id: Option<Ksuid>,
    folder: Folder,
    folder_type: FolderType,
) -> Result<(Ksuid, Folder), errors::Error> {
    let client = get_orm_client_rw().await;

    let model = match get_model(client, org_id, &folder.folder_id, folder_type).await? {
        // If a folder with the given folder_id already exists, get that folder
        // model and use it as the active model so that Sea ORM will update the
        // corresponding DB record when the active model is saved.
        Some(model) => {
            let mut active = model.into_active_model();
            active.name = Set(folder.name);
            active.description = Set(Some(folder.description).filter(|d| !d.is_empty()));
            active.icon = Set(folder.icon.filter(|i| !i.is_empty()));
            let model: Model = active.update(client).await?.try_into_model()?;
            model
        }
        // In no folder with the given folder_id already exists, create a new
        // active record so that Sea ORM will create a new DB record when the
        // active model is saved.
        None => {
            let ksuid = id.unwrap_or_else(|| svix_ksuid::Ksuid::new(None, None));
            let active = ActiveModel {
                id: Set(ksuid.to_string()),
                org: Set(org_id.to_owned()),
                // We should probably generate folder_id here for new folders,
                // rather than depending on caller code to generate it.
                folder_id: Set(folder.folder_id),
                r#type: Set::<i16>(folder_type_into_i16(folder_type)),
                name: Set(folder.name),
                description: Set(Some(folder.description).filter(|d| !d.is_empty())),
                icon: Set(folder.icon.filter(|i| !i.is_empty())),
            };
            let model: Model = active.insert(client).await?.try_into_model()?;
            model
        }
    };

    publish_put(FolderRef {
        id: model.id.clone(),
        org: model.org.clone(),
        folder_type,
        folder_id: model.folder_id.clone(),
        name: model.name.clone(),
    })
    .await;
    Ok((model_ksuid(&model)?, model.into()))
}

/// Creates the folder if `(org, type, folder_id)` is still free, otherwise returns the folder that
/// is already there. The bool reports whether this call is the one that inserted it.
///
/// Callers that auto-create a folder cannot check-then-insert: concurrent requests to a fresh org
/// all see no folder and all insert, and every loser hits the unique index. Losing that race is not
/// an error here, so the insert is attempted first and a failure is only reported when the row is
/// still absent afterwards.
pub async fn get_or_create(
    org_id: &str,
    folder: Folder,
    folder_type: FolderType,
) -> Result<(Ksuid, Folder, bool), errors::Error> {
    let created =
        get_or_create_with(get_orm_client_rw().await, org_id, folder, folder_type).await?;
    if created.2 {
        publish_put(FolderRef {
            id: created.0.to_string(),
            org: org_id.to_string(),
            folder_type,
            folder_id: created.1.folder_id.clone(),
            name: created.1.name.clone(),
        })
        .await;
    }
    Ok(created)
}

/// [`get_or_create`] on a given connection; the caller publishes the change once it commits.
pub async fn get_or_create_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    folder: Folder,
    folder_type: FolderType,
) -> Result<(Ksuid, Folder, bool), errors::Error> {
    let folder_id = folder.folder_id.clone();

    if let Some(model) = get_model(client, org_id, &folder_id, folder_type).await? {
        return Ok((model_ksuid(&model)?, model.into(), false));
    }

    let active = ActiveModel {
        id: Set(Ksuid::new(None, None).to_string()),
        org: Set(org_id.to_owned()),
        folder_id: Set(folder.folder_id),
        r#type: Set::<i16>(folder_type_into_i16(folder_type)),
        name: Set(folder.name),
        description: Set(Some(folder.description).filter(|d| !d.is_empty())),
        icon: Set(folder.icon.filter(|i| !i.is_empty())),
    };

    match active.insert(client).await {
        Ok(model) => {
            let model: Model = model.try_into_model()?;
            Ok((model_ksuid(&model)?, model.into(), true))
        }
        // A concurrent caller may have inserted the same folder between the read above and this
        // write. Re-read before deciding: the row being there now means the folder exists, which is
        // all the caller wanted. Only a still-missing row makes this a real failure.
        Err(e) => match get_model(client, org_id, &folder_id, folder_type).await? {
            Some(model) => Ok((model_ksuid(&model)?, model.into(), false)),
            None => Err(e.into()),
        },
    }
}

/// Deletes a folder with the given `folder_id` surrogate key.
pub async fn delete(
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<(), errors::Error> {
    if delete_with(get_orm_client_rw().await, org_id, folder_id, folder_type).await? {
        publish_delete(org_id, folder_type, folder_id).await;
    }
    Ok(())
}

/// [`delete`] on a given connection; returns whether a row went, and the caller publishes it.
pub async fn delete_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<bool, errors::Error> {
    let deleted = Entity::delete_many()
        .filter(Column::Org.eq(org_id))
        .filter(Column::FolderId.eq(folder_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .exec(conn)
        .await?;
    Ok(deleted.rows_affected > 0)
}

/// Returns the primary-key `id` of the folder identified by its name and type.
///
/// Service-layer code that needs to store a proper FK (consistent with the alerts
/// table, which stores `folders.id` not `folders.folder_id`) should use this instead
/// of the `pub(crate)` `get_model` helper.
pub async fn get_pk_by_name(
    org_id: &str,
    name: &str,
    folder_type: FolderType,
) -> Result<Option<String>, errors::Error> {
    let client = get_orm_client_ro().await;
    Ok(get_model(client, org_id, name, folder_type)
        .await?
        .map(|m| m.id))
}

/// Resolves a public folder ID to the physical `folders.id` within the
/// caller's connection or transaction.
pub async fn get_pk<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<Option<String>, sea_orm::DbErr> {
    Ok(get_model(db, org_id, folder_id, folder_type)
        .await?
        .map(|model| model.id))
}

/// The public `folder_id` of the folder with primary key `pk`. A cache miss reads the database
/// but never fills the cache, so a stale read cannot bring back a deleted folder.
pub async fn get_name_by_pk(pk: &str) -> Result<Option<String>, errors::Error> {
    if let Some(folder) = cache::get_by_pk(pk) {
        return Ok(Some(folder.folder_id));
    }
    let client = get_orm_client_ro().await;
    Ok(Entity::find_by_id(pk)
        .one(client)
        .await?
        .map(|m| m.folder_id))
}
/// Resolves a physical folder primary key to its public folder ID through the
/// caller's connection or transaction.
pub async fn get_public_id_by_pk<C: ConnectionTrait>(
    db: &C,
    pk: &str,
) -> Result<Option<String>, sea_orm::DbErr> {
    Ok(Entity::find_by_id(pk)
        .one(db)
        .await?
        .map(|model| model.folder_id))
}

/// Maps each primary-key `id` to its public `folder_id`; unknown keys are absent.
pub async fn get_public_ids_by_pks<C: ConnectionTrait>(
    db: &C,
    pks: &[String],
) -> Result<std::collections::HashMap<String, String>, sea_orm::DbErr> {
    if pks.is_empty() {
        return Ok(Default::default());
    }
    Ok(Entity::find()
        .filter(Column::Id.is_in(pks))
        .all(db)
        .await?
        .into_iter()
        .map(|model| (model.id, model.folder_id))
        .collect())
}

/// Primary keys of the `folder_type` folders with these public ids; unknown ids are skipped.
pub async fn get_pks_by_names<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_ids: &[String],
    folder_type: FolderType,
) -> Result<Vec<String>, sea_orm::DbErr> {
    if folder_ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .filter(Column::FolderId.is_in(folder_ids))
        .all(db)
        .await?
        .into_iter()
        .map(|model| model.id)
        .collect())
}

/// `(folder_id, name)` of the folder with primary key `pk`; a miss reads but never fills the cache.
pub async fn get_name_and_display_name_by_pk(
    pk: &str,
) -> Result<Option<(String, String)>, errors::Error> {
    if let Some(folder) = cache::get_by_pk(pk) {
        return Ok(Some((folder.folder_id, folder.name)));
    }
    let client = get_orm_client_ro().await;
    Ok(Entity::find_by_id(pk)
        .one(client)
        .await?
        .map(|m| (m.folder_id, m.name)))
}

/// Gets a folder ORM entity by its `folder_id`.
pub async fn get_model<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_id: &str,
    folder_type: FolderType,
) -> Result<Option<Model>, sea_orm::DbErr> {
    Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::FolderId.eq(folder_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .one(db)
        .await
}

/// Gets a folder ORM entity by its `folder_id`.
pub(crate) async fn get_model_by_name<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_name: &str,
    folder_type: FolderType,
) -> Result<Option<Model>, sea_orm::DbErr> {
    Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Name.eq(folder_name))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .one(db)
        .await
}

/// Parses the primary-key `id` column as a Ksuid.
fn model_ksuid(model: &Model) -> Result<Ksuid, errors::Error> {
    Ksuid::from_base62(&model.id).map_err(|_| {
        FromStrError {
            value: model.id.clone(),
            ty: "svix_ksuid::Ksuid".to_owned(),
        }
        .into()
    })
}

/// Lists all folder ORM models with the specified type.
async fn list_models(
    db: &DatabaseConnection,
    org_id: &str,
    folder_type: FolderType,
) -> Result<Vec<Model>, sea_orm::DbErr> {
    Entity::find()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .order_by(Column::Id, sea_orm::Order::Asc)
        .all(db)
        .await
}

/// Every folder of every org and type, read from the primary for the cache load.
async fn list_refs_primary() -> Result<Vec<FolderRef>, errors::Error> {
    Ok(list_refs_with(get_orm_client_rw().await).await?)
}

/// One folder's [`FolderRef`], read from the primary for a put event.
async fn get_ref_primary(
    org_id: &str,
    folder_type: FolderType,
    folder_id: &str,
) -> Result<Option<FolderRef>, errors::Error> {
    Ok(get_ref_with(get_orm_client_rw().await, org_id, folder_type, folder_id).await?)
}

async fn list_refs_with<C: ConnectionTrait>(db: &C) -> Result<Vec<FolderRef>, sea_orm::DbErr> {
    let rows: Vec<RefRow> = refs_select().into_tuple().all(db).await?;
    Ok(rows.into_iter().filter_map(into_ref).collect())
}

async fn get_ref_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    folder_type: FolderType,
    folder_id: &str,
) -> Result<Option<FolderRef>, sea_orm::DbErr> {
    let row: Option<RefRow> = refs_select()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Type.eq(folder_type_into_i16(folder_type)))
        .filter(Column::FolderId.eq(folder_id))
        .into_tuple()
        .one(db)
        .await?;
    Ok(row.and_then(into_ref))
}

fn refs_select() -> sea_orm::Select<Entity> {
    Entity::find().select_only().columns([
        Column::Id,
        Column::Org,
        Column::Type,
        Column::FolderId,
        Column::Name,
    ])
}

/// A row of a type no [`FolderType`] maps is skipped: no lookup can name its type.
fn into_ref((id, org, folder_type, folder_id, name): RefRow) -> Option<FolderRef> {
    Some(FolderRef {
        id,
        org,
        folder_type: folder_type_from_i16(folder_type)?,
        folder_id,
        name,
    })
}

/// Sent after the write is durable; a failure is logged because the folder already changed.
/// Cached first: the event's re-read of the primary must land last, in case a delete raced.
async fn publish_put(folder: FolderRef) {
    let (org_id, folder_type, folder_id) = (
        folder.org.clone(),
        folder.folder_type,
        folder.folder_id.clone(),
    );
    cache::upsert(folder);
    if let Err(e) =
        crate::coordinator::folders::emit_put_event(&org_id, folder_type, &folder_id).await
    {
        log::error!("[FOLDERS] put event failed for {org_id}/{folder_id}: {e}");
    }
}

async fn publish_delete(org_id: &str, folder_type: FolderType, folder_id: &str) {
    if let Err(e) =
        crate::coordinator::folders::emit_delete_event(org_id, folder_type, folder_id).await
    {
        log::error!("[FOLDERS] delete event failed for {org_id}/{folder_id}: {e}");
    }
}

/// Deletes all folders of the org and returns each one's `(folder_id, type)`.
pub async fn delete_by_org(org_id: &str) -> Result<Vec<(String, i16)>, errors::Error> {
    let client = get_orm_client_rw().await;
    // Events go first: a failed one leaves the rows, so the teardown retry finds them again.
    let listed: Vec<(String, i16)> = Entity::find()
        .select_only()
        .column(Column::FolderId)
        .column(Column::Type)
        .filter(Column::Org.eq(org_id))
        .into_tuple()
        .all(client)
        .await?;
    for (folder_id, kind) in &listed {
        if let Some(folder_type) = folder_type_from_i16(*kind) {
            crate::coordinator::folders::emit_delete_event(org_id, folder_type, folder_id).await?;
        }
    }
    let delete = Entity::delete_many().filter(Column::Org.eq(org_id));
    let deleted: Vec<(String, i16)> =
        super::delete_returning(client, delete, &[Column::FolderId, Column::Type]).await?;
    for (folder_id, kind) in &deleted {
        if let Some(folder_type) = folder_type_from_i16(*kind) {
            publish_delete(org_id, folder_type, folder_id).await;
        }
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two orgs' folders and a row whose type no [`FolderType`] maps.
    async fn refs_test_db() -> DatabaseConnection {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = sea_orm::Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&table)).await.unwrap();
        for (id, org, folder_type, folder_id) in [
            ("pk1", "org", 1, "ops"),
            ("pk2", "org", 0, "ops"),
            ("pk3", "other", 1, "ops"),
            ("pk4", "org", 99, "future"),
        ] {
            ActiveModel {
                id: Set(id.to_string()),
                org: Set(org.to_string()),
                folder_id: Set(folder_id.to_string()),
                name: Set(format!("Name {id}")),
                description: Set(Some("not read".to_string())),
                icon: Set(None),
                r#type: Set(folder_type),
            }
            .insert(&db)
            .await
            .unwrap();
        }
        db
    }

    fn folder_ref(id: &str, org: &str, folder_type: FolderType) -> FolderRef {
        FolderRef {
            id: id.to_string(),
            org: org.to_string(),
            folder_type,
            folder_id: "ops".to_string(),
            name: format!("Name {id}"),
        }
    }

    #[tokio::test]
    async fn list_refs_reads_every_org_and_type_and_skips_unknown_types() {
        let db = refs_test_db().await;
        let mut refs = list_refs_with(&db).await.unwrap();
        refs.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(
            refs,
            [
                folder_ref("pk1", "org", FolderType::Alerts),
                folder_ref("pk2", "org", FolderType::Dashboards),
                folder_ref("pk3", "other", FolderType::Alerts),
            ]
        );
    }

    #[tokio::test]
    async fn get_ref_finds_only_the_named_org_and_type() {
        let db = refs_test_db().await;
        let get = |org: &'static str, folder_type| get_ref_with(&db, org, folder_type, "ops");
        assert_eq!(
            get("org", FolderType::Dashboards).await.unwrap(),
            Some(folder_ref("pk2", "org", FolderType::Dashboards))
        );
        assert_eq!(get("other", FolderType::Dashboards).await.unwrap(), None);
        assert_eq!(get("org", FolderType::Reports).await.unwrap(), None);
    }

    #[tokio::test]
    async fn name_taken_ignores_letter_case_and_the_folder_itself() {
        let db = refs_test_db().await;
        let taken = |org: &'static str, name: &'static str, folder_type, except| {
            name_taken_with(&db, org, name, folder_type, except)
        };
        assert!(
            taken("org", "name PK1", FolderType::Alerts, None)
                .await
                .unwrap()
        );
        assert!(
            taken("org", "Name pk1", FolderType::Alerts, None)
                .await
                .unwrap()
        );
        assert!(
            !taken("org", "Name pk1", FolderType::Alerts, Some("ops"))
                .await
                .unwrap()
        );
        assert!(
            !taken("org", "Name pk1x", FolderType::Alerts, None)
                .await
                .unwrap()
        );
        assert!(
            !taken("org", "NAME PK1", FolderType::Reports, None)
                .await
                .unwrap()
        );
        assert!(
            !taken("nobody", "NAME PK1", FolderType::Alerts, None)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn get_by_name_any_case_finds_a_case_variant() {
        let db = refs_test_db().await;
        let found = get_by_name_any_case_with(&db, "org", "NAME PK2", FolderType::Dashboards)
            .await
            .unwrap()
            .map(|folder| folder.name);
        assert_eq!(found.as_deref(), Some("Name pk2"));
        let missing = get_by_name_any_case_with(&db, "org", "Name pk2", FolderType::Alerts).await;
        assert_eq!(missing.unwrap(), None);
    }

    #[test]
    fn test_folder_type_into_i16() {
        assert_eq!(folder_type_into_i16(FolderType::Dashboards), 0);
        assert_eq!(folder_type_into_i16(FolderType::Alerts), 1);
        assert_eq!(folder_type_into_i16(FolderType::Reports), 2);
        assert_eq!(folder_type_into_i16(FolderType::Prompts), 5);
        assert_eq!(folder_type_into_i16(FolderType::Downtimes), 6);
        assert_eq!(folder_type_into_i16(FolderType::Fleets), 7);
    }

    #[test]
    fn every_folder_type_round_trips_through_its_stored_number() {
        for folder_type in [
            FolderType::Dashboards,
            FolderType::Alerts,
            FolderType::Reports,
            FolderType::Synthetics,
            FolderType::Workflows,
            FolderType::Prompts,
            FolderType::Downtimes,
            FolderType::Fleets,
        ] {
            let n = folder_type_into_i16(folder_type);
            assert_eq!(folder_type_from_i16(n), Some(folder_type));
        }
        assert_eq!(folder_type_from_i16(8), None);
    }

    #[test]
    fn test_folder_from_model_with_description() {
        let model = Model {
            id: "folder-1".to_string(),
            org: "myorg".to_string(),
            folder_id: "fid-1".to_string(),
            name: "Alerts".to_string(),
            description: Some("My alert folder".to_string()),
            icon: Some("🚀".to_string()),
            r#type: 1,
        };
        let folder = Folder::from(model);
        assert_eq!(folder.folder_id, "fid-1");
        assert_eq!(folder.name, "Alerts");
        assert_eq!(folder.description, "My alert folder");
    }

    #[test]
    fn test_folder_from_model_no_description() {
        let model = Model {
            id: "folder-2".to_string(),
            org: "myorg".to_string(),
            folder_id: "fid-2".to_string(),
            name: "Dashboards".to_string(),
            description: None,
            icon: None,
            r#type: 0,
        };
        let folder = Folder::from(model);
        assert_eq!(folder.folder_id, "fid-2");
        assert_eq!(folder.description, "");
    }
}
