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

import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { Resource } from "@/ts/interfaces";
import { useRoleJsonView } from "@/composables/iam/useRoleJsonView";

const ORG = "default";
const CIPHER_ALL = `cipher_keys:_all_${ORG}:AllowAll`;
const CIPHER_LIST = `cipher_keys:_all_${ORG}:AllowList`;
const PIPELINE_ALL = `pipeline:_all_${ORG}:AllowAll`;

const toJson = (hashes: string[]) =>
  JSON.stringify(
    hashes.map((hash) => {
      const [resource, entity, permission] = hash.split(":");
      return { object: `${resource}:${entity}`, permission };
    }),
  );

// `/resources` omits cipher_keys while the feature is off, so the mapper has no row for it.
function setup(saved: string[], edited: string[]) {
  const selectedPermissionsHash = ref(new Set(saved));
  const pipelineRow = { permission: { AllowAll: { value: false } } } as unknown as Resource;
  const resourceMapper = ref<{ [key: string]: Resource }>({ pipeline: pipelineRow });
  const updatePermissionMappings = vi.fn((hash: string) => {
    const held = selectedPermissionsHash.value;
    if (held.has(hash)) held.delete(hash);
    else held.add(hash);
  });
  const view = useRoleJsonView({
    permissionsUiType: ref("json"),
    permissionsJsonValue: ref(toJson(edited)),
    permissionJsonEditorRef: ref(null),
    selectedPermissionsHash,
    resourceMapper,
    updatePermissionMappings,
    updateEntityPermission: vi.fn(),
    updateRolePermissions: vi.fn(async () => undefined),
    getPermissionHash: (resource, permission, entity) => `${resource}:${entity}:${permission}`,
    getOrgId: () => ORG,
  });
  return { view, selectedPermissionsHash, updatePermissionMappings, pipelineRow };
}

describe("useRoleJsonView - grants on a resource the org has no row for", () => {
  it("replaces a saved cipher grant with another action without throwing", () => {
    const ctx = setup([CIPHER_ALL], [CIPHER_LIST]);
    expect(() => ctx.view.updateJsonInTable()).not.toThrow();
    expect(ctx.updatePermissionMappings).toHaveBeenCalledWith(CIPHER_LIST);
    expect(ctx.updatePermissionMappings).toHaveBeenCalledWith(CIPHER_ALL);
    expect([...ctx.selectedPermissionsHash.value]).toEqual([CIPHER_LIST]);
  });

  it("removes a saved cipher grant the JSON dropped without throwing", async () => {
    const ctx = setup([CIPHER_ALL], []);
    expect(() => ctx.view.updateJsonInTable()).not.toThrow();
    await Promise.resolve();
    expect(ctx.updatePermissionMappings).toHaveBeenCalledWith(CIPHER_ALL);
    expect(ctx.selectedPermissionsHash.value.size).toBe(0);
  });

  it("keeps an untouched cipher grant when an unrelated grant is added", () => {
    const ctx = setup([CIPHER_ALL], [CIPHER_ALL, PIPELINE_ALL]);
    expect(() => ctx.view.updateJsonInTable()).not.toThrow();
    expect(ctx.updatePermissionMappings).toHaveBeenCalledTimes(1);
    expect(ctx.updatePermissionMappings).toHaveBeenCalledWith(PIPELINE_ALL);
    expect(ctx.selectedPermissionsHash.value.has(CIPHER_ALL)).toBe(true);
    expect((ctx.pipelineRow.permission as any).AllowAll.value).toBe(true);
  });
});
