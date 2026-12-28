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
import type { ToastAction } from "@/lib/feedback/Toast/OToast.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import i18n from "@/locales";
import incidents, { type IncidentWithAlerts } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import { incidentFixture, spyOnErrors } from "../header/incidentHeader.fixtures";
import { useIncidentActions, type IncidentActionsInput } from "./useIncidentActions";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});

describe("useIncidentActions", () => {
  let wrapper: VueWrapper;
  let actions: ReturnType<typeof useIncidentActions>;
  const incident = ref<IncidentWithAlerts | null>(null);
  const updating = ref(false);
  const setStatus = vi.fn();
  const reloadOnCall = vi.fn();
  const reloadRca = vi.fn();

  const undo = async () => {
    const { action } = setStatus.mock.calls[0][2] as { action: ToastAction };
    action.handler();
    await flushPromises();
  };
  const toasted = () => String(vi.mocked(toast).mock.lastCall![0].message);

  beforeEach(() => {
    vi.clearAllMocks();
    incident.value = incidentFixture();
    updating.value = false;
    confirm.mockResolvedValue(true);
    setStatus.mockResolvedValue(true);
    const input = {
      detail: { incident, updating, setStatus, setSeverity: vi.fn() },
      onCall: { reload: reloadOnCall },
      analysis: { rca: { reload: reloadRca, trigger: vi.fn() }, creditCosts: null },
    } as unknown as IncidentActionsInput;
    wrapper = mount(
      defineComponent({
        setup() {
          actions = useIncidentActions(input);
          return () => null;
        },
      }),
      { global: { plugins: [i18n, store] } },
    );
  });
  afterEach(() => wrapper.unmount());

  it("acknowledges without asking, and offers to undo it", async () => {
    await actions.acknowledgeIncident();
    expect(confirm).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith("acknowledged", undefined, {
      action: expect.objectContaining({ label: "Undo" }),
    });
    expect(reloadOnCall).toHaveBeenCalledOnce();

    incident.value = incidentFixture({ status: "acknowledged" });
    await undo();
    expect(setStatus).toHaveBeenLastCalledWith("open", undefined, undefined);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not acknowledge twice while a write is on its way", async () => {
    updating.value = true;
    await actions.acknowledgeIncident();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does not reopen on undo what someone resolved meanwhile", async () => {
    await actions.acknowledgeIncident();
    incident.value = incidentFixture({ status: "resolved" });
    await undo();
    expect(setStatus).toHaveBeenCalledOnce();
    expect(toasted()).toContain("pod_oom_killed");
  });

  it("undoes the incident that was acknowledged, not the one now on screen", async () => {
    vi.mocked(incidents.unacknowledge).mockResolvedValue({ ack: { changed: true } } as never);
    await actions.acknowledgeIncident();
    incident.value = incidentFixture({ id: "inc-2", status: "acknowledged" });
    await undo();
    expect(setStatus).toHaveBeenCalledOnce();
    expect(incidents.unacknowledge).toHaveBeenCalledWith("default", "inc-1");
    expect(toasted()).toContain("pod_oom_killed");
  });

  it("undoes in the organization it acknowledged in, after a switch to another one", async () => {
    vi.mocked(incidents.unacknowledge).mockResolvedValue({ ack: { changed: true } } as never);
    const before = store.state.selectedOrganization;
    await actions.acknowledgeIncident();
    store.state.selectedOrganization = { ...before, identifier: "other" };
    await flushPromises();
    await undo();
    store.state.selectedOrganization = before;
    expect(setStatus).toHaveBeenCalledOnce();
    expect(incidents.unacknowledge).toHaveBeenCalledExactlyOnceWith("default", "inc-1");
  });

  it("says when that undo fails", async () => {
    const errors = spyOnErrors();
    vi.mocked(incidents.unacknowledge).mockRejectedValue(new Error("down"));
    await actions.acknowledgeIncident();
    incident.value = null;
    await undo();
    expect(vi.mocked(toast).mock.lastCall![0].variant).toBe("error");
    errors.mockRestore();
  });

  it("resolves with the dialog's answer without asking again", async () => {
    const resolution = { cause: "genuine_defect" as const, note: "rolled back" };
    await actions.resolveIncident(resolution);
    expect(confirm).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith("resolved", resolution, undefined);
  });

  it.each([
    ["resolved", "Reopen incident?"],
    ["acknowledged", "Unacknowledge incident?"],
  ] as const)("asks before it opens a %s incident again", async (status, title) => {
    incident.value = incidentFixture({ status });
    confirm.mockResolvedValueOnce(false);
    await actions.reopenIncident();
    expect(setStatus).not.toHaveBeenCalled();

    await actions.reopenIncident();
    expect(confirm.mock.lastCall![0].title).toBe(title);
    expect(setStatus).toHaveBeenCalledWith("open", undefined, undefined);
    expect(reloadRca).toHaveBeenCalledOnce();
  });

  it("refreshes nothing when the write failed", async () => {
    setStatus.mockResolvedValue(false);
    await actions.acknowledgeIncident();
    expect(reloadOnCall).not.toHaveBeenCalled();
  });
});
