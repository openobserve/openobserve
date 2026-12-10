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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listSaved: vi.fn() } });
});

import autoresolve, { type AutoResolveSaved } from "@/services/autoresolve";
import AutoResolveSavedList from "./AutoResolveSavedList.vue";

const service = vi.mocked(autoresolve);

// The name cell links to the saved page, which the shared test router does not declare.
router.addRoute({
  name: "autoresolveSaved",
  path: "/autoresolve/saved/:id",
  component: { render: () => null },
});

const SAVED: AutoResolveSaved = {
  id: "s1",
  name: "Restart payments pods",
  goal: "Restart the payments pods that are crash-looping",
  connections: [{ id: "c1", name: "Cluster" }],
  trigger: {
    kind: "person",
    alert_id: null,
    alert_name: null,
    enabled: false,
    paused_for_reapproval: false,
    approved_by: null,
    approved_at_us: null,
  },
  created_by: "ana@example.com",
  created_at_us: 1_700_000_000_000_000,
  updated_at_us: 1_700_000_600_000_000,
  from_run_id: null,
  triggers_fire_here: true,
  approvers: [],
};

// Exact, so a `from_run` that would prefill the blank form fails the match.
const NEW_PAGE = { name: "autoresolveSavedNew", query: { org_identifier: "default" } };

let wrapper: VueWrapper | undefined;

const mountList = async (saved: AutoResolveSaved[]) => {
  service.listSaved.mockResolvedValue(axiosReply({ autoresolve: saved }));
  wrapper = mount(AutoResolveSavedList, {
    props: { org: "default" },
    attachTo: document.body,
    global: { plugins: [i18n, store, router], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("AutoResolveSavedList", () => {
  it("New AutoResolve in the toolbar opens the blank new-AutoResolve page", async () => {
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountList([SAVED]);
    expect(w.text()).toContain(SAVED.name);

    await w.find('[data-test="autoresolve-saved-new"]').trigger("click");
    expect(push.mock.calls).toEqual([[NEW_PAGE]]);
  });

  it("the empty list offers the same page", async () => {
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountList([]);
    expect(w.text()).toContain(i18n.global.t("emptyState.noSavedAutoResolve.description"));

    await w.find('[data-test="o2-empty-state-action-create"]').trigger("click");
    expect(push.mock.calls).toEqual([[NEW_PAGE]]);
  });
});
