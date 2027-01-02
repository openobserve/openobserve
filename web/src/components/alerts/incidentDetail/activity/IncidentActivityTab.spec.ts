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
import { h, KeepAlive, nextTick, reactive, ref } from "vue";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/oncall", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/users", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
const { toastMock } = vi.hoisted(() => ({ toastMock: vi.fn() }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));

import i18n from "@/locales";
import incidentsService, { type IncidentWithAlerts } from "@/services/incidents";
import oncallService from "@/services/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import { FIRST_FIRING_ANCHOR } from "../types";
import IncidentActivityTab from "./IncidentActivityTab.vue";

const MINUTE = 60_000_000;
const T0 = Date.parse("2026-12-09T16:03:00Z") * 1000;
const getEvents = vi.mocked(incidentsService.getEvents);
const postComment = vi.mocked(incidentsService.postComment);
const getResponse = vi.mocked(oncallService.getResponse);

const events = [
  { type: "Created", timestamp: T0, data: {} },
  { type: "Comment", timestamp: T0 + 2 * MINUTE, data: { user_id: "ana@x.io", comment: "Hi" } },
  { type: "a_future_event", timestamp: T0 + 3 * MINUTE, data: { nested: { a: 1 } } },
];
const trigger = (minute: number) => ({
  incident_id: "i1",
  alert_id: "oom",
  alert_name: "pod_oom_killed",
  alert_fired_at: T0 + minute * MINUTE,
  correlation_reason: "alert_id" as const,
  created_at: T0,
});
const live = {
  now: T0 + 60 * MINUTE,
  zone: "UTC",
  momentOf: (us: number) => `at ${us}`,
  untilOf: (us: number) => `until ${us}`,
} as unknown as IncidentLiveView;
const onCallView = (over: Record<string, unknown> = {}) =>
  reactive({
    status: "ready",
    responses: [{ id: "r1" }],
    teamNameFor: () => "Payments",
    reload: vi.fn(),
    ...over,
  }) as unknown as IncidentOnCallView;

const tabProps = () => ({
  orgId: "default",
  incident: {
    id: "i1",
    title: "OOM",
    status: "open",
    severity: "P1",
    first_alert_at: T0,
    last_alert_at: T0,
    group_values: {},
  } as unknown as IncidentWithAlerts,
  triggers: [trigger(0), trigger(5), trigger(6)],
  live,
  refreshTrigger: 0,
});
const mountTab = async (props: Record<string, unknown> = {}) => {
  const wrapper = mount(IncidentActivityTab, {
    attachTo: document.body,
    props: { ...tabProps(), ...props },
    global: { plugins: [i18n, store, router] },
  });
  await flushPromises();
  return wrapper;
};
type Wrapper = Awaited<ReturnType<typeof mountTab>>;
const find = (wrapper: Wrapper, name: string) => wrapper.find(`[data-test="${name}"]`);
const titles = (wrapper: Wrapper) =>
  wrapper.findAll('[data-test="incident-activity-title"]').map((title) => title.text());
const inPage = (name: string) => document.querySelector<HTMLElement>(`[data-test="${name}"]`);

describe("IncidentActivityTab", () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    getEvents.mockResolvedValue(axiosReply({ events }));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.mocked(console.error).mockRestore());

  it("lists newest first with firings folded, and turns the order", async () => {
    const wrapper = await mountTab();
    expect(titles(wrapper)).toEqual(["a_future_event", "Comment", "Incident opened"]);
    expect(find(wrapper, "incident-activity-fold").text()).toContain("2 firings hidden");
    expect(find(wrapper, "incident-activity-shown").text()).toContain("3 of 5 shown");

    await find(wrapper, "incident-activity-order").trigger("click");
    expect(titles(wrapper)).toEqual(["Incident opened", "Comment", "a_future_event"]);
  });

  it("opens at the first firing when a link asks for it, each time", async () => {
    const open = ref(true);
    const anchor = ref<string | undefined>(FIRST_FIRING_ANCHOR);
    const page = () =>
      h(KeepAlive, () =>
        open.value ? h(IncidentActivityTab, { ...tabProps(), anchor: anchor.value }) : null,
      );
    const wrapper = mount(page, {
      attachTo: document.body,
      global: { plugins: [i18n, store, router] },
    }) as unknown as Wrapper;
    const reopen = async (at?: string) => {
      open.value = false;
      await nextTick();
      anchor.value = at;
      open.value = true;
      await flushPromises();
    };
    await flushPromises();
    expect(titles(wrapper)[0]).toBe("Incident opened");

    await find(wrapper, "incident-activity-order").trigger("click");
    await find(wrapper, "incident-activity-filter-status").trigger("click");
    await find(wrapper, "incident-activity-day-toggle").trigger("click");
    await reopen();
    expect(titles(wrapper)).toEqual([]);
    await reopen(FIRST_FIRING_ANCHOR);
    expect(titles(wrapper)[0]).toBe("Incident opened");
  });

  it("opens a fold, closes a day, and filters by kind", async () => {
    const wrapper = await mountTab();
    await find(wrapper, "incident-activity-fold-toggle").trigger("click");
    expect(wrapper.findAll('[data-look="firing"]')).toHaveLength(2);

    await find(wrapper, "incident-activity-day-toggle").trigger("click");
    expect(wrapper.findAll('[data-test="incident-activity-row"]')).toHaveLength(0);
    await find(wrapper, "incident-activity-day-toggle").trigger("click");

    const notes = find(wrapper, "incident-activity-filter-notes");
    expect(notes.attributes("aria-pressed")).toBe("true");
    await notes.trigger("click");
    expect(notes.attributes("aria-pressed")).toBe("false");
    expect(titles(wrapper)).not.toContain("Comment");
    expect(find(wrapper, "incident-activity-filter-ai").exists()).toBe(false);
  });

  it("shows every kind with All, however often it is clicked", async () => {
    const wrapper = await mountTab();
    const all = find(wrapper, "incident-activity-filter-all");
    const count = () => find(wrapper, "incident-activity-shown").text();
    expect(all.attributes("aria-pressed")).toBe("false");
    for (const click of ["first", "second"]) {
      await all.trigger("click");
      expect(all.attributes("aria-pressed"), click).toBe("true");
      expect(count(), click).toContain("5 of 5 shown");
    }
    await find(wrapper, "incident-activity-filter-notes").trigger("click");
    expect(all.attributes("aria-pressed")).toBe("false");
    await all.trigger("click");
    expect(count()).toContain("5 of 5 shown");
  });

  it("draws 40 rows and more on request", async () => {
    const many = Array.from({ length: 95 }, (_, index) => ({
      type: "Comment",
      timestamp: T0 + index * 1_000_000,
      data: { comment: `c${index}` },
    }));
    getEvents.mockResolvedValue(axiosReply({ events: many }));
    const wrapper = await mountTab({ triggers: [] });
    const rows = () => wrapper.findAll('[data-test="incident-activity-row"]').length;
    expect(rows()).toBe(40);
    expect(find(wrapper, "incident-activity-more").text()).toContain("55 older entries not shown");
    await find(wrapper, "incident-activity-show-more").trigger("click");
    expect(rows()).toBe(90);
    await find(wrapper, "incident-activity-show-less").trigger("click");
    expect(rows()).toBe(40);
  });

  it("offers a retry when the events cannot be read", async () => {
    getEvents.mockRejectedValueOnce(new Error("down"));
    const wrapper = await mountTab();
    const error = find(wrapper, "incident-activity-error");
    expect(error.exists()).toBe(true);
    await error.find('[data-test^="o2-empty-state-action"]').trigger("click");
    await flushPromises();
    expect(titles(wrapper)).toHaveLength(3);
  });

  it("says that nothing happened yet", async () => {
    getEvents.mockResolvedValue(axiosReply({ events: [] }));
    const wrapper = await mountTab({ triggers: [] });
    expect(find(wrapper, "incident-activity-empty").exists()).toBe(true);
  });

  it("merges the on-call pages, and never asks for them when on-call is off", async () => {
    getResponse.mockResolvedValue(
      axiosReply({
        response: { id: "r1", team_id: "t1" },
        events: [{ kind: "page", at: T0 + MINUTE, actor: "system", body: "paged nobody" }],
      }),
    );
    const wrapper = await mountTab({ onCall: onCallView({ status: "off", responses: [] }) });
    expect(getResponse).not.toHaveBeenCalled();

    await wrapper.setProps({ onCall: onCallView() });
    await flushPromises();
    expect(titles(wrapper)).toContain("Page not delivered");
  });

  it("keeps the list and offers a retry when the pages cannot be read", async () => {
    const onCall = onCallView({ status: "failed", responses: [] });
    const wrapper = await mountTab({ onCall });
    expect(titles(wrapper)).toHaveLength(3);
    await find(wrapper, "incident-activity-oncall-retry").trigger("click");
    expect(onCall.reload).toHaveBeenCalledTimes(1);
  });

  it("reads the events again when the page says something happened", async () => {
    const wrapper = await mountTab();
    await wrapper.setProps({ refreshTrigger: 1 });
    await flushPromises();
    expect(getEvents).toHaveBeenCalledTimes(2);
  });

  it("opens the status update dialog", async () => {
    const wrapper = await mountTab();
    await find(wrapper, "incident-activity-post-update").trigger("click");
    await flushPromises();
    expect(inPage("incident-status-update-dialog")).not.toBeNull();
  });

  describe("adding a comment", () => {
    const openDialog = async (wrapper: Wrapper) => {
      await find(wrapper, "incident-activity-add-comment").trigger("click");
      await flushPromises();
    };
    const field = () => {
      const root = inPage("incident-comment-text")!;
      return root.matches("textarea")
        ? (root as HTMLTextAreaElement)
        : (root.querySelector("textarea") as HTMLTextAreaElement);
    };
    const type = async (text: string) => {
      field().value = text;
      field().dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    };
    const post = async () => {
      field().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await flushPromises();
    };

    it("posts it trimmed, reads the events again and closes", async () => {
      postComment.mockResolvedValue(axiosReply({}));
      const wrapper = await mountTab();
      await openDialog(wrapper);
      await type("  Limit raised  ");
      await post();
      expect(postComment).toHaveBeenCalledWith("default", "i1", "Limit raised");
      expect(getEvents).toHaveBeenCalledTimes(2);
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
      expect(inPage("incident-comment-dialog")).toBeNull();

      await openDialog(wrapper);
      expect(field().value).toBe("");
    });

    it("posts nothing for a blank text, and offers to post only once there is some", async () => {
      const wrapper = await mountTab();
      await openDialog(wrapper);
      const button = () => inPage("o-dialog-primary-btn") as HTMLButtonElement;
      expect(button().disabled).toBe(true);
      await type("   ");
      expect(button().disabled).toBe(true);
      await post();
      expect(postComment).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field());
      await type("Limit raised");
      expect(button().disabled).toBe(false);
    });

    it("keeps the text when posting fails", async () => {
      postComment.mockRejectedValue(new Error("down"));
      const wrapper = await mountTab();
      await openDialog(wrapper);
      await type("Limit raised");
      await post();
      expect(field().value).toBe("Limit raised");
      expect(getEvents).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });
  });
});
