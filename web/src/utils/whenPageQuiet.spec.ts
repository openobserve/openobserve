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
import { whenPageQuiet } from "./whenPageQuiet";

const observers: FakeObserver[] = [];
class FakeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(public notify: () => void) {
    observers.push(this);
  }
}
const downloadFinishes = () =>
  observers.forEach((o) => !o.disconnect.mock.calls.length && o.notify());

describe("whenPageQuiet", () => {
  const idle = vi.fn((run: () => void) => run());

  beforeEach(() => {
    vi.useFakeTimers();
    observers.length = 0;
    idle.mockClear();
    vi.stubGlobal("PerformanceObserver", FakeObserver);
    vi.stubGlobal("requestIdleCallback", idle);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("waits while the page's downloads keep finishing, although the browser is idle", () => {
    const run = vi.fn();
    whenPageQuiet(run);
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(900);
      downloadFinishes();
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(observers[0].observe).toHaveBeenCalledWith({ type: "resource" });
  });

  it("runs after ten seconds on a page that never stops loading", () => {
    const run = vi.fn();
    whenPageQuiet(run);
    for (let t = 0; t < 9_900; t += 300) {
      vi.advanceTimersByTime(300);
      downloadFinishes();
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("runs at the deadline although the browser is never idle", () => {
    vi.stubGlobal("requestIdleCallback", vi.fn());
    const run = vi.fn();
    whenPageQuiet(run);
    vi.advanceTimersByTime(8_900);
    downloadFinishes();
    vi.advanceTimersByTime(1_099);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run again when the idle moment comes after the deadline", () => {
    let whenIdle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => ((whenIdle = cb), 1));
    const run = vi.fn();
    whenPageQuiet(run);
    vi.advanceTimersByTime(10_000);
    whenIdle!();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never runs once cancelled, neither from a timer nor from an idle callback", () => {
    let whenIdle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => ((whenIdle = cb), 1));
    const run = vi.fn();
    whenPageQuiet(run)();
    vi.advanceTimersByTime(20_000);
    expect(whenIdle).toBeUndefined();
    const cancel = whenPageQuiet(run);
    vi.advanceTimersByTime(1000);
    cancel();
    whenIdle!();
    vi.advanceTimersByTime(20_000);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for an idle moment when the observer refuses to watch", () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        observe() {
          throw new TypeError("unsupported entry type");
        }
        disconnect = disconnect;
      },
    );
    const run = vi.fn();
    expect(() => whenPageQuiet(run)).not.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs once, and stops watching", () => {
    const run = vi.fn();
    whenPageQuiet(run);
    vi.advanceTimersByTime(1000);
    downloadFinishes();
    vi.advanceTimersByTime(30_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(observers[0].disconnect).toHaveBeenCalled();
  });

  it("still waits for an idle moment once the page is quiet", () => {
    let whenIdle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => ((whenIdle = cb), 1));
    const run = vi.fn();
    whenPageQuiet(run);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    whenIdle!();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("waits only for an idle moment in a browser that cannot watch downloads", () => {
    vi.stubGlobal("PerformanceObserver", undefined);
    whenPageQuiet(vi.fn());
    expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: 3000 });
  });

  it("falls back to a timer in a browser without idle callbacks", () => {
    vi.stubGlobal("PerformanceObserver", undefined);
    vi.stubGlobal("requestIdleCallback", undefined);
    const run = vi.fn();
    whenPageQuiet(run);
    vi.advanceTimersByTime(1500);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
