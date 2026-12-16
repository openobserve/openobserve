// Chart text is drawn on canvas and has no DOM, so these record what each canvas's last frame drew.

/** Records each canvas's last-frame fillText boxes; call before navigating. */
async function recordCanvasText(page) {
  await page.addInitScript(() => {
    const frames = new Map();
    window.__e2eCanvasText = frames;
    const proto = CanvasRenderingContext2D.prototype;
    const clearRect = proto.clearRect;
    proto.clearRect = function (x, y, w, h) {
      if (x <= 0 && y <= 0 && w >= this.canvas.width && h >= this.canvas.height)
        frames.set(this.canvas, []);
      return clearRect.apply(this, arguments);
    };
    const fillText = proto.fillText;
    proto.fillText = function (text, x, y) {
      try {
        const m = this.getTransform();
        const t = this.measureText(text);
        const corners = [
          [x - t.actualBoundingBoxLeft, y - t.actualBoundingBoxAscent],
          [x + t.actualBoundingBoxRight, y - t.actualBoundingBoxAscent],
          [x + t.actualBoundingBoxRight, y + t.actualBoundingBoxDescent],
          [x - t.actualBoundingBoxLeft, y + t.actualBoundingBoxDescent],
        ].map(([px, py]) => [m.a * px + m.c * py + m.e, m.b * px + m.d * py + m.f]);
        if (!frames.has(this.canvas)) frames.set(this.canvas, []);
        frames.get(this.canvas).push({
          text: String(text),
          corners,
          rotated: Math.abs(m.b) > 1e-6,
        });
      } catch {
        // a failed measurement must never break the chart's own drawing
      }
      return fillText.apply(this, arguments);
    };
  });
}

/** Per visible chart canvas: its drawn texts as page-pixel polygons. */
async function canvasTextBoxes(page) {
  return page.evaluate(() =>
    [...(window.__e2eCanvasText?.entries() ?? [])]
      .filter(([c]) => c.isConnected && c.getBoundingClientRect().width > 0)
      .map(([c, texts]) => {
        const r = c.getBoundingClientRect();
        const sx = r.width / c.width;
        const sy = r.height / c.height;
        return texts.map((t) => ({
          ...t,
          corners: t.corners.map(([x, y]) => [r.x + x * sx, r.y + y * sy]),
        }));
      }),
  );
}

/** Date-time texts drawn on visible chart canvases. */
async function canvasDateTimeTexts(page) {
  return page.evaluate(() =>
    [...(window.__e2eCanvasText?.entries() ?? [])]
      .filter(([canvas]) => canvas.isConnected && canvas.getBoundingClientRect().width > 0)
      .flatMap(([, texts]) => texts.map((t) => String(t.text)))
      .filter((text) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(text)),
  );
}

/** Date-time texts drawn wholly inside `area`'s box; [] while `area` has no box. */
async function canvasDateTimeTextsWithin(page, area) {
  const boxes = await canvasTextBoxes(page);
  const box = await area.boundingBox();
  if (!box) return [];
  const inside = ([x, y]) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
  return boxes
    .flat()
    .filter((t) => t.corners.every(inside) && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(t.text))
    .map((t) => t.text);
}

module.exports = { recordCanvasText, canvasTextBoxes, canvasDateTimeTexts, canvasDateTimeTextsWithin };
