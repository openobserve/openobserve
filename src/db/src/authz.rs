// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use common::meta::authz::Authz;
#[cfg(feature = "enterprise")]
use o2_openfga::authorizer::{authz::ListObjectsFailure, decision::Unavailable};

#[cfg(feature = "enterprise")]
pub async fn set_ownership(org_id: &str, obj_type: &str, obj: Authz) {
    if o2_openfga::config::get_config().enabled {
        use o2_openfga::authorizer;

        let Some((obj_str, parent_type)) = ofga_object(obj_type, &obj) else {
            return;
        };

        // Default folder is already created for new organizations. This also
        // creates missing tuples for organizations created before folder RBAC.
        if obj_type.eq("folders")
            && authorizer::authz::check_folder_exists(org_id, &obj.obj_id).await
        {
            log::debug!(
                "folder tuples already exists for org: {org_id}; folder: {}",
                obj.obj_id
            );
            return;
        } else if obj.parent_type.eq("folders") {
            authorizer::authz::check_folder_exists(org_id, &obj.parent).await;
        }
        authorizer::authz::set_ownership(org_id, &obj_str, &obj.parent, parent_type).await;
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn set_ownership(_org_id: &str, _obj_type: &str, _obj: Authz) {}

/// The tuples `set_ownership` would write for `obj`, for a caller that batches many objects
/// into one write. The folder existence check of `set_ownership` is not repeated here.
#[cfg(feature = "enterprise")]
pub fn ownership_tuples(
    org_id: &str,
    obj_type: &str,
    obj: &Authz,
) -> Vec<o2_openfga::authorizer::authz::TupleKey> {
    let Some((obj_str, parent_type)) = ofga_object(obj_type, obj) else {
        return vec![];
    };
    o2_openfga::authorizer::authz::ownership_tuples(org_id, &obj_str, &obj.parent, parent_type)
}

#[cfg(feature = "enterprise")]
pub async fn remove_ownership(org_id: &str, obj_type: &str, obj: Authz) {
    if o2_openfga::config::get_config().enabled {
        let Some((obj_str, parent_type)) = ofga_object(obj_type, &obj) else {
            return;
        };
        o2_openfga::authorizer::authz::remove_ownership(org_id, &obj_str, &obj.parent, parent_type)
            .await;
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn remove_ownership(_org_id: &str, _obj_type: &str, _obj: Authz) {}

/// Moves the tuples `orgs` hold on `from` to `to`: ownership and role grants, failing loudly;
/// `every_role` also moves other orgs' grants on a shared default org object.
#[cfg(feature = "enterprise")]
pub async fn rename_object(
    orgs: &[String],
    obj_type: &str,
    from: &str,
    to: &str,
    every_role: bool,
) -> Result<(), anyhow::Error> {
    if !o2_openfga::config::get_config().enabled {
        return Ok(());
    }
    let (Some((old, _)), Some((new, _))) = (
        ofga_object(obj_type, &Authz::new(from)),
        ofga_object(obj_type, &Authz::new(to)),
    ) else {
        return Ok(());
    };
    o2_openfga::authorizer::authz::rename_object(orgs, &old, &new, every_role).await
}

#[cfg(not(feature = "enterprise"))]
pub async fn rename_object(
    _orgs: &[String],
    _obj_type: &str,
    _from: &str,
    _to: &str,
    _every_role: bool,
) -> Result<(), anyhow::Error> {
    Ok(())
}

/// Whether ownership tuples are written and removed at all.
#[cfg(feature = "enterprise")]
pub fn tracks_ownership() -> bool {
    o2_openfga::config::get_config().enabled
}

#[cfg(not(feature = "enterprise"))]
pub fn tracks_ownership() -> bool {
    false
}

#[cfg(feature = "enterprise")]
pub async fn list_objects_for_user(
    org_id: &str,
    user_id: &str,
    permission: &str,
    object_type: &str,
) -> anyhow::Result<Option<Vec<String>>> {
    if !o2_openfga::config::get_config().list_only_permitted {
        return Ok(None);
    }
    list_permitted_objects(org_id, user_id, permission, object_type).await
}

#[cfg(not(feature = "enterprise"))]
pub async fn list_objects_for_user(
    _org_id: &str,
    _user_id: &str,
    _permission: &str,
    _object_type: &str,
) -> anyhow::Result<Option<Vec<String>>> {
    Ok(None)
}

/// [`list_objects_for_user`] whatever `list_only_permitted` says, for lists that carry secrets.
/// An OpenFGA outage stays downcastable to `Unavailable` (see [`outage_of`]); a refusal does not.
#[cfg(feature = "enterprise")]
pub async fn list_permitted_objects(
    org_id: &str,
    user_id: &str,
    permission: &str,
    object_type: &str,
) -> anyhow::Result<Option<Vec<String>>> {
    if crate::user::is_root_user(user_id) || !o2_openfga::config::get_config().enabled {
        return Ok(None);
    }

    let role = crate::user::get(Some(org_id), user_id)
        .await
        .ok()
        .flatten()
        .map(|user| user.role.to_string())
        .unwrap_or_default();
    let objects = o2_openfga::authorizer::authz::try_list_objects(
        user_id,
        permission,
        object_type,
        org_id,
        &role,
    )
    .await
    .map_err(|err| match err {
        ListObjectsFailure::Unavailable(unavailable) => anyhow::Error::new(unavailable),
        ListObjectsFailure::Rejected(_) => anyhow::anyhow!("Unauthorized Access"),
    })?;
    log::debug!(
        "list_permitted_objects for user {user_id} from {org_id} org returns: {objects:#?}"
    );
    Ok(Some(objects))
}

/// The OpenFGA outage a [`list_permitted_objects`] error carries; `None` is a refusal (403).
#[cfg(feature = "enterprise")]
pub fn outage_of(err: &anyhow::Error) -> Option<Unavailable> {
    err.downcast_ref::<Unavailable>().copied()
}

/// Folders of the OpenFGA `folder_type` the user may list, whatever `list_only_permitted` says;
/// `None` is every folder.
#[cfg(feature = "enterprise")]
pub async fn listable_folders(
    org_id: &str,
    user_id: &str,
    folder_type: &str,
) -> anyhow::Result<Option<Vec<String>>> {
    let objects = list_permitted_objects(org_id, user_id, "LIST", folder_type).await?;
    Ok(objects.and_then(|objects| folder_ids(folder_type, org_id, &objects)))
}

/// OpenFGA object and parent type of `obj`; `None` when either type is unmapped.
#[cfg(feature = "enterprise")]
fn ofga_object(obj_type: &str, obj: &Authz) -> Option<(String, &'static str)> {
    use o2_openfga::meta::mapping::OFGA_MODELS;

    // Unmapped types must not panic: ingestion calls this after the schema is saved.
    let Some(model) = OFGA_MODELS.get(obj_type) else {
        log::error!(
            "[OFGA] no model for type {obj_type}, ownership of {} not tracked",
            obj.obj_id
        );
        return None;
    };
    let parent_type = if obj.parent_type.is_empty() {
        ""
    } else if let Some(parent) = OFGA_MODELS.get(obj.parent_type.as_str()) {
        parent.key
    } else {
        log::error!(
            "[OFGA] no model for parent type {}, ownership of {obj_type}:{} not tracked",
            obj.parent_type,
            obj.obj_id
        );
        return None;
    };
    Some((format!("{}:{}", model.key, obj.obj_id), parent_type))
}

/// Folder ids out of `folder_type` grants; `None` when one of them is the org-wide grant.
#[cfg(any(feature = "enterprise", test))]
fn folder_ids(folder_type: &str, org_id: &str, objects: &[String]) -> Option<Vec<String>> {
    if objects.contains(&format!("{folder_type}:_all_{org_id}")) {
        return None;
    }
    let prefix = format!("{folder_type}:");
    Some(
        objects
            .iter()
            .filter_map(|object| object.strip_prefix(&prefix))
            .map(str::to_string)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_folder_ids_are_the_granted_folders_unless_one_is_org_wide() {
        let strings = |values: &[&str]| values.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        let cases: [(&[&str], Option<&[&str]>); 5] = [
            (&["afolder:a", "afolder:b"], Some(&["a", "b"])),
            (&["afolder:a", "afolder:_all_o"], None),
            (&[], Some(&[])),
            (&["afolder:_all_other"], Some(&["_all_other"])),
            (&["synthetic_folder:a", "afolder:b"], Some(&["b"])),
        ];
        for (objects, want) in cases {
            assert_eq!(
                folder_ids("afolder", "o", &strings(objects)),
                want.map(strings),
                "{objects:?}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_only_a_list_outage_is_an_outage() {
        let outage = anyhow::Error::new(Unavailable::Timeout);
        assert_eq!(outage_of(&outage), Some(Unavailable::Timeout));
        assert_eq!(outage_of(&anyhow::anyhow!("Unauthorized Access")), None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_ofga_object_skips_unmapped_types() {
        assert!(ofga_object("no_such_type", &Authz::new("s")).is_none());

        let mut obj = Authz::new("s");
        obj.parent_type = "no_such_type".to_string();
        obj.parent = "p".to_string();
        assert!(ofga_object("logs", &obj).is_none());

        assert_eq!(
            ofga_object("logs", &Authz::new("s")),
            Some(("logs:s".to_string(), ""))
        );
    }
}
