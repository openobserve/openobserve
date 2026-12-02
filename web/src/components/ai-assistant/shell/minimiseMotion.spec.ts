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

import { flyIntoTab, growFromOrigin, noteRestoreOrigin, pulseTab } from "./minimiseMotion";

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;

let animate: ReturnType<typeof vi.fn>;
let reduced = false;

function el(box: DOMRect): HTMLElement {
  const node = document.createElement("div");
  node.getBoundingClientRect = () => box;
  node.animate = animate as never;
  document.body.append(node);
  return node;
}

function tab(box: DOMRect): HTMLElement {
  const node = document.createElement("button");
  node.dataset.test = "assistant-minimised-focus";
  node.getBoundingClientRect = () => box;
  node.animate = animate as never;
  document.body.append(node);
  return node;
}

beforeEach(() => {
  reduced = false;
  animate = vi.fn(() => ({ finished: Promise.resolve(), cancel: vi.fn(), finish: vi.fn() }));
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("flyIntoTab", () => {
  it("moves and scales the window onto the tab with ease-in, then waits for it", async () => {
    tab(rect(900, 760, 56, 16));
    const win = el(rect(100, 100, 400, 500));
    const flight = await flyIntoTab(win);
    const [frames, options] = animate.mock.calls[0];
    expect(options).toMatchObject({ duration: 280, fill: "forwards" });
    expect(options.easing).toContain("cubic-bezier");
    expect(frames.at(-1)).toMatchObject({ opacity: 0 });
    expect(frames.at(-1).transform).toContain("translate(");
    expect(win.inert).toBe(true);
    flight.release();
    expect(win.inert).toBe(false);
  });

  it("only fades under reduced motion, with no transform", async () => {
    reduced = true;
    tab(rect(900, 760, 56, 16));
    await flyIntoTab(el(rect(100, 100, 400, 500)));
    const [frames, options] = animate.mock.calls[0];
    expect(options.duration).toBe(120);
    expect(frames.some((frame: Keyframe) => "transform" in frame)).toBe(false);
  });

  it("shrinks in place when the tab is not on screen", async () => {
    tab(rect(0, 0, 0, 0));
    await flyIntoTab(el(rect(100, 100, 400, 500)));
    const frames = animate.mock.calls[0][0];
    expect(frames.at(-1).transform).toBe("scale(0.9)");
  });

  it("still finishes when the browser has no element.animate", async () => {
    const win = document.createElement("div");
    document.body.append(win);
    await expect(flyIntoTab(win)).resolves.toHaveProperty("release");
  });
});

describe("pulseTab", () => {
  it("rings the tab for 600ms after a flight landed, with the assistant primary token", async () => {
    const target = tab(rect(900, 760, 56, 16));
    await flyIntoTab(el(rect(100, 100, 400, 500)));
    animate.mockClear();
    pulseTab(target);
    const [frames, options] = animate.mock.calls[0];
    expect(options.duration).toBe(600);
    expect(JSON.stringify(frames)).toContain("--color-assistant-primary");
  });

  it("pulses briefly, without scaling, under reduced motion", async () => {
    reduced = true;
    const target = tab(rect(900, 760, 56, 16));
    await flyIntoTab(el(rect(100, 100, 400, 500)));
    animate.mockClear();
    pulseTab(target);
    const [frames, options] = animate.mock.calls[0];
    expect(options.duration).toBe(300);
    expect(frames.some((frame: Keyframe) => "transform" in frame)).toBe(false);
  });

  it("stays still for a chat that was minimised before the page loaded", () => {
    pulseTab(tab(rect(900, 760, 56, 16)));
    expect(animate).not.toHaveBeenCalled();
  });

  it("rings only once per landing", async () => {
    const target = tab(rect(900, 760, 56, 16));
    await flyIntoTab(el(rect(100, 100, 400, 500)));
    animate.mockClear();
    pulseTab(target);
    pulseTab(target);
    expect(animate).toHaveBeenCalledTimes(1);
  });
});

describe("growFromOrigin", () => {
  it("grows from the tab in 200ms", () => {
    noteRestoreOrigin("s1", rect(900, 760, 56, 16));
    growFromOrigin("s1", el(rect(100, 100, 400, 500)));
    expect(animate.mock.calls[0][1]).toMatchObject({ duration: 200 });
  });

  it("scales up in place when the origin is off screen", () => {
    noteRestoreOrigin("s2", rect(0, 0, 0, 0));
    growFromOrigin("s2", el(rect(100, 100, 400, 500)));
    expect(animate.mock.calls[0][0][0].transform).toBe("scale(0.9)");
  });

  it("does nothing without a recorded origin", () => {
    growFromOrigin("none", el(rect(100, 100, 400, 500)));
    expect(animate).not.toHaveBeenCalled();
  });
});
