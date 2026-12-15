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
import { axiosReply, deferredReply } from "@/test/unit/helpers/mockService";
import { overlayStubs } from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { getSaved: vi.fn(), addConnection: vi.fn() },
  });
});
vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

import autoresolve, {
  type AutoResolveMissingConnection as Missing,
  type AutoResolveRun,
  type AutoResolveRunState,
  type AutoResolveSavedTrigger,
} from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import { autoresolveRun } from "@/test/unit/fixtures/autoresolveRun";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import AutoResolveMissingConnection from "./AutoResolveMissingConnection.vue";

const service = vi.mocked(autoresolve);

let wrapper: VueWrapper | undefined;

const missing = (overrides: Partial<Missing>): Missing => ({
  name: "postgres",
  connection_id: "c-pg",
  action: "end session 4211 (pg_terminate_backend)",
  can_add: true,
  cannot_add_reason: null,
  ...overrides,
});

const SAVED_RUN = { autoresolve: { id: "af-1", name: "Checkout is slow" } };
const IMPACT = '[data-test="autoresolve-add-connection-impact"]';
const confirm = () => wrapper!.find('[data-test="overlay-primary"]');
const words = (selector: string) => wrapper!.find(selector).text().replace(/\s+/g, " ");

const savedWith = (triggers: AutoResolveSavedTrigger[]) =>
  autoresolveSaved({ id: "af-1", name: "Checkout is slow", triggers });

const openAdd = async (run: Partial<AutoResolveRun>) => {
  vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: [] }));
  wrapper = mount(AutoResolveMissingConnection, {
    props: { run: autoresolveRun(run), missing: missing({}) },
    global: { plugins: [i18n, store, router], provide: { store }, stubs: overlayStubs },
  });
  await wrapper.find('[data-test="autoresolve-missing-connection-add"]').trigger("click");
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AutoResolveMissingConnection", () => {
  // Who may not add the connection sees the button disabled and reads why, beside it.
  it.each<[string, Partial<Missing>, boolean, string | null, AutoResolveRunState]>([
    ["a person who may add it", {}, false, "partial fix", "waiting_approval"],
    [
      "a run that ended with no option, which the outcome card explains",
      {},
      false,
      null,
      "no_change",
    ],
    [
      "a person the server refused",
      { can_add: false, cannot_add_reason: "You can't edit this AutoResolve." },
      true,
      "You can't edit this AutoResolve.",
      "waiting_approval",
    ],
    ["a person refused without a reason", { can_add: false }, true, "postgres", "no_change"],
  ])("names the connection and its fix for %s", (_case, overrides, disabled, help, state) => {
    wrapper = mount(AutoResolveMissingConnection, {
      props: {
        run: autoresolveRun({ state, autoresolve: { id: "af-1", name: "Checkout is slow" } }),
        missing: missing(overrides),
      },
      global: { plugins: [i18n, store, router], provide: { store } },
    });

    expect(wrapper.find('[data-test="autoresolve-missing-connection-title"]').text()).toContain(
      "postgres",
    );
    expect(wrapper.find('[data-test="autoresolve-missing-connection-action"]').text()).toBe(
      "End session 4211 (pg_terminate_backend)",
    );
    const add = wrapper.find('[data-test="autoresolve-missing-connection-add"]');
    expect(add.text()).toContain("postgres");
    expect(add.attributes("disabled") !== undefined).toBe(disabled);
    const shownHelp = wrapper.find('[data-test="autoresolve-missing-connection-help"]');
    if (help === null) expect(shownHelp.exists()).toBe(false);
    else expect(shownHelp.text()).toContain(help);
  });

  it("names every alert the saved AutoResolve starts from before the add is sent", async () => {
    const read = deferredReply();
    service.getSaved.mockReturnValue(read.promise);
    await openAdd(SAVED_RUN);

    expect(wrapper!.find(IMPACT).exists()).toBe(false);
    expect(confirm().attributes("disabled")).toBeDefined();

    read.answer(
      savedWith([
        autoresolveSavedTrigger(),
        autoresolveSavedTrigger({ id: "t-2", kind: "incident" }),
        autoresolveSavedTrigger({ id: "t-3", alert_id: "a-slow", alert_name: "Checkout latency" }),
      ]),
    );
    await flushPromises();

    expect(words(IMPACT)).toContain(
      "Impact. Save adds postgres on 2 alerts: Gateway 5xx and Checkout latency. " +
        "Their next runs can ask to make changes through postgres.",
    );
    expect(confirm().attributes("disabled")).toBeUndefined();
    expect(service.addConnection).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<AutoResolveRun>]>([
    ["a run started ad hoc, which changes only itself", { autoresolve: null }],
    ["a saved AutoResolve no alert starts", SAVED_RUN],
  ])("shows no impact for %s", async (_case, run) => {
    service.getSaved.mockResolvedValue(axiosReply(savedWith([])));
    await openAdd(run);

    expect(wrapper!.find('[data-test="autoresolve-add-connection-dialog"]').text()).toContain(
      "postgres",
    );
    expect(wrapper!.find(IMPACT).exists()).toBe(false);
    expect(confirm().attributes("disabled")).toBeUndefined();
  });

  it("holds the add back when the saved AutoResolve cannot be read", async () => {
    service.getSaved.mockRejectedValue({
      response: { status: 404, data: { message: "Saved AutoResolve not found." } },
    });
    await openAdd(SAVED_RUN);

    expect(words('[data-test="autoresolve-add-connection-impact-failed"]')).toContain(
      "Saved AutoResolve not found.",
    );
    expect(confirm().attributes("disabled")).toBeDefined();
  });
});
