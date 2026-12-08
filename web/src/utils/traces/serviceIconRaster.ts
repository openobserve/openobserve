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

// Bitmap sides are rounded up to this step, so nearby sizes share one bitmap.
const RASTER_STEP_PX = 128;
// Keeps a highlighted agent node (about 270 CSS px at maximum zoom) sharp up to 2.5x density.
const MAX_RASTER_PX = 2048;
// Icons are keyed by glyph, border colour and theme, so a real graph stays far below this.
const MAX_RASTERS = 512;
// Decoding and PNG encoding run on the main thread, so only a few run at once.
const MAX_ACTIVE_DRAWS = 4;

interface Raster {
  px: number;
  // A blob URL, or the SVG URL itself when rasterizing failed.
  url: string;
}

interface Request {
  // The largest size asked for; a draw in flight may be for a smaller one.
  px: number;
  active: boolean;
}

// SVG data URL -> its bitmap, least recently requested first.
const rasters = new Map<string, Raster>();
// Bitmaps still to draw; they count against the cap so one burst of new icons cannot exceed it.
const requested = new Map<string, Request>();
// Replaced or evicted bitmaps, oldest first, that a live chart may still draw; they count against the cap.
const retired: string[] = [];
const listeners = new Set<(landed: ReadonlySet<string>) => void>();
let landed = new Set<string>();
let activeDraws = 0;
let pumpScheduled = false;

/** Bitmap side that keeps an icon sharp when drawn at `screenPx` CSS pixels on this display. */
export const rasterSizeFor = (screenPx: number): number => {
  const ratio = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
  const needed = Math.ceil((screenPx * ratio) / RASTER_STEP_PX) * RASTER_STEP_PX;
  return Math.min(MAX_RASTER_PX, Math.max(RASTER_STEP_PX, needed));
};

// The bitmap for a node icon once it exists; until then the SVG itself, queued for rasterizing.
// Only charts listening through `onIconsRasterized` can adopt a bitmap, so without one nothing is queued.
export const rasterIconUrl = (svgUrl: string, screenPx = RASTER_STEP_PX): string => {
  if (!listeners.size) return svgUrl;
  const px = rasterSizeFor(screenPx);
  const raster = rasters.get(svgUrl);
  if (raster) {
    rasters.delete(svgUrl);
    rasters.set(svgUrl, raster);
  }
  const request = requested.get(svgUrl);
  if (request) request.px = Math.max(request.px, px);
  else if ((raster?.px ?? 0) < px && reserve(svgUrl)) {
    requested.set(svgUrl, { px, active: false });
    trimRetired();
    schedulePump();
  }
  return raster?.url ?? svgUrl;
};

// Calls `listener` with the SVG URLs whose bitmaps landed, once a burst of drawing settles.
// Bitmaps live while any listener does; the last one leaving frees them all.
export const onIconsRasterized = (
  listener: (landed: ReadonlySet<string>) => void,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) releaseAll();
  };
};

// Makes room for one more entry by evicting the least recently requested bitmaps.
const reserve = (svgUrl: string): boolean => {
  if (rasters.has(svgUrl) || requested.has(svgUrl)) return true;
  for (const [key, raster] of rasters) {
    if (rasters.size + requested.size < MAX_RASTERS) break;
    if (requested.has(key)) continue;
    rasters.delete(key);
    retire(raster, key);
  }
  return rasters.size + requested.size < MAX_RASTERS;
};

const retire = (raster: Raster, svgUrl: string) => {
  if (raster.url !== svgUrl) retired.push(raster.url);
  trimRetired();
};

// A drawn image keeps its decoded bitmap, so freeing an old URL only fails a node drawn afresh from it.
const trimRetired = () => {
  while (retired.length && rasters.size + requested.size + retired.length > MAX_RASTERS)
    URL.revokeObjectURL(retired.shift()!);
};

const releaseAll = () => {
  for (const [svgUrl, raster] of rasters) retire(raster, svgUrl);
  for (const url of retired) URL.revokeObjectURL(url);
  rasters.clear();
  requested.clear();
  retired.length = 0;
  landed = new Set();
};

const schedulePump = () => {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    pump();
  });
};

const pump = () => {
  for (const [svgUrl, request] of requested) {
    if (activeDraws >= MAX_ACTIVE_DRAWS) return;
    if (!request.active) void draw(svgUrl, request);
  }
  if (activeDraws || !landed.size) return;
  const batch = landed;
  landed = new Set();
  for (const listener of listeners) listener(batch);
};

const draw = async (svgUrl: string, request: Request) => {
  const px = request.px;
  request.active = true;
  activeDraws++;
  const url = await drawToBlobUrl(svgUrl, px);
  activeDraws--;
  request.active = false;
  if (requested.get(svgUrl) !== request) {
    // Every listener left while this was drawing.
    if (url !== svgUrl) URL.revokeObjectURL(url);
  } else {
    store(svgUrl, px, url);
    // A larger size asked for meanwhile gets its own draw; a failed icon is never retried.
    if (url === svgUrl || request.px <= px) requested.delete(svgUrl);
  }
  pump();
};

const store = (svgUrl: string, px: number, url: string) => {
  const previous = rasters.get(svgUrl);
  if (url === svgUrl) {
    // A failed redraw keeps the smaller bitmap, recorded at this size so it is not retried.
    rasters.set(svgUrl, { px, url: previous?.url ?? svgUrl });
    return;
  }
  if (previous) retire(previous, svgUrl);
  rasters.set(svgUrl, { px, url });
  landed.add(svgUrl);
};

const loadImage = (src: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });

const drawToBlobUrl = async (svgUrl: string, px: number): Promise<string> => {
  try {
    const image = await loadImage(svgUrl);
    const canvas = document.createElement("canvas");
    canvas.width = px;
    canvas.height = px;
    const context = canvas.getContext("2d");
    if (!context) return svgUrl;
    context.drawImage(image, 0, 0, px, px);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? URL.createObjectURL(blob) : svgUrl;
  } catch {
    // A tainted or undecodable icon keeps drawing from its SVG.
    return svgUrl;
  }
};
