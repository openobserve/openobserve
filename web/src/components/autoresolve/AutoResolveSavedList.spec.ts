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

import autoresolve, {
  type AutoResolveSaved,
  type AutoResolveSavedTrigger,
} from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import AutoResolveSavedList from "./AutoResolveSavedList.vue";

const service = vi.mocked(autoresolve);

// The name cell links to the saved page, which the shared test router does not declare.
router.addRoute({
  name: "autoresolveSaved",
  path: "/autoresolve/saved/:id",
  component: { render: () => null },
});

const SAVED = autoresolveSaved();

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

  const link = (kind: AutoResolveSavedTrigger["kind"], alert_name: string | null) =>
    autoresolveSavedTrigger({ id: `${kind}-${alert_name}`, kind, alert_name });
  it.each<[string, AutoResolveSavedTrigger[], string]>([
    ["no links", [], "A person starts it"],
    ["one alert", [link("alert", "Gateway 5xx")], "An alert fires: Gateway 5xx"],
    [
      "several alerts",
      [link("alert", "Gateway 5xx"), link("alert", "Latency p99")],
      "Alerts fire: Gateway 5xx, Latency p99",
    ],
    ["an incident link", [link("incident", "Gateway 5xx")], "An incident opens from Gateway 5xx"],
    ["a deleted alert", [link("alert", null)], "An alert fires, but its alert was deleted"],
    [
      "mixed kinds",
      [link("incident", "Checkout errors"), link("alert", "Gateway 5xx"), link("alert", null)],
      "An alert fires: Gateway 5xx; An incident opens from Checkout errors; An alert fires, but its alert was deleted",
    ],
  ])("Runs when lists every alert for %s", async (_case, triggers, sentence) => {
    const w = await mountList([autoresolveSaved({ triggers })]);

    const cells = w.findAll("td").map((cell) => cell.text());
    expect(cells).toContain(sentence);
  });

  it("has no Trigger column", async () => {
    const w = await mountList([autoresolveSaved({ triggers: [link("alert", "Gateway 5xx")] })]);

    const headers = w.findAll("th").map((header) => header.text());
    expect(headers).toContain("Runs when");
    expect(headers).not.toContain("Trigger");
  });
});
