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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, ref } from "vue";

const { confirm, toast } = vi.hoisted(() => ({ confirm: vi.fn(), toast: vi.fn() }));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));

import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import incidents, { type Incident } from "@/services/incidents";
import { oncallKeys } from "@/services/oncall.querykeys";
import store from "@/test/unit/helpers/store";
import { useIncidentListActions } from "./useIncidentListActions";

const acknowledge = vi.spyOn(incidents, "acknowledge");
const unacknowledge = vi.spyOn(incidents, "unacknowledge");
const resolve = vi.spyOn(incidents, "resolve");
const updateStatus = vi.spyOn(incidents, "updateStatus");

const incident = { id: "1", title: "Disk full", status: "open" } as Incident;
const acked = (over: object = {}) => ({
  data: {},
  ack: {
    changed: true,
    acks: [],
    oncall: { acknowledged: [], still_paging: [], stopped: [] },
    other_groups_unacked: 0,
    ...over,
  },
});

const org = ref("default");
let actions: ReturnType<typeof useIncidentListActions>;
const lastToast = () => toast.mock.calls.at(-1)?.[0];

describe("useIncidentListActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    org.value = "default";
    confirm.mockResolvedValue(true);
    acknowledge.mockResolvedValue(acked() as never);
    unacknowledge.mockResolvedValue({ data: {}, ack: { changed: true } } as never);
    resolve.mockResolvedValue({} as never);
    updateStatus.mockResolvedValue({} as never);
    const Host = defineComponent({
      setup() {
        actions = useIncidentListActions(org);
        return () => null;
      },
    });
    mount(Host, { global: { plugins: [store, i18n] } });
  });

  it("acknowledges through the one ack and drops the pages it also wrote", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await actions.acknowledge(incident);

    expect(acknowledge).toHaveBeenCalledWith("default", "1");
    expect(updateStatus).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: oncallKeys.responsesAll("default") });
    invalidate.mockRestore();
  });

  it("offers Undo on the acknowledge toast, which takes the acknowledge back", async () => {
    await actions.acknowledge(incident);
    const { action, message } = lastToast();
    expect(message).toContain("Disk full");
    expect(action.label).toBe("Undo");

    action.handler();
    await flushPromises();
    expect(unacknowledge).toHaveBeenCalledWith("default", "1");
    expect(lastToast().action).toBeUndefined();
  });

  it("offers no Undo when somebody else had acknowledged it first", async () => {
    acknowledge.mockResolvedValue(
      acked({ changed: false, acks: [{ acked_by: "bo@acme.io" }] }) as never,
    );
    await actions.acknowledge(incident);
    expect(lastToast().action).toBeUndefined();
  });

  it("says who can act when the acknowledge is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    acknowledge.mockRejectedValue({
      response: {
        status: 403,
        data: {
          code: "ack_refused",
          message: "m",
          rule: "role",
          on_call: [{ email: "bo@acme.io", team: "sre" }],
          can_act: [],
        },
      },
    });
    await actions.acknowledge(incident);
    expect(lastToast()).toMatchObject({ variant: "error", message: "On call: bo@acme.io" });
  });

  it.each([
    ["acknowledge", "Acknowledge incident?"],
    ["reopen", "Reopen incident?"],
  ] as const)("%s asks first and changes nothing when cancelled", async (action, title) => {
    confirm.mockResolvedValue(false);
    await actions[action](incident);

    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(acknowledge).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it("undoes in the organization it acknowledged in, after a switch to another one", async () => {
    await actions.acknowledge(incident);
    org.value = "other";
    await flushPromises();
    lastToast().action.handler();
    await flushPromises();
    expect(unacknowledge).toHaveBeenCalledExactlyOnceWith("default", "1");
  });

  it("reopens a resolved incident", async () => {
    await actions.reopen({ ...incident, status: "resolved" });
    expect(updateStatus).toHaveBeenCalledWith("default", "1", "open");
  });

  it("resolves only with the cause of the dialog, once, without Undo", async () => {
    actions.askResolve(incident);
    expect(resolve).not.toHaveBeenCalled();

    const cause = { cause: "genuine_defect" as const, note: "Bad map" };
    const first = actions.submitResolve(cause);
    void actions.submitResolve(cause);
    await first;

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith("default", "1", cause);
    expect(actions.resolving.value).toBeNull();
    expect(lastToast()).toMatchObject({ variant: "success" });
    expect(lastToast().action).toBeUndefined();
  });

  it("says so when the incident was already closed and the cause was not saved", async () => {
    const closed = { status: "resolved", resolved_by: "ana@acme.io", resolve_cause: "duplicate" };
    resolve.mockResolvedValue({ data: closed } as never);
    actions.askResolve(incident);
    await actions.submitResolve({ cause: "genuine_defect", note: "Bad map" });

    expect(lastToast()).toMatchObject({
      variant: "warning",
      message: "ana already resolved this incident. Your cause and note were not saved.",
    });
  });

  it("keeps the dialog open when the resolve fails, and closes it on cancel", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    resolve.mockRejectedValue(new Error("down"));
    actions.askResolve(incident);
    await actions.submitResolve({ cause: "still_unknown" });

    expect(lastToast()).toMatchObject({ variant: "error" });
    expect(actions.resolving.value).not.toBeNull();
    actions.cancelResolve();
    expect(actions.resolving.value).toBeNull();
  });
});
