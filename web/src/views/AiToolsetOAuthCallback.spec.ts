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
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import AiToolsetOAuthCallback from "./AiToolsetOAuthCallback.vue";

/** Same-origin channels in one jsdom window: delivers to every other open instance of the name. */
class FakeBroadcastChannel {
  static open: FakeBroadcastChannel[] = [];
  static posted: unknown[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    FakeBroadcastChannel.open.push(this);
  }
  postMessage(data: unknown) {
    FakeBroadcastChannel.posted.push(data);
    for (const other of FakeBroadcastChannel.open)
      if (other !== this && other.name === this.name && !other.closed)
        other.onmessage?.(new MessageEvent("message", { data }));
  }
  close() {
    this.closed = true;
    FakeBroadcastChannel.open = FakeBroadcastChannel.open.filter((c) => c !== this);
  }
}

const mountCallback = async (query: Record<string, string>) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/ai/toolsets/oauth/callback", component: AiToolsetOAuthCallback }],
  });
  await router.push({ path: "/ai/toolsets/oauth/callback", query });
  await router.isReady();
  return mount(AiToolsetOAuthCallback, { global: { plugins: [i18n, router] } });
};

const realBroadcastChannel = globalThis.BroadcastChannel;

beforeEach(() => {
  FakeBroadcastChannel.open = [];
  FakeBroadcastChannel.posted = [];
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  // A COOP page in the vendor's redirect chain leaves the popup without an opener.
  Object.defineProperty(window, "opener", { configurable: true, value: null });
});

afterEach(() => {
  vi.stubGlobal("BroadcastChannel", realBroadcastChannel);
  vi.restoreAllMocks();
});

describe("AiToolsetOAuthCallback", () => {
  it("hands the code and state over the channel without an opener, then closes", async () => {
    const listener = new FakeBroadcastChannel("o2-toolset-oauth");
    const received = vi.fn();
    listener.onmessage = (event) => received(event.data);
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    const replaceState = vi.spyOn(window.history, "replaceState");

    const wrapper = await mountCallback({ code: "temporary-code", state: "signed-state" });
    await flushPromises();

    expect(replaceState).toHaveBeenCalledWith({}, document.title, window.location.pathname);
    expect(received).toHaveBeenCalledTimes(1);
    expect(received).toHaveBeenCalledWith({
      type: "o2-toolset-oauth",
      code: "temporary-code",
      state: "signed-state",
    });
    expect(FakeBroadcastChannel.open).toEqual([listener]);
    expect(close).toHaveBeenCalled();
    expect(wrapper.find('[data-test="ai-toolset-oauth-callback-error"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("temporary-code");
    expect(wrapper.text()).not.toContain("signed-state");
  });

  it("reports the vendor's error with its state, without forwarding other details", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);

    await mountCallback({
      error: "access_denied",
      error_description: "private detail",
      state: "signed-state",
    });
    await flushPromises();

    expect(FakeBroadcastChannel.posted).toEqual([
      { type: "o2-toolset-oauth", code: "", state: "signed-state", error: "access_denied" },
    ]);
    expect(close).toHaveBeenCalled();
  });

  it.each([
    ["a code without a state", { code: "temporary-code" }],
    ["an error without a state", { error: "access_denied" }],
    ["a state without a code or error", { state: "signed-state" }],
  ])("shows an error and posts nothing for %s", async (_name, query) => {
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    const wrapper = await mountCallback(query);
    await flushPromises();
    expect(wrapper.find('[data-test="ai-toolset-oauth-callback-error"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("temporary-code");
    expect(FakeBroadcastChannel.posted).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });
});
