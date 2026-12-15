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

// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent } from "vue";

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/lib/vue-shortcut-manager", () => ({ useShortcuts: vi.fn() }));

import EvalJobList from "./EvalJobList.vue";

const OTableStub = defineComponent({
  name: "OTable",
  props: { columns: { type: Array, default: () => [] } },
  template: "<div data-test='eval-job-list-table' />",
});

function mountList() {
  return mount(EvalJobList, {
    props: { rows: [], search: "" },
    global: {
      stubs: {
        OTable: OTableStub,
        EvalListShell: { template: "<div><slot name='table' /></div>" },
      },
    },
  });
}

describe("EvalJobList columns", () => {
  it("gives the flex Name column a 100px floor so the fixed columns cannot squeeze it", () => {
    const columns = mountList().findComponent(OTableStub).props("columns") as any[];
    const name = columns.find((c) => c.id === "name");
    expect(name).toBeDefined();
    expect(name.meta.flex).toBe(true);
    expect(name.minSize).toBe(100);
  });

  // 1440px leaves 1112px; the checkbox (44) and the pinned actions (120) take 164 of it.
  it("fits every column beside the pinned actions at 1440px", () => {
    const columns = mountList().findComponent(OTableStub).props("columns") as {
      id: string;
      size: number;
      minSize?: number;
      isAction?: boolean;
      meta?: { flex?: boolean };
    }[];
    const width = columns
      .filter((c) => !c.isAction)
      .reduce((sum, c) => sum + (c.meta?.flex ? (c.minSize ?? 0) : c.size), 0);
    expect(width).toBeLessThanOrEqual(1112 - 164);
  });
});

describe("EvalJobList budget banner", () => {
  it("offers Keep paused next to Resume, and Keep paused pauses the job", async () => {
    const row = {
      id: "job-1",
      name: "qa",
      status: "paused",
      budget: { dailyUsd: 5, onReach: "pause", pausedAt: Date.now() * 1000, pausedSpendUsd: 6 },
    };
    const wrapper = mount(EvalJobList, {
      props: { rows: [row], search: "", pendingStatusId: null },
      global: {
        stubs: {
          OTable: { template: "<div><slot name='subheader' /></div>" },
          EvalListShell: { template: "<div><slot name='table' /></div>" },
        },
      },
    });
    expect(wrapper.find('[data-test="eval-job-budget-resume-qa"]').exists()).toBe(true);
    await wrapper.find('[data-test="eval-job-budget-keep-paused-qa"]').trigger("click");
    expect(wrapper.emitted("pause")).toEqual([[row]]);
    expect(wrapper.emitted("activate")).toBeUndefined();
  });
});

describe("EvalJobList status chips", () => {
  it("ORs two picked status chips", async () => {
    const rows = [
      { id: "a", name: "a", status: "active" },
      { id: "p", name: "p", status: "paused" },
      { id: "d", name: "d", status: "draft" },
    ];
    const wrapper = mount(EvalJobList, {
      props: { rows, search: "" },
      global: {
        stubs: {
          OTable: {
            props: ["data"],
            template:
              "<div><slot name='toolbar' /><i data-test='ids'>{{ (data || []).map((r) => r.id).join(',') }}</i></div>",
          },
          EvalListShell: { template: "<div><slot name='table' /></div>" },
        },
      },
    });
    const ids = () => wrapper.get('[data-test="ids"]').text();
    await wrapper.get('[data-test="eval-job-summary-active"]').trigger("click");
    await wrapper.get('[data-test="eval-job-summary-draft"]').trigger("click");
    expect(ids()).toBe("a,d");
    await wrapper.get('[data-test="eval-job-summary-all"]').trigger("click");
    expect(ids()).toBe("a,p,d");
  });
});

describe("EvalJobList status strip", () => {
  const mountWithToolbar = (props: Record<string, unknown>) =>
    mount(EvalJobList, {
      props: { rows: [], search: "", ...props },
      global: {
        stubs: {
          OTable: { template: "<div><slot name='toolbar' /></div>" },
          EvalListShell: { template: "<div><slot name='table' /></div>" },
        },
      },
    });
  const summary = '[data-test="eval-job-list-summary"]';

  it("hides the status chips while the org has no jobs", () => {
    expect(mountWithToolbar({}).find(summary).exists()).toBe(false);
  });

  it("shows real counts once a job exists", () => {
    const wrapper = mountWithToolbar({ rows: [{ id: "d", name: "d", status: "draft" }] });
    expect(wrapper.get('[data-test="eval-job-summary-draft"]').text()).toContain("1");
    expect(wrapper.get('[data-test="eval-job-summary-active"]').text()).toContain("0");
  });

  it("keeps the chips while a search matches nothing, so an active chip stays visible", () => {
    const wrapper = mountWithToolbar({ search: "zzz" });
    expect(wrapper.find(summary).exists()).toBe(true);
    expect(wrapper.get('[data-test="eval-job-summary-all"]').text()).not.toContain("—");
  });
});

describe("EvalJobList cancelled first load", () => {
  const mountEmpty = (cancelled: boolean) =>
    mount(EvalJobList, {
      props: { rows: [], search: "", cancelled },
      global: {
        stubs: {
          OTable: { template: "<div><slot name='empty' /></div>" },
          EvalListShell: { template: "<div><slot name='table' /></div>" },
        },
      },
    });

  it("shows the cancelled state with its Refresh, not the first-run empty state", async () => {
    const wrapper = mountEmpty(true);
    const state = wrapper.findComponent('[data-test="eval-job-cancelled"]');
    expect(state.props("preset")).toBe("page-cancelled");
    expect(wrapper.find('[data-test="eval-job-empty-state"]').exists()).toBe(false);
    state.vm.$emit("action", "refresh");
    expect(wrapper.emitted("refresh")).toHaveLength(1);
  });

  it("keeps the first-run empty state when nothing was cancelled", () => {
    const wrapper = mountEmpty(false);
    expect(wrapper.find('[data-test="eval-job-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="eval-job-empty-state"]').exists()).toBe(true);
  });
});
