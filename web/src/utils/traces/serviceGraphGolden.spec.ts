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

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { computeTreeLayout } from "./computeTreeLayout";
import {
  convertServiceGraphToNetwork,
  convertServiceGraphToTree,
  getServiceIconDataUrl,
} from "./convertTraceData";
import { buildSyntheticServiceGraph } from "./__fixtures__/syntheticServiceGraph";

// Golden outputs for the service-graph converters on seeded synthetic graphs.
// The hashes pin every key, its order and every float bit; perf work must keep them.

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => {
    if (v === undefined) return "__undefined__";
    if (typeof v === "function") return "__function__";
    if (typeof v === "number" && !Number.isFinite(v)) return `__${v}__`;
    if (typeof v === "number" && Object.is(v, -0)) return "__-0__";
    if (v instanceof Map) return { __map__: Array.from(v.entries()) };
    return v;
  });

const walkTree = (items: any[] | undefined, out: string[]) => {
  for (const item of items ?? []) {
    const fmt = item?.label?.formatter;
    if (typeof fmt === "function") out.push(fmt({ name: item.name }));
    walkTree(item?.children, out);
  }
};

const formatterOutputs = (result: any): string[] => {
  const out: string[] = [];
  const series = result?.options?.series?.[0];
  if (series?.type === "tree") walkTree(series.data, out);
  if (series?.type === "graph") {
    for (const node of series.data) out.push(series.label.formatter({ data: node }));
  }
  return out;
};

const fingerprint = (name: string, value: unknown): string => {
  const text = canonical(value);
  const dumpDir = process.env.SG_GOLDEN_DUMP;
  if (dumpDir) {
    mkdirSync(dumpDir, { recursive: true });
    writeFileSync(`${dumpDir}/${name}.json`, text);
  }
  return `${createHash("sha256").update(text).digest("hex")} ${text.length}`;
};

const golden = (name: string, result: unknown) =>
  fingerprint(name, { result, formatters: formatterOutputs(result) });

const partialPositions = (nodes: { id: string }[]) => {
  const pos = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, i) => {
    if (i % 3 === 0) pos.set(n.id, { x: i * 1.5, y: (i * 7) % 500 });
  });
  return pos;
};

const SIZES = [20, 200, 1000];

// Native sin/cos differ in the last bit across CPUs and the force layout amplifies it,
// so the spec swaps in a series built only from IEEE-exact + - * /.
const portableSin = (x: number): number => {
  const t = x - 2 * Math.PI * Math.round(x / (2 * Math.PI));
  const t2 = t * t;
  let term = t;
  let sum = t;
  for (let i = 1; i <= 12; i++) {
    term = (-term * t2) / (2 * i * (2 * i + 1));
    sum += term;
  }
  return sum;
};

describe("service graph golden output", () => {
  beforeAll(() => {
    vi.spyOn(Math, "sin").mockImplementation(portableSin);
    vi.spyOn(Math, "cos").mockImplementation((x) => portableSin(x + Math.PI / 2));
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    document.body.removeAttribute("style");
  });

  for (const n of SIZES) {
    describe(`N=${n}`, () => {
      const graph = buildSyntheticServiceGraph(n);

      it("computeTreeLayout", () => {
        expect(fingerprint(`tree-layout-${n}`, computeTreeLayout(graph))).toMatchSnapshot();
      });

      it("convertServiceGraphToTree variants", () => {
        const horizontal = convertServiceGraphToTree(graph, "horizontal", true, 700, false);
        const vertical = convertServiceGraphToTree(graph, "vertical", false, 400, true);
        expect(golden(`tree-h-dark-${n}`, horizontal)).toMatchSnapshot();
        expect(golden(`tree-v-light-hl-${n}`, vertical)).toMatchSnapshot();
      });

      it("convertServiceGraphToNetwork layered variants", () => {
        const dark = convertServiceGraphToNetwork(graph, "layered", undefined, true);
        const light = convertServiceGraphToNetwork(
          graph,
          "layered",
          partialPositions(graph.nodes),
          false,
          graph.nodes[0].id,
          1600,
          900,
          true,
        );
        expect(golden(`layered-dark-${n}`, dark)).toMatchSnapshot();
        expect(golden(`layered-light-cached-hl-${n}`, light)).toMatchSnapshot();
      });

      it("convertServiceGraphToNetwork cached-position force", () => {
        const res = convertServiceGraphToNetwork(
          graph,
          "force",
          partialPositions(graph.nodes),
          true,
        );
        expect(golden(`force-cached-${n}`, res)).toMatchSnapshot();
      });

      it("convertServiceGraphToNetwork force layout", { timeout: 600_000 }, () => {
        const dark = convertServiceGraphToNetwork(graph, "force", new Map(), true);
        expect(golden(`force-dark-${n}`, dark)).toMatchSnapshot();
        if (n <= 200) {
          const light = convertServiceGraphToNetwork(
            graph,
            "force",
            undefined,
            false,
            undefined,
            1600,
            900,
            true,
          );
          expect(golden(`force-light-hl-${n}`, light)).toMatchSnapshot();
        }
      });
    });
  }

  it("force layout with duplicate ids and a canvas smaller than its padding", () => {
    const graph = buildSyntheticServiceGraph(30, 11);
    const dup = {
      nodes: [...graph.nodes, ...graph.nodes.slice(0, 3).map((x) => ({ ...x, requests: 5 }))],
      edges: graph.edges,
    };
    const dupRes = convertServiceGraphToNetwork(dup, "force", undefined, true);
    const tiny = convertServiceGraphToNetwork(graph, "force", undefined, true, undefined, 300, 300);
    expect(golden("force-dup-ids", dupRes)).toMatchSnapshot();
    expect(golden("force-tiny-canvas", tiny)).toMatchSnapshot();
  });

  it("resolves theme tokens from the document the same way", () => {
    document.body.style.setProperty("--color-error-500", "#e11d48");
    document.body.style.setProperty("--color-orange-500", "#ea580c");
    document.body.style.setProperty("--color-amber-400", "#facc15");
    document.body.style.setProperty("--color-indigo-300", "#a5b4fc");
    document.body.style.setProperty("--color-indigo-900", "#1e1b4b");
    const graph = buildSyntheticServiceGraph(60, 7);
    const tree = convertServiceGraphToTree(graph, "horizontal", true, 700, true);
    const net = convertServiceGraphToNetwork(
      graph,
      "layered",
      undefined,
      true,
      undefined,
      1200,
      700,
      true,
    );
    expect(golden("tokens-tree", tree)).toMatchSnapshot();
    expect(golden("tokens-layered", net)).toMatchSnapshot();
  });

  it("getServiceIconDataUrl over names, kinds, themes and rings", () => {
    const names = ["redis", "load-generator", "auth_service", "", "planner", "gpt-4o", "x"];
    const kinds = [
      undefined,
      null,
      "",
      "service",
      "database",
      "queue",
      "external",
      "rpc",
      "agent",
      "model",
    ];
    const out: string[] = [];
    for (const name of names)
      for (const kind of kinds)
        for (const dark of [true, false])
          for (const dashed of [true, false])
            out.push(getServiceIconDataUrl(name, dark, dark ? "#10b981" : "#f5222d", kind, dashed));
    expect(fingerprint("icons", out)).toMatchSnapshot();
  });
});
