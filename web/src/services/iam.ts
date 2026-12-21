import http from "./http";
import analytics from "./product_analytics";

// ----------- Groups -------------
export const getGroups = (org_identifier: string) => {
  const url = `/api/${org_identifier}/groups`;
  return http().get(url);
};

export const getGroup = (group_name: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/groups/${group_name}`;
  return http().get(url);
};

export const deleteGroup = (group_name: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/groups/${group_name}`;
  return http().delete(url);
};

export const bulkDeleteGroups = (org_identifier: string, data: any) => {
  const url = `/api/${org_identifier}/groups/bulk`;
  return http().delete(url, { data });
};

export const createGroup = (group_name: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/groups`;
  return http({})
    .post(url, {
      name: group_name,
      users: [],
      roles: [],
    })
    .then((res) => {
      analytics.track("user_group_created");
      return res;
    });
};

export const updateGroup = (group: {
  group_name: string;
  org_identifier: string;
  payload: {
    add_roles: string[];
    remove_roles: string[];
    add_users: string[];
    remove_users: string[];
  };
}) => {
  const url = `/api/${group.org_identifier}/groups/${group.group_name}`;
  return http().put(url, group.payload);
};

// ----------- Roles -------------

export const getRoles = (org_identifier: string, options?: { targetOrg?: string }) => {
  const query = options?.targetOrg ? `?target_org=${encodeURIComponent(options.targetOrg)}` : "";
  const url = `/api/${org_identifier}/roles${query}`;
  return http().get<string[]>(url, {
    rememberForbidden: `${org_identifier}/roles${query}`,
  });
};

export const getRole = (role_id: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/roles/${role_id}`;
  return http().get(url);
};

export const deleteRole = (role_id: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/roles/${role_id}`;
  return http().delete(url);
};

export const bulkDeleteRoles = (org_identifier: string, data: any) => {
  const url = `/api/${org_identifier}/roles/bulk`;
  return http().delete(url, { data });
};

export const createRole = (role_id: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/roles`;
  return http({}).post(url, {
    role: role_id,
  });
};

export const updateRole = (role: { role_id: string; org_identifier: string; payload: any }) => {
  const url = `/api/${role.org_identifier}/roles/${role.role_id}`;
  return http().put(url, role.payload);
};

export const getResources = (org_identifier: string) => {
  const url = `/api/${org_identifier}/resources`;
  return http().get(url);
};

export const getRoleUsers = (role_name: string, org_identifier: string) => {
  const url = `/api/${org_identifier}/roles/${role_name}/users`;
  return http().get(url);
};

// ----------- Permissions -------------

export const getResourcePermission = ({
  role_name,
  org_identifier,
  resource,
}: {
  role_name: string;
  org_identifier: string;
  resource: string;
}) => {
  const url = `/api/${org_identifier}/roles/${role_name}/permissions/${resource}`;
  return http().get(url);
};

export const getAllRolePermissions = ({
  role_name,
  org_identifier,
}: {
  role_name: string;
  org_identifier: string;
}) => {
  const url = `/api/${org_identifier}/roles/${role_name}/permissions`;
  return http().get(url);
};
