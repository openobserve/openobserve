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
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import AiToolsetOAuthCallback from "./AiToolsetOAuthCallback.vue";

const mountCallback = async (query: Record<string, string>) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/ai/toolsets/oauth/callback", component: AiToolsetOAuthCallback }],
  });
  await router.push({ path: "/ai/toolsets/oauth/callback", query });
  await router.isReady();
  return mount(AiToolsetOAuthCallback, { global: { plugins: [i18n, router] } });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AiToolsetOAuthCallback", () => {
  it("posts the code and state only to its same-origin opener, then closes", async () => {
    const opener = { postMessage: vi.fn() };
    Object.defineProperty(window, "opener", { configurable: true, value: opener });
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    const replaceState = vi.spyOn(window.history, "replaceState");

    const wrapper = await mountCallback({ code: "temporary-code", state: "signed-state" });
    await flushPromises();

    expect(replaceState).toHaveBeenCalledWith({}, document.title, window.location.pathname);
    expect(opener.postMessage).toHaveBeenCalledTimes(1);
    expect(opener.postMessage).toHaveBeenCalledWith(
      { type: "o2-toolset-oauth", code: "temporary-code", state: "signed-state" },
      window.location.origin,
    );
    expect(close).toHaveBeenCalled();
    expect(wrapper.text()).not.toContain("temporary-code");
    expect(wrapper.text()).not.toContain("signed-state");
  });

  it("reports the vendor's error without forwarding other details", async () => {
    const opener = { postMessage: vi.fn() };
    Object.defineProperty(window, "opener", { configurable: true, value: opener });
    vi.spyOn(window, "close").mockImplementation(() => undefined);

    await mountCallback({ error: "access_denied", error_description: "private detail" });
    await flushPromises();

    expect(opener.postMessage).toHaveBeenCalledWith(
      { type: "o2-toolset-oauth", code: "", state: "", error: "access_denied" },
      window.location.origin,
    );
  });

  it("shows an error and posts nothing without an opener or without a code and state", async () => {
    Object.defineProperty(window, "opener", { configurable: true, value: null });
    const noOpener = await mountCallback({ code: "temporary-code", state: "s" });
    await flushPromises();
    expect(noOpener.find('[data-test="ai-toolset-oauth-callback-error"]').exists()).toBe(true);
    expect(noOpener.text()).not.toContain("temporary-code");

    const opener = { postMessage: vi.fn() };
    Object.defineProperty(window, "opener", { configurable: true, value: opener });
    const noState = await mountCallback({ code: "temporary-code" });
    await flushPromises();
    expect(noState.find('[data-test="ai-toolset-oauth-callback-error"]').exists()).toBe(true);
    expect(opener.postMessage).not.toHaveBeenCalled();
  });
});
