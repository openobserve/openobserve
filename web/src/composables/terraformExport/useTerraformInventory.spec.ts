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

import { defineComponent, h, ref } from "vue";
import { QueryObserver } from "@tanstack/vue-query";
import { queryClient } from "@/composables/query/queryClient";
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import * as dependencies from "@/utils/terraformExport/dependencies";
import { RESOURCE_TYPES, type ResourceTypeDef } from "@/utils/terraformExport/resourceTypes";
import { useTerraformInventory } from "./useTerraformInventory";

vi.mock("@/utils/terraformExport/dependencies", { spy: true });

const real = (type: string) => RESOURCE_TYPES.find((d) => d.type === type)!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function withInventory(types: ResourceTypeDef[]) {
  let api!: ReturnType<typeof useTerraformInventory>;
  const wrapper = mount(
    defineComponent({
      setup() {
        api = useTerraformInventory(ref("default"), () => ({}), types);
        return () => h("div");
      },
    }),
  );
  return { api: () => api, wrapper };
}

describe("useTerraformInventory", () => {
  it("drops a listing that finishes after the org switched", async () => {
    const firstList = deferred<any[]>();
    let counts = 0;
    const stream: ResourceTypeDef = {
      ...real("stream"),
      count: async () => (++counts === 1 ? 5 : 2),
      list: vi.fn(() => firstList.promise),
    };
    const { api } = withInventory([stream]);
    await api().load();
    api().setSelected([stream], true);
    await flushPromises();
    // The page clears the selection and reloads on an org switch.
    api().reset();
    await api().load();
    firstList.resolve([{ name: "old_org_stream", stream_type: "logs" }]);
    await flushPromises();
    expect(api().states.stream).toEqual({ status: "ready", count: 2, items: null });
  });

  it("stops reading a type's objects once it is deselected", async () => {
    const gates = Array.from({ length: 10 }, () => deferred<unknown>());
    let started = 0;
    const role: ResourceTypeDef = {
      ...real("role"),
      list: async () => Array.from({ length: 10 }, (_, i) => `r${i}`),
      detail: vi.fn(() => gates[started++].promise),
    };
    const { api } = withInventory([role]);
    await api().load();
    api().setSelected([role], true);
    await flushPromises();
    expect(started).toBe(4);
    api().setSelected([role], false);
    for (const gate of gates.slice(0, 4)) gate.resolve({ name: "x" });
    await flushPromises();
    expect(started).toBe(4);
    expect(api().details.role).toBeUndefined();
  });

  it("reads only the picked objects of a type", async () => {
    const role: ResourceTypeDef = {
      ...real("role"),
      list: async () => ["a", "b", "c"],
      detail: vi.fn(async (_ctx, item) => ({ name: item.id, permissions: [], users: [] })),
    };
    const { api } = withInventory([role]);
    await api().load();
    await api().expand(role);
    api().setObjects(role, ["b"], true);
    await flushPromises();
    expect(vi.mocked(role.detail!).mock.calls.map(([, item]) => item.id)).toEqual(["b"]);
    expect(api().pickState("role")).toEqual({ picked: 1, state: "indeterminate" });
    const detail = api().details.value.role;
    expect(detail.status === "ready" && [...detail.objects.keys()]).toEqual(["b"]);
  });

  it("adds what picked objects reference only while dependencies are on", async () => {
    const alert: ResourceTypeDef = {
      ...real("alert"),
      list: async () => [
        { alert_id: "a1", name: "A", folder_id: "default", alert_type: "scheduled" },
      ],
      detail: async () => ({
        name: "A",
        destinations: ["slack"],
        template: "tpl",
        folder_id: "default",
      }),
    };
    const destination: ResourceTypeDef = {
      ...real("alert_destination"),
      list: async () => [
        { name: "slack", type: "http", template: "tpl" },
        { name: "other", type: "http" },
      ],
    };
    const template: ResourceTypeDef = {
      ...real("alert_template"),
      list: async () => [{ name: "tpl", body: "x" }],
    };
    const { api } = withInventory([alert, destination, template]);
    await api().load();
    await api().setSelected([alert], true);
    await flushPromises();
    const required = () =>
      Object.fromEntries([...api().required.value].map(([type, ids]) => [type, [...ids]]));
    expect(required()).toEqual({
      alert: ["a1"],
      alert_destination: ["slack"],
      alert_template: ["tpl"],
    });
    api().includeDependencies.value = false;
    await flushPromises();
    expect(required()).toEqual({ alert: ["a1"] });
  });

  it.each([3000, 6000])(
    "selects all %i alerts with their shared destination in linear work",
    async (n) => {
      const alert: ResourceTypeDef = {
        ...real("alert"),
        list: async () =>
          Array.from({ length: n }, (_, i) => ({
            alert_id: `a${i}`,
            name: `A${i}`,
            folder_id: "default",
            alert_type: "scheduled",
          })),
        detail: vi.fn(async (_ctx, item) => ({ name: item.name, destinations: ["slack"] })),
      };
      const destination: ResourceTypeDef = {
        ...real("alert_destination"),
        list: async () => [{ name: "slack", type: "http" }],
      };
      const { api } = withInventory([alert, destination]);
      await api().load();
      vi.mocked(dependencies.dependenciesOf).mockClear();
      const begin = performance.now();
      await api().setSelected([alert], true);
      await vi.waitFor(() => expect(api().details.value.alert?.status).toBe("ready"), {
        timeout: 20000,
      });
      const elapsed = performance.now() - begin;
      // One read and one dependency walk per object: no object is read or walked twice.
      expect(alert.detail).toHaveBeenCalledTimes(n);
      expect(vi.mocked(dependencies.dependenciesOf).mock.calls.length).toBeLessThanOrEqual(n + 1);
      expect([...api().required.value.get("alert_destination")!]).toEqual(["slack"]);
      console.log(`select-all ${n}: ${elapsed.toFixed(0)} ms`);
      // The cubic scheduler took 15.7 s and 134 s here in the reviewer's replay.
      expect(elapsed).toBeLessThan(n === 3000 ? 3000 : 6000);
    },
    30000,
  );

  it("keeps a tick made while the type is still being listed when the row is expanded", async () => {
    const list = deferred<any[]>();
    const stream: ResourceTypeDef = {
      ...real("stream"),
      count: async () => 2,
      list: vi.fn(() => list.promise),
    };
    const { api } = withInventory([stream]);
    await api().load();
    const ticking = api().setSelected([stream], true);
    const expanding = api().expand(stream);
    list.resolve([
      { name: "a", stream_type: "logs" },
      { name: "b", stream_type: "logs" },
    ]);
    await Promise.all([ticking, expanding]);
    await flushPromises();
    expect(stream.list).toHaveBeenCalledTimes(1);
    expect(api().pickState("stream")).toEqual({ picked: 2, state: true });
  });

  it("reports a failed listing of an expanded type that has no picks", async () => {
    const stream: ResourceTypeDef = {
      ...real("stream"),
      count: async () => 2,
      list: async () => {
        throw new Error("boom");
      },
    };
    const { api } = withInventory([stream]);
    await api().load();
    await api().expand(stream);
    expect(api().details.value.stream).toEqual({ status: "error", message: "boom" });
  });

  it("cancels its own pending queries on leave but not ones another view observes", async () => {
    const gate = deferred<unknown>();
    const role: ResourceTypeDef = {
      ...real("role"),
      list: async () => ["shared", "own"],
      detail: (ctx, item) =>
        ctx.fetchQuery({ queryKey: ["tf-test", item.id], queryFn: () => gate.promise }),
    };
    const { api, wrapper } = withInventory([role]);
    await api().load();
    const observer = new QueryObserver(queryClient as any, {
      queryKey: ["tf-test", "shared"],
      queryFn: () => gate.promise,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await api().setSelected([role], true);
    await flushPromises();
    const status = (id: string) =>
      queryClient.getQueryCache().find({ queryKey: ["tf-test", id], exact: true })?.state
        .fetchStatus;
    expect([status("shared"), status("own")]).toEqual(["fetching", "fetching"]);
    wrapper.unmount();
    await flushPromises();
    expect([status("shared"), status("own")]).toEqual(["fetching", "idle"]);
    unsubscribe();
    gate.resolve({ name: "x" });
  });

  it("keeps a completed type's details stable while another type is read", async () => {
    const alert: ResourceTypeDef = {
      ...real("alert"),
      list: async () =>
        Array.from({ length: 300 }, (_, i) => ({
          alert_id: `a${i}`,
          name: `A${i}`,
          folder_id: "default",
          alert_type: "scheduled",
        })),
      detail: async (_ctx, item) => ({ name: item.name }),
    };
    const gates = Array.from({ length: 50 }, () => deferred<unknown>());
    let next = 0;
    const role: ResourceTypeDef = {
      ...real("role"),
      list: async () => Array.from({ length: 50 }, (_, i) => `r${i}`),
      detail: () => gates[next++].promise,
    };
    const { api } = withInventory([alert, role]);
    await api().load();
    await api().setSelected([alert], true);
    await vi.waitFor(() => expect(api().details.value.alert?.status).toBe("ready"));
    await api().setSelected([role], true);
    await flushPromises();
    // Selecting the role is a user action and rebuilds the export once; reads after it must not.
    const first = api().details.value.alert;
    for (let i = 0; i < 50; i++) {
      await vi.waitFor(() => expect(next).toBeGreaterThan(i));
      gates[i].resolve({ name: `r${i}`, permissions: [], users: [] });
      await flushPromises();
      // The alert entry is the same object after every role read, so its files are not rebuilt.
      expect(api().details.value.alert).toBe(first);
    }
    expect(api().details.value.role?.status).toBe("ready");
  });

  it("keeps a count-only type's picks when a second refresh cuts off the relisting", async () => {
    const lists: ReturnType<typeof deferred<any[]>>[] = [];
    const stream: ResourceTypeDef = {
      ...real("stream"),
      count: async () => 1,
      list: vi.fn(() => {
        const d = deferred<any[]>();
        lists.push(d);
        return d.promise;
      }),
    };
    const { api } = withInventory([stream]);
    await api().load();
    const ticking = api().setSelected([stream], true);
    lists[0].resolve([{ name: "app", stream_type: "logs" }]);
    await ticking;
    const firstRefresh = api().load(true);
    await vi.waitFor(() => expect(lists).toHaveLength(2));
    const secondRefresh = api().load(true);
    lists[1].resolve([{ name: "app", stream_type: "logs" }]);
    await vi.waitFor(() => expect(lists).toHaveLength(3));
    lists[2].resolve([{ name: "app", stream_type: "logs" }]);
    await Promise.all([firstRefresh, secondRefresh]);
    await flushPromises();
    expect(api().pickState("stream")).toEqual({ picked: 1, state: true });
  });

  it("keeps a count-only type's picks when its relisting fails", async () => {
    let calls = 0;
    const stream: ResourceTypeDef = {
      ...real("stream"),
      count: async () => 1,
      list: async () => {
        if (++calls > 1) throw new Error("network");
        return [{ name: "app", stream_type: "logs" }];
      },
    };
    const { api } = withInventory([stream]);
    await api().load();
    await api().setSelected([stream], true);
    await api().load(true);
    expect(api().pickState("stream").picked).toBe(1);
    expect(api().details.value.stream).toEqual({ status: "error", message: "network" });
  });
});
