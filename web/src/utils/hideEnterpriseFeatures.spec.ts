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

import { beforeEach, describe, expect, it, vi } from "vitest";

const load = async () => {
  vi.resetModules();
  return import("./hideEnterpriseFeatures");
};

describe("useHideEnterpriseFeatures", () => {
  beforeEach(() => localStorage.clear());

  it("starts visible when nothing is stored", async () => {
    const { useHideEnterpriseFeatures } = await load();
    expect(useHideEnterpriseFeatures().hidden.value).toBe(false);
  });

  it("reads the stored choice at startup", async () => {
    localStorage.setItem("o2_hide_enterprise_features", "true");
    const { useHideEnterpriseFeatures } = await load();
    expect(useHideEnterpriseFeatures().hidden.value).toBe(true);
  });

  it("persists the choice and clears the key when turned off", async () => {
    const { useHideEnterpriseFeatures } = await load();
    const { hidden, setHidden } = useHideEnterpriseFeatures();
    setHidden(true);
    expect(hidden.value).toBe(true);
    expect(localStorage.getItem("o2_hide_enterprise_features")).toBe("true");
    setHidden(false);
    expect(hidden.value).toBe(false);
    expect(localStorage.getItem("o2_hide_enterprise_features")).toBeNull();
  });

  it("keeps the choice for the session when storage throws", async () => {
    const { useHideEnterpriseFeatures } = await load();
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { hidden, setHidden } = useHideEnterpriseFeatures();
    setHidden(true);
    expect(hidden.value).toBe(true);
    spy.mockRestore();
  });

  it("follows a change made in another tab", async () => {
    const { useHideEnterpriseFeatures } = await load();
    const { hidden } = useHideEnterpriseFeatures();
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "o2_hide_enterprise_features",
        newValue: "true",
        storageArea: localStorage,
      }),
    );
    expect(hidden.value).toBe(true);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "o2_hide_enterprise_features",
        newValue: null,
        storageArea: localStorage,
      }),
    );
    expect(hidden.value).toBe(false);
  });

  it("resets when another tab clears all storage", async () => {
    localStorage.setItem("o2_hide_enterprise_features", "true");
    const { useHideEnterpriseFeatures } = await load();
    const { hidden } = useHideEnterpriseFeatures();
    window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage }));
    expect(hidden.value).toBe(false);
  });

  it("ignores a sessionStorage clear", async () => {
    localStorage.setItem("o2_hide_enterprise_features", "true");
    const { useHideEnterpriseFeatures } = await load();
    const { hidden } = useHideEnterpriseFeatures();
    window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: sessionStorage }));
    expect(hidden.value).toBe(true);
  });

  it("ignores storage events for other keys", async () => {
    const { useHideEnterpriseFeatures } = await load();
    const { hidden } = useHideEnterpriseFeatures();
    window.dispatchEvent(
      new StorageEvent("storage", { key: "other", newValue: "true", storageArea: localStorage }),
    );
    expect(hidden.value).toBe(false);
  });
});
