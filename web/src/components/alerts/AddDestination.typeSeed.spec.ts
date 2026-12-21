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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";
import { RouterView, createMemoryHistory, createRouter, type Router } from "vue-router";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import OForm from "@/lib/forms/Form/OForm.vue";
import { readEditorDraft, type EditorDraftScope } from "@/utils/drafts/editorDraftStore";
import { byTest, click, clickRestore } from "@/test/unit/helpers/draftDom";
import destinationService from "@/services/alert_destination";
import AddDestination from "./AddDestination.vue";

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      update: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      test: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      getWithRevision: vi.fn(),
    },
  });
});
vi.mock("@/services/users", () => ({
  default: {
    orgUsers: vi.fn().mockResolvedValue({ data: { data: [] } }),
    getRoles: vi.fn().mockResolvedValue({ data: [] }),
  },
}));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

interface DestinationForm {
  state: { values: Record<string, unknown> };
  setFieldValue: (k: string, v: unknown) => void;
}

const newScope: EditorDraftScope = {
  kind: "alert_destination",
  org: "default",
  entityId: null,
  userEmail: "example@gmail.com",
};

let router: Router;
let wrapper: VueWrapper | null = null;
let editorProps: Record<string, unknown> = {};

const EditorRoute = defineComponent({
  setup() {
    return () =>
      h(AddDestination, { templates: [], destination: null, isAlerts: true, ...editorProps });
  },
});

async function mountAt(query: Record<string, string>, props: Record<string, unknown> = {}) {
  editorProps = props;
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/alert-destinations", name: "alertDestinations", component: EditorRoute },
      { path: "/alert-templates", name: "alertTemplates", component: { render: () => h("div") } },
    ],
  });
  await router.push({ name: "alertDestinations", query: { action: "add", ...query } });
  wrapper = mount(
    { render: () => h(RouterView) },
    {
      attachTo: document.body,
      global: {
        plugins: [i18n, store, router],
        stubs: {
          PrebuiltDestinationSelector: true,
          AddUser: true,
          DestinationPreview: true,
          SlackDestinationSetup: true,
          SlackAppDestinationForm: true,
        },
      },
    },
  );
  await flushPromises();
}

const form = () =>
  (
    wrapper!.findComponent(AddDestination).findComponent(OForm).vm as unknown as {
      form: DestinationForm;
    }
  ).form;
const chosen = () => form().state.values.destination_type;

describe("AddDestination type from the URL", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("opens on the named type with that type's own template", async () => {
    await mountAt({ type: "pagerduty" });
    expect(chosen()).toBe("pagerduty");
    expect(form().state.values.template).toBe("prebuilt_pagerduty");
  });

  it("takes every listed type, Custom and Email included", async () => {
    await mountAt({ type: "email" });
    expect(chosen()).toBe("email");
    wrapper!.unmount();
    await mountAt({ type: "custom" });
    expect(chosen()).toBe("custom");
  });

  it("leaves the picker alone for an unknown type and for the Slack app while it is unavailable", async () => {
    await mountAt({ type: "carrier-pigeon" });
    expect(chosen()).toBe("");
    wrapper!.unmount();
    await mountAt({ type: "slack_app" });
    expect(chosen()).toBe("");
  });

  it("does nothing for an existing destination or a pipeline destination", async () => {
    await mountAt({ type: "jira" }, { isAlerts: false });
    expect(chosen()).toBe("");
    wrapper!.unmount();
    const saved = { name: "d", type: "http", url: "https://x.example", method: "post" };
    vi.mocked(destinationService.getWithRevision).mockResolvedValue({
      destination: saved,
      revision: '"r0"',
    });
    await mountAt({ type: "jira" }, { destination: saved });
    expect(chosen()).not.toBe("jira");
  });

  it("switches type when the URL changes while the form is open", async () => {
    await mountAt({ type: "jira" });
    await router.push({ name: "alertDestinations", query: { action: "add", type: "opsgenie" } });
    await flushPromises();
    expect(chosen()).toBe("opsgenie");
    await router.push({ name: "alertDestinations", query: { action: "add", type: "nope" } });
    await flushPromises();
    expect(chosen()).toBe("opsgenie");
  });

  it("re-applies a repeat pick whose URL already names the type once the picker is back", async () => {
    await mountAt({ type: "jira" });
    form().setFieldValue("destination_type", "");
    await flushPromises();
    expect(chosen()).toBe("");
    await router.push({
      name: "alertDestinations",
      query: { action: "add", type: "jira", palette_intent: "a" },
    });
    await flushPromises();
    expect(chosen()).toBe("jira");
    expect(router.currentRoute.value.query).toEqual({ action: "add", type: "jira" });
  });

  it("never resets a half-filled form when the URL names another type", async () => {
    await mountAt({ type: "custom" });
    form().setFieldValue("url", "https://half.example/hook");
    await router.push({ name: "alertDestinations", query: { action: "add", type: "jira" } });
    await flushPromises();
    expect(chosen()).toBe("custom");
    expect(form().state.values.url).toBe("https://half.example/hook");
  });

  it("never replaces a type the user picked by hand", async () => {
    await mountAt({});
    form().setFieldValue("destination_type", "custom");
    form().setFieldValue("url", "https://picked.example/hook");
    await router.push({ name: "alertDestinations", query: { action: "add", type: "jira" } });
    await flushPromises();
    expect(chosen()).toBe("custom");
    expect(form().state.values.url).toBe("https://picked.example/hook");
  });

  it("waits for the draft choice: Continue keeps the draft's type, Start fresh takes the link's", async () => {
    await mountAt({});
    window.dispatchEvent(new Event("pointerdown"));
    form().setFieldValue("destination_type", "custom");
    form().setFieldValue("name", "ops_hook");
    await nextTick();
    window.dispatchEvent(new Event("pagehide"));
    expect(readEditorDraft(newScope)).not.toBeNull();

    wrapper!.unmount();
    await mountAt({ type: "jira" });
    expect(byTest("editor-draft-restore-dialog")).not.toBeNull();
    click("editor-draft-continue");
    await flushPromises();
    expect(chosen()).toBe("custom");

    wrapper!.unmount();
    await mountAt({ type: "jira" });
    clickRestore("o-dialog-secondary-btn");
    await flushPromises();
    expect(chosen()).toBe("jira");
  });
});
