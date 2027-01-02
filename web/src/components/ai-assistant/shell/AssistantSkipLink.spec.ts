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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AssistantRuntime } from "@/composables/assistant/runtime";
import { runtimeHandle, setRuntimeHandle } from "@/composables/assistant/runtimeHandle";

import { fakeAssistant, fakeRouter } from "../__tests__/fakeAssistant";
import AssistantSkipLink, { skipTarget } from "./AssistantSkipLink.vue";
import { closeLockedPanel, openLockedPanel } from "./shellHelpers";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const fake: { current: ReturnType<typeof fakeAssistant> | null } = { current: null };

const buildRuntime = () =>
  setRuntimeHandle({ store: fake.current!.store } as unknown as AssistantRuntime);

async function setup(path = "/logs", built = true) {
  fake.current = fakeAssistant();
  setRuntimeHandle(null);
  if (built) buildRuntime();
  const router = fakeRouter();
  await router.push(path);
  const wrapper = mount(AssistantSkipLink, {
    global: { plugins: [router] },
    attachTo: document.body,
  });
  return { wrapper, store: fake.current.store };
}

function sidebarRoot(inner = "") {
  const root = document.createElement("aside");
  root.setAttribute("data-assistant-root", "");
  root.dataset.placement = "sidebar";
  root.tabIndex = -1;
  root.innerHTML = inner;
  document.body.appendChild(root);
  return root;
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  document.body.innerHTML = "";
  closeLockedPanel();
  setRuntimeHandle(null);
});

describe("AssistantSkipLink", () => {
  it("renders only while the sidebar is open, and not on the full view", async () => {
    const { wrapper, store } = await setup();
    expect(wrapper.find('[data-test="assistant-skip-link"]').exists()).toBe(false);
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-skip-link"]').text()).toBe(
      `Skip to ${brandNames.autobot}`,
    );
    expect(
      wrapper.get('[data-test="assistant-skip-link"]').element.parentElement?.className,
    ).toContain("sr-only");
  });

  it("builds no runtime of its own, and appears once one restores an open sidebar", async () => {
    const { wrapper, store } = await setup("/logs", false);
    expect(runtimeHandle().value).toBeNull();
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-skip-link"]').exists()).toBe(false);
    buildRuntime();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-skip-link"]').exists()).toBe(true);
  });

  it("also renders for the locked sidebar", async () => {
    const { wrapper } = await setup();
    openLockedPanel(null);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-skip-link"]').exists()).toBe(true);
  });

  it("jumps to the composer, else the gate's action, else the sidebar root", async () => {
    const plain = sidebarRoot();
    expect(skipTarget()).toBe(plain);
    plain.innerHTML = '<div data-test="assistant-gate-state"><button>Ask</button></div>';
    expect(skipTarget()?.textContent).toBe("Ask");
    plain.innerHTML += "<textarea data-assistant-composer></textarea>";
    expect(skipTarget()?.tagName).toBe("TEXTAREA");
    const { wrapper, store } = await setup();
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    await wrapper.get('[data-test="assistant-skip-link"]').trigger("click");
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
  });
});
