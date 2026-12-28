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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});
vi.mock("@/services/service_streams", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});
const { toastMock } = vi.hoisted(() => ({ toastMock: vi.fn() }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import incidentsService from "@/services/incidents";
import serviceStreamsApi from "@/services/service_streams";
import { raw } from "@/types/i18n";
import { useIncidentDetail } from "./useIncidentDetail";

const get = vi.mocked(incidentsService.get);
const record = (id: string, over: Record<string, unknown> = {}) =>
  axiosReply({ id, title: `Incident ${id}`, status: "open", severity: "P1", ...over });

/** A reply the test releases when it wants to. */
const later = () => {
  let release!: (value: ReturnType<typeof axiosReply>) => void;
  const reply = new Promise<ReturnType<typeof axiosReply>>((resolve) => (release = resolve));
  return { reply, release };
};

describe("useIncidentDetail", () => {
  const org = ref("default");
  const id = ref("a");
  let detail: ReturnType<typeof useIncidentDetail>;
  let wrapper: VueWrapper | null = null;

  const mountDetail = async () => {
    wrapper = mount(
      defineComponent({
        setup() {
          detail = useIncidentDetail(org, id);
          return () => null;
        },
      }),
      { global: { plugins: [i18n, store] } },
    );
    await flushPromises();
  };

  beforeEach(() => {
    org.value = "default";
    id.value = "a";
    vi.clearAllMocks();
    get.mockReset().mockImplementation(async (_org, incidentId) => record(incidentId));
    vi.mocked(serviceStreamsApi.getSemanticGroups).mockResolvedValue(axiosReply([]));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.mocked(console.error).mockRestore();
  });

  it("reads the incident with its firings, its alerts and its composites", async () => {
    get.mockResolvedValue(
      record("a", {
        triggers: [{ alert_id: "x" }],
        alerts: [{ id: "x" }],
        composite_alerts: [{ id: "c" }],
      }),
    );
    await mountDetail();

    expect(get).toHaveBeenCalledWith("default", "a");
    expect(detail.triggers.value).toHaveLength(1);
    expect(detail.alerts.value.map((alert) => alert.id)).toEqual(["x", "c"]);
    expect(detail.loading.value).toBe(false);
  });

  it("ignores the answer for an incident the user already left", async () => {
    const first = later();
    get.mockReturnValueOnce(first.reply);
    await mountDetail();
    id.value = "b";
    await flushPromises();
    expect(detail.incident.value?.id).toBe("b");

    first.release(record("a"));
    await flushPromises();

    expect(detail.incident.value?.id).toBe("b");
  });

  it("ignores the answer from the organization the user switched away from", async () => {
    const first = later();
    get.mockReturnValueOnce(first.reply);
    await mountDetail();
    get.mockResolvedValue(record("a", { title: "From the new org" }));
    org.value = "other";
    await flushPromises();

    first.release(record("a", { title: "From the old org" }));
    await flushPromises();

    expect(get).toHaveBeenLastCalledWith("other", "a");
    expect(detail.incident.value?.title).toBe("From the new org");
  });

  it.each([
    [404, "not-found"],
    [403, "no-access"],
    [401, "no-access"],
    [500, "error"],
  ])("says why nothing loaded: %s is %s", async (status, reason) => {
    get.mockRejectedValue({ response: { status, data: {} } });
    await mountDetail();

    expect(detail.loadError.value).toBe(reason);
    expect(detail.incident.value).toBeNull();
    expect(detail.loading.value).toBe(false);
  });

  it("recovers on retry", async () => {
    get.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    await mountDetail();
    await detail.reload();

    expect(detail.loadError.value).toBeNull();
    expect(detail.incident.value?.id).toBe("a");
  });

  it("keeps the incident on screen when a reload fails", async () => {
    await mountDetail();
    get.mockRejectedValueOnce(new Error("offline"));
    const reload = detail.reload();
    expect(detail.loading.value).toBe(false);
    await reload;

    expect(detail.incident.value?.id).toBe("a");
    expect(detail.loadError.value).toBeNull();
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("resolves with the recorded cause and shows what the server saved", async () => {
    await mountDetail();
    const resolution = { cause: "config_change_or_deploy" as const, note: "Rolled back" };
    vi.mocked(incidentsService.resolve).mockResolvedValue(
      axiosReply({
        id: "a",
        status: "resolved",
        resolved_by: "ana@acme.io",
        resolve_cause: resolution.cause,
        resolve_note: resolution.note,
      }),
    );

    await expect(detail.setStatus("resolved", resolution)).resolves.toBe(true);

    expect(incidentsService.resolve).toHaveBeenCalledWith("default", "a", resolution);
    expect(detail.incident.value).toMatchObject({
      status: "resolved",
      resolved_by: "ana@acme.io",
      resolve_cause: resolution.cause,
      resolve_note: resolution.note,
    });
    expect(detail.revision.value).toBe(1);
  });

  it("warns when the resolve kept somebody else's cause", async () => {
    await mountDetail();
    vi.mocked(incidentsService.resolve).mockResolvedValue(
      axiosReply({ id: "a", status: "resolved", resolved_by: "system@openobserve.ai" }),
    );
    await detail.setStatus("resolved", { cause: "config_change_or_deploy", note: "Rolled back" });
    expect(toastMock.mock.calls.at(-1)?.[0]).toMatchObject({
      variant: "warning",
      message: "The incident is resolved, but your cause and note were not saved.",
    });
  });

  it("assigns an owner, and removes one with an empty email", async () => {
    await mountDetail();
    vi.mocked(incidentsService.assignOwner)
      .mockResolvedValueOnce(axiosReply({ id: "a", assigned_to: "ana@acme.io" }))
      .mockResolvedValueOnce(axiosReply({ id: "a", assigned_to: null }));

    await expect(detail.setOwner("ana@acme.io")).resolves.toBe(true);
    expect(incidentsService.assignOwner).toHaveBeenLastCalledWith("default", "a", "ana@acme.io");
    expect(detail.incident.value?.assigned_to).toBe("ana@acme.io");

    await detail.setOwner("");
    expect(incidentsService.assignOwner).toHaveBeenLastCalledWith("default", "a", "");
    expect(detail.incident.value?.assigned_to).toBeNull();
  });

  it("shows what others changed, after every write", async () => {
    get.mockImplementation(async () => record("a", { acknowledged_by: "ana@acme.io" }));
    const saved = axiosReply({
      id: "a",
      title: "New",
      status: "acknowledged",
      severity: "P3",
      assigned_to: "bo@acme.io",
    });
    vi.mocked(incidentsService.updateIncident).mockResolvedValue(saved);
    vi.mocked(incidentsService.assignOwner).mockResolvedValue(saved);
    vi.mocked(incidentsService.acknowledge).mockResolvedValue(saved);
    for (const write of [
      () => detail.setSeverity("P3"),
      () => detail.setTitle("New"),
      () => detail.setOwner("bo@acme.io"),
      () => detail.setStatus("acknowledged"),
    ]) {
      await mountDetail();
      expect(detail.incident.value?.acknowledged_by).toBe("ana@acme.io");
      await write();
      expect(detail.incident.value).toMatchObject({
        status: "acknowledged",
        severity: "P3",
        assigned_to: "bo@acme.io",
      });
      // The server leaves an empty field out.
      expect(detail.incident.value?.acknowledged_by).toBeUndefined();
      wrapper?.unmount();
    }
  });

  it.each([
    ["with", true, true],
    ["without", false, false],
  ])("offers the undo only when the acknowledge took: %s", async (_case, changed, offered) => {
    await mountDetail();
    vi.mocked(incidentsService.acknowledge).mockResolvedValue({
      ...axiosReply({ id: "a", status: "acknowledged" }),
      ack: { changed, acks: [], other_groups_unacked: 0 },
    } as never);
    const action = { label: raw("Undo"), handler: vi.fn() };
    await detail.setStatus("acknowledged", undefined, { action });
    const shown = toastMock.mock.calls.at(-1)?.[0];
    expect("action" in shown).toBe(offered);
    if (offered) expect(shown).toMatchObject({ variant: "success", action });
  });

  it("a quiet refresh shows what others did, and never says when it failed", async () => {
    get.mockResolvedValue(record("a", { assigned_to: "ana@acme.io" }));
    await mountDetail();
    const shown = detail.incident.value;
    get.mockResolvedValue(
      record("a", { status: "acknowledged", triggers: [{ alert_id: "x" }], alerts: [{ id: "x" }] }),
    );
    await detail.refresh();
    expect(detail.incident.value).toBe(shown);
    expect(shown).toMatchObject({ status: "acknowledged" });
    expect(shown).not.toHaveProperty("assigned_to");
    expect([detail.triggers.value.length, detail.alerts.value.length]).toEqual([1, 1]);

    get.mockRejectedValue(new Error("offline"));
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    await detail.refresh();
    expect(detail.incident.value?.status).toBe("acknowledged");
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("a quiet refresh loses to a write saved meanwhile and to a newer streamed analysis", async () => {
    get.mockResolvedValue(record("a", { rca: { run_id: "r", state: "completed", updated_at: 9 } }));
    await mountDetail();
    get.mockResolvedValue(
      record("a", { severity: "P3", rca: { run_id: "r", state: "running", updated_at: 5 } }),
    );
    await detail.refresh();
    expect(detail.incident.value).toMatchObject({ severity: "P3", rca: { state: "completed" } });

    const slow = later();
    get.mockReturnValue(slow.reply);
    const refresh = detail.refresh();
    vi.mocked(incidentsService.assignOwner).mockResolvedValue(
      record("a", { assigned_to: "ana@acme.io", severity: "P3" }) as never,
    );
    await detail.setOwner("ana@acme.io");
    slow.release(record("a", { severity: "P3" }));
    await refresh;
    expect(detail.incident.value?.assigned_to).toBe("ana@acme.io");
  });

  it("changes nothing when a write is refused", async () => {
    await mountDetail();
    vi.mocked(incidentsService.assignOwner).mockRejectedValue(new Error("no"));

    await expect(detail.setOwner("ana@acme.io")).resolves.toBe(false);

    expect(detail.incident.value?.assigned_to).toBeUndefined();
    expect(detail.revision.value).toBe(0);
    expect(detail.updating.value).toBe(false);
  });
});
