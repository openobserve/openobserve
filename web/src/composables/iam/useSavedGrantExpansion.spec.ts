// Copyright 2026 OpenObserve Inc.

import { describe, expect, it, vi } from "vitest";

import type { Permission, Resource } from "@/ts/interfaces";

import { useSavedGrantExpansion } from "./useSavedGrantExpansion";

const folder = (name: string) => ({ name, entities: [] as any[] });

const setup = (resource: string, folderResource: string) => {
  const folders = {
    resourceName: folderResource,
    entities: [folder("f1"), folder("f2"), folder("f3")],
  };
  const tree: Record<string, any> = {
    [folderResource]: folders,
    [resource]: { resourceName: resource, parent: folderResource, entities: [] },
  };
  const pending: Array<() => void> = [];
  const getResourceEntities = vi.fn((row: any) =>
    row === folders
      ? Promise.resolve(true)
      : new Promise((resolve) => pending.push(() => resolve(1))),
  );
  const { updateRolePermissions } = useSavedGrantExpansion({
    permissionsState: { permissions: [] as Resource[] },
    decodePermission: (object) => {
      const [name, entity] = object.split(":");
      return { resource: name, entity };
    },
    getResourceByName: (_resources, name) => tree[name],
    getResourceEntities,
    getOrgId: () => "org",
  });
  const grants = [{ object: `${resource}:id-1`, permission: "AllowGet" }] as Permission[];
  return { folders, pending, getResourceEntities, done: updateRolePermissions(grants) };
};

describe("useSavedGrantExpansion", () => {
  it.each([
    ["synthetics", "synthetic_folder"],
    ["downtime", "downtime_folder"],
    ["prompt", "pfolder"],
  ])("loads every %s folder at once and waits for all of them", async (resource, parent) => {
    const { folders, pending, getResourceEntities, done } = setup(resource, parent);
    const finished = vi.fn();
    void done.then(finished);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    for (const row of folders.entities) expect(getResourceEntities).toHaveBeenCalledWith(row);

    pending[0]();
    pending[1]();
    await new Promise((resolve) => setTimeout(resolve));
    expect(finished).not.toHaveBeenCalled();
    pending[2]();
    await done;
    expect(finished).toHaveBeenCalledTimes(1);
  });
});
