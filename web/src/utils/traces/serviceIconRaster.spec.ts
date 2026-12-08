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

const drawImage = vi.fn();
const createObjectURL = URL.createObjectURL;
const revokeObjectURL = URL.revokeObjectURL;
let failLoads = false;
// While set, image loads wait in `heldLoads` until released.
let holdLoads = false;
let heldLoads: (() => void)[] = [];
let loadsStarted = 0;

class FakeImage {
  onload: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  set src(_value: string) {
    loadsStarted++;
    const finish = () => (failLoads ? this.onerror?.(new Error("decode")) : this.onload?.());
    if (holdLoads) heldLoads.push(finish);
    else queueMicrotask(finish);
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const releaseLoads = async () => {
  const loads = heldLoads;
  heldLoads = [];
  for (const finish of loads) finish();
  await settle();
};

describe("serviceIconRaster", () => {
  let raster: typeof import("./serviceIconRaster");

  beforeEach(async () => {
    vi.resetModules();
    failLoads = false;
    holdLoads = false;
    heldLoads = [];
    loadsStarted = 0;
    drawImage.mockReset();
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
      callback(new Blob(["png"])),
    );
    let next = 0;
    URL.createObjectURL = vi.fn(() => `blob:icon-${next++}`);
    URL.revokeObjectURL = vi.fn();
    raster = await import("./serviceIconRaster");
  });

  afterEach(() => {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("serves the SVG until one bitmap per distinct icon is ready, then the bitmap", async () => {
    const listener = vi.fn();
    raster.onIconsRasterized(listener);
    expect(raster.rasterIconUrl("data:a")).toBe("data:a");
    expect(raster.rasterIconUrl("data:a")).toBe("data:a");
    expect(raster.rasterIconUrl("data:b")).toBe("data:b");
    await settle();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect([...listener.mock.calls[0][0]].sort()).toEqual(["data:a", "data:b"]);
    expect(raster.rasterIconUrl("data:a")).toBe("blob:icon-0");
    expect(raster.rasterIconUrl("data:b")).toBe("blob:icon-1");
    await settle();
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("draws nothing for a chart that cannot adopt bitmaps", async () => {
    expect(raster.rasterIconUrl("data:a")).toBe("data:a");
    await settle();
    expect(loadsStarted).toBe(0);
  });

  it("keeps drawing an icon from its SVG when rasterizing fails, without retrying", async () => {
    failLoads = true;
    const listener = vi.fn();
    const stop = raster.onIconsRasterized(listener);
    raster.rasterIconUrl("data:broken");
    await settle();
    expect(raster.rasterIconUrl("data:broken")).toBe("data:broken");
    await settle();
    expect(loadsStarted).toBe(1);
    expect(drawImage).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it("sizes each bitmap from the display density and the icon's largest on-screen size", async () => {
    raster.onIconsRasterized(() => {});
    vi.stubGlobal("devicePixelRatio", 2);
    expect(raster.rasterSizeFor(20)).toBe(128);
    expect(raster.rasterSizeFor(110 * 3)).toBe(768);
    // A highlighted agent at maximum zoom.
    expect(raster.rasterSizeFor(266 * 3)).toBe(1664);
    expect(raster.rasterSizeFor(5000)).toBe(2048);
    const sizes: number[] = [];
    drawImage.mockImplementation((_image, _x, _y, width) => sizes.push(width));
    raster.rasterIconUrl("data:agent", 266 * 3);
    await settle();
    expect(sizes).toEqual([1664]);
  });

  it("draws one glyph at a time, at the largest size asked for while it was drawing", async () => {
    raster.onIconsRasterized(() => {});
    vi.stubGlobal("devicePixelRatio", 1);
    const sizes: number[] = [];
    drawImage.mockImplementation((_image, _x, _y, width) => sizes.push(width));
    holdLoads = true;
    raster.rasterIconUrl("data:a", 100);
    await settle();
    for (const px of [300, 600, 900]) raster.rasterIconUrl("data:a", px);
    await settle();
    expect(loadsStarted).toBe(1);
    await releaseLoads();
    expect(raster.rasterIconUrl("data:a", 100)).toBe("blob:icon-0");
    expect(loadsStarted).toBe(2);
    await releaseLoads();
    expect(sizes).toEqual([128, 1024]);
    expect(raster.rasterIconUrl("data:a", 900)).toBe("blob:icon-1");
    expect(loadsStarted).toBe(2);
  });

  it("bounds how many icons draw at once", async () => {
    raster.onIconsRasterized(() => {});
    holdLoads = true;
    for (let i = 0; i < 10; i++) raster.rasterIconUrl(`data:${i}`);
    await settle();
    expect(loadsStarted).toBe(4);
    await releaseLoads();
    expect(loadsStarted).toBe(8);
    await releaseLoads();
    await releaseLoads();
    expect(loadsStarted).toBe(10);
    expect(drawImage).toHaveBeenCalledTimes(10);
  });

  it("keeps replaced bitmaps alive while a chart listens and frees every bitmap when the last leaves", async () => {
    vi.stubGlobal("devicePixelRatio", 1);
    const stopFirst = raster.onIconsRasterized(() => {});
    const stopSecond = raster.onIconsRasterized(() => {});
    raster.rasterIconUrl("data:a", 100);
    await settle();
    raster.rasterIconUrl("data:a", 600);
    await settle();
    expect(raster.rasterIconUrl("data:a", 600)).toBe("blob:icon-1");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    stopFirst();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    stopSecond();
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.flat().sort()).toEqual([
      "blob:icon-0",
      "blob:icon-1",
    ]);
    expect(raster.rasterIconUrl("data:a", 600)).toBe("data:a");
  });

  it("frees a bitmap that finishes drawing after the last chart left", async () => {
    const stop = raster.onIconsRasterized(() => {});
    holdLoads = true;
    raster.rasterIconUrl("data:a");
    await settle();
    stop();
    await releaseLoads();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:icon-0");
    raster.onIconsRasterized(() => {});
    expect(raster.rasterIconUrl("data:a")).toBe("data:a");
  });

  it("caps queued and drawn icons together and frees evicted bitmaps once unused", async () => {
    const stop = raster.onIconsRasterized(() => {});
    for (let i = 0; i < 512; i++) raster.rasterIconUrl(`data:${i}`);
    for (let i = 0; i < 200; i++) await settle();
    expect(drawImage).toHaveBeenCalledTimes(512);
    expect(raster.rasterIconUrl("data:512")).toBe("data:512");
    for (let i = 0; i < 5; i++) await settle();
    expect(raster.rasterIconUrl("data:0")).toBe("data:0");
    expect(raster.rasterIconUrl("data:512")).toBe("blob:icon-512");
    // A full cache leaves no room to keep the evicted bitmap for live charts.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:icon-0");
    stop();
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.flat()).toHaveLength(513);
  });

  it("counts replaced bitmaps against the cap, freeing the oldest first", async () => {
    vi.stubGlobal("devicePixelRatio", 1);
    raster.onIconsRasterized(() => {});
    for (let i = 0; i < 510; i++) raster.rasterIconUrl(`data:${i}`);
    for (let i = 0; i < 200; i++) await settle();
    // Each upgrade queues a draw and retires a bitmap, so beside 510 live icons the oldest two go.
    for (const px of [300, 600, 900]) {
      raster.rasterIconUrl("data:0", px);
      await settle();
    }
    expect(raster.rasterIconUrl("data:0", 900)).toBe("blob:icon-512");
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.flat()).toEqual([
      "blob:icon-0",
      "blob:icon-510",
    ]);
  });
});
