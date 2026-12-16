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

import { beforeEach, describe, expect, it, vi } from "vitest";

const sdkLoads = vi.hoisted(() => vi.fn());
const rum = vi.hoisted(() => ({ setViewName: vi.fn(), setUser: vi.fn() }));

vi.mock("@openobserve/browser-rum", () => {
  sdkLoads();
  return { openobserveRum: rum };
});
vi.mock("@openobserve/browser-logs", () => ({ openobserveLogs: {} }));

// The loaded SDK is module state, so each case gets a fresh module.
const loadModule = () => import("./rumSdk");

beforeEach(() => {
  vi.resetModules();
  sdkLoads.mockClear();
  rum.setViewName.mockReset();
  rum.setUser.mockReset();
});

describe("rumSdk", () => {
  it("holds calls without loading the SDK until it is asked to load", async () => {
    const { callRum } = await loadModule();

    callRum((sdk) => sdk.setViewName("logs"));

    expect(sdkLoads).not.toHaveBeenCalled();
    expect(rum.setViewName).not.toHaveBeenCalled();
  });

  it("starts the SDK, then replays the held calls in call order", async () => {
    const { callRum, loadRumSdks } = await loadModule();
    const order: string[] = [];
    rum.setViewName.mockImplementation(() => order.push("view"));
    rum.setUser.mockImplementation(() => order.push("user"));
    callRum((sdk) => sdk.setViewName("logs"));
    callRum((sdk) => sdk.setUser({ id: "a" }));
    callRum((sdk) => sdk.setViewName("alerts"));

    await loadRumSdks(() => order.push("start"));

    expect(order).toEqual(["start", "view", "user", "view"]);
    expect(rum.setViewName.mock.calls).toEqual([["logs"], ["alerts"]]);
  });

  it("runs a call at once once the SDK has loaded", async () => {
    const { callRum, loadRumSdks } = await loadModule();
    await loadRumSdks(() => {});

    callRum((sdk) => sdk.setViewName("logs"));

    expect(rum.setViewName).toHaveBeenCalledWith("logs");
  });

  it("replays nothing twice when the SDK is loaded again", async () => {
    const { callRum, loadRumSdks } = await loadModule();
    callRum((sdk) => sdk.setViewName("logs"));

    await loadRumSdks(() => {});
    await loadRumSdks(() => {});

    expect(rum.setViewName).toHaveBeenCalledTimes(1);
  });

  it("keeps replaying after one call throws", async () => {
    const { callRum, loadRumSdks } = await loadModule();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    rum.setViewName.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    callRum((sdk) => sdk.setViewName("logs"));
    callRum((sdk) => sdk.setUser({ id: "a" }));

    await loadRumSdks(() => {});

    expect(rum.setUser).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("keeps the latest 500 calls, as the SDK does for calls made before init", async () => {
    const { callRum, loadRumSdks } = await loadModule();
    for (let i = 0; i < 600; i++) callRum((sdk) => sdk.setViewName(String(i)));

    await loadRumSdks(() => {});

    expect(rum.setViewName).toHaveBeenCalledTimes(500);
    expect(rum.setViewName).toHaveBeenNthCalledWith(1, "100");
    expect(rum.setViewName).toHaveBeenLastCalledWith("599");
  });
});
