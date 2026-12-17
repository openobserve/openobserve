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
import { defineComponent } from "vue";
import i18n from "@/locales";
import { toast } from "@/lib/feedback/Toast/useToast";
import aiToolsets from "@/services/ai_toolsets";
import {
  TOOLSET_OAUTH_POPUP_NAME,
  isAuthorizeUrl,
  useToolsetOAuthConnect,
  type UseToolsetOAuthConnectOptions,
} from "./useToolsetOAuthConnect";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/ai_toolsets", () => ({
  default: { oauthStart: vi.fn(), oauthExchange: vi.fn() },
}));

const STORED = "https://idp.example/oauth/authorize";
const callback = { type: "o2-toolset-oauth", code: "temporary-code", state: "signed" };

/** Same-origin channels in one jsdom window: delivers to every other open instance of the name. */
class FakeBroadcastChannel {
  static open: FakeBroadcastChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    FakeBroadcastChannel.open.push(this);
  }
  postMessage(data: unknown) {
    for (const other of FakeBroadcastChannel.open)
      if (other !== this && other.name === this.name && !other.closed)
        other.onmessage?.(new MessageEvent("message", { data }));
  }
  close() {
    this.closed = true;
    FakeBroadcastChannel.open = FakeBroadcastChannel.open.filter((c) => c !== this);
  }
}

const makePopup = (): Window =>
  ({
    closed: false,
    close: vi.fn(),
    focus: vi.fn(),
    location: { href: "about:blank" },
  }) as unknown as Window;

let popup: Window;
let options: UseToolsetOAuthConnectOptions;
let wrapper: ReturnType<typeof mountHost> | null = null;

const mountHost = () =>
  mount(defineComponent({ setup: () => useToolsetOAuthConnect(options), template: "<div />" }), {
    global: { plugins: [i18n] },
  });

/** What the callback page does: post on the same-origin channel, then close its end. */
const post = (data: unknown) => {
  const sender = new FakeBroadcastChannel("o2-toolset-oauth");
  sender.postMessage(data);
  sender.close();
};

const lastToast = () => vi.mocked(toast).mock.calls.at(-1)?.[0];

const openPopup = async () => {
  wrapper = mountHost();
  await wrapper.vm.open();
  await flushPromises();
};

const realBroadcastChannel = globalThis.BroadcastChannel;

beforeEach(() => {
  FakeBroadcastChannel.open = [];
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  popup = makePopup();
  vi.spyOn(window, "open").mockReturnValue(popup);
  vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
    data: { authorize_url: `${STORED}?client_id=app&state=signed` },
  } as never);
  vi.mocked(aiToolsets.oauthExchange).mockResolvedValue({ data: { connected_as: "bot" } } as never);
  options = {
    org: "org-a",
    toolsetId: () => "ts_1",
    storedAuthorizeUrl: () => STORED,
    onConnected: vi.fn(),
  };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
  vi.stubGlobal("BroadcastChannel", realBroadcastChannel);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("isAuthorizeUrl", () => {
  it("accepts https on the stored authorize URL's origin, whatever the vendor", () => {
    expect(isAuthorizeUrl(`${STORED}?state=1`, STORED)).toBe(true);
    expect(isAuthorizeUrl("https://idp.example/other", "https://idp.example/oauth/authorize")).toBe(
      true,
    );
  });

  it.each([
    ["http://idp.example/oauth/authorize", "downgraded scheme"],
    ["https://evil.example/oauth/authorize", "another host"],
    ["https://idp.example:8443/oauth/authorize", "another port"],
    ["https://idp.example.evil.example/", "a lookalike host"],
    ["javascript:alert(1)", "a script URL"],
    ["not a url", "garbage"],
    ["", "nothing"],
  ])("refuses %s (%s)", (url) => {
    expect(isAuthorizeUrl(url, STORED)).toBe(false);
  });

  it("refuses anything while no authorize URL is stored", () => {
    expect(isAuthorizeUrl(STORED, undefined)).toBe(false);
    expect(isAuthorizeUrl(STORED, "")).toBe(false);
  });
});

describe("useToolsetOAuthConnect", () => {
  it("opens the popup before the start call and sends it to the vendor", async () => {
    await openPopup();
    expect(window.open).toHaveBeenCalledWith("", TOOLSET_OAUTH_POPUP_NAME, expect.any(String));
    expect(aiToolsets.oauthStart).toHaveBeenCalledWith("org-a", "ts_1");
    expect(popup.location.href).toBe(`${STORED}?client_id=app&state=signed`);
  });

  it("closes the popup and reports a start URL outside the vendor origin", async () => {
    vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
      data: { authorize_url: "https://slack.com/oauth/v2/authorize" },
    } as never);
    await openPopup();
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.href).toBe("about:blank");
    expect(lastToast()).toMatchObject({ variant: "error" });
  });

  it("redeems the callback for the org and toolset the popup opened for, then reloads", async () => {
    await openPopup();
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).toHaveBeenCalledWith("org-a", "ts_1", {
      code: "temporary-code",
      state: "signed",
    });
    expect(options.onConnected).toHaveBeenCalled();
  });

  it("closes the popup and the channel, and exchanges nothing, when the form unmounts mid-flow", async () => {
    await openPopup();
    wrapper?.unmount();
    wrapper = null;
    expect(popup.close).toHaveBeenCalled();
    expect(FakeBroadcastChannel.open).toEqual([]);
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).not.toHaveBeenCalled();
  });

  it("reports a failed reload after a successful exchange", async () => {
    vi.mocked(options.onConnected).mockRejectedValue(new Error("offline"));
    await openPopup();
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).toHaveBeenCalledTimes(1);
    expect(lastToast()).toMatchObject({ variant: "error" });
  });

  it.each([
    ["another state", () => post({ ...callback, state: "signed-by-another-tab" })],
    ["a state prefix", () => post({ ...callback, state: "sign" })],
    ["an error without the state", () => post({ ...callback, code: "", state: "", error: "x" })],
    ["an error with another state", () => post({ ...callback, code: "", state: "o", error: "x" })],
    [
      "a different message",
      () => post({ type: "openobserve:slack-oauth", code: "c", state: "signed" }),
    ],
    ["an empty callback", () => post({ type: "o2-toolset-oauth", code: "", state: "" })],
  ])("ignores a message with %s", async (_name, send) => {
    await openPopup();
    send();
    await flushPromises();
    expect(aiToolsets.oauthExchange).not.toHaveBeenCalled();
  });

  it("toasts a denial without exchanging", async () => {
    await openPopup();
    post({ type: "o2-toolset-oauth", code: "", state: "signed", error: "access_denied" });
    await flushPromises();
    expect(aiToolsets.oauthExchange).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ variant: "error" });
  });

  it("refuses an authorize URL without a state", async () => {
    vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
      data: { authorize_url: STORED },
    } as never);
    await openPopup();
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.href).toBe("about:blank");
    expect(lastToast()).toMatchObject({ variant: "error" });
    expect(FakeBroadcastChannel.open).toEqual([]);
  });

  it("exchanges once when the callback arrives twice", async () => {
    await openPopup();
    post(callback);
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).toHaveBeenCalledTimes(1);
  });

  it("keeps listening after a cut-off popup reports closed, and frees Connect", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    await openPopup();
    // A COOP page in the redirect chain makes the popup look closed while the user signs in.
    (popup as { closed: boolean }).closed = true;
    vi.advanceTimersByTime(5_000);
    expect(wrapper?.vm.connecting).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5 * 60_000);
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).toHaveBeenCalledTimes(1);
    expect(aiToolsets.oauthExchange).toHaveBeenCalledWith("org-a", "ts_1", {
      code: "temporary-code",
      state: "signed",
    });
    expect(lastToast()).toMatchObject({ variant: "success" });
  });

  it("stops listening once the state has expired", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    await openPopup();
    (popup as { closed: boolean }).closed = true;
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(FakeBroadcastChannel.open).toEqual([]);
    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).not.toHaveBeenCalled();
  });

  it("takes only the retry's state after Connect is chosen again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    await openPopup();
    (popup as { closed: boolean }).closed = true;
    vi.advanceTimersByTime(5_000);

    popup = makePopup();
    vi.mocked(window.open).mockReturnValue(popup);
    vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
      data: { authorize_url: `${STORED}?client_id=app&state=signed-2` },
    } as never);
    await wrapper?.vm.open();
    await flushPromises();
    expect(FakeBroadcastChannel.open).toHaveLength(1);

    post(callback);
    await flushPromises();
    expect(aiToolsets.oauthExchange).not.toHaveBeenCalled();

    post({ ...callback, state: "signed-2" });
    await flushPromises();
    expect(aiToolsets.oauthExchange).toHaveBeenCalledTimes(1);
    expect(aiToolsets.oauthExchange).toHaveBeenCalledWith("org-a", "ts_1", {
      code: "temporary-code",
      state: "signed-2",
    });
  });

  it("toasts a failed exchange and does not reload", async () => {
    vi.mocked(aiToolsets.oauthExchange).mockRejectedValue(new Error("bad state"));
    await openPopup();
    post(callback);
    await flushPromises();
    expect(options.onConnected).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ variant: "error" });
  });

  it.each([
    ["start", () => vi.mocked(aiToolsets.oauthStart)],
    ["exchange", () => vi.mocked(aiToolsets.oauthExchange)],
  ])("hands a 403 on %s to onForbidden, not the settings toast", async (step, call) => {
    call().mockRejectedValue({ response: { status: 403 } });
    options.onForbidden = vi.fn();
    await openPopup();
    if (step === "exchange") {
      post(callback);
      await flushPromises();
    }
    expect(options.onForbidden).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalled();
    expect(wrapper?.vm.connecting).toBe(false);
  });

  it("does nothing without a saved toolset, and reports a blocked popup", async () => {
    options.toolsetId = () => undefined;
    wrapper = mountHost();
    await wrapper.vm.open();
    expect(window.open).not.toHaveBeenCalled();

    options.toolsetId = () => "ts_1";
    vi.spyOn(window, "open").mockReturnValue(null);
    await wrapper.vm.open();
    expect(aiToolsets.oauthStart).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ variant: "error" });
  });
});
