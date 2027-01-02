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

import type { Plugin } from "vite";

const FRAME = "layouts/MainLayout.vue";
const PANEL_CHART = "components/dashboards/panels/ChartRenderer.vue";

/** URL path under the app root → the lazy modules that page always renders with; bootPreload.spec.ts checks it against the router. */
export const BOOT_ROUTES: Record<string, string[]> = {
  "": ["views/HomeView.vue"],
  logs: ["plugins/logs/Index.vue"],
  metrics: ["plugins/metrics/explorer/MetricsExplorer.vue"],
  traces: ["plugins/traces/Index.vue"],
  "traces/trace-details": ["plugins/traces/TraceDetails.vue"],
  dashboards: ["views/Dashboards/Dashboards.vue"],
  "dashboards/view": ["views/Dashboards/ViewDashboard.vue", PANEL_CHART],
  alerts: ["components/alerts/AlertList.vue"],
  streams: ["views/LogStream.vue"],
  "pipeline/pipelines": ["views/Functions.vue", "components/pipeline/PipelinesList.vue"],
  "rum/sessions": ["views/RUM/RealUserMonitoring.vue", "views/RUM/AppSessions.vue"],
  reports: ["components/reports/ReportList.vue"],
};

interface BootChunk {
  type: string;
  fileName: string;
  isEntry?: boolean;
  facadeModuleId?: string | null;
  moduleIds?: string[];
  imports?: string[];
  viteMetadata?: { importedCss: Set<string> };
}

// Runs inline in the page before any bundle, so it can use nothing from this module.
function preloadRoute(files: string[], routes: Record<string, number[]>) {
  try {
    if (!localStorage.getItem("userInfo")) return;
  } catch (e) {
    return;
  }
  const path = location.pathname.replace(/^(.*?\/web)?\//, "").replace(/\/+$/, "");
  const wanted = Object.prototype.hasOwnProperty.call(routes, path) ? routes[path] : [];
  for (let i = 0; i < wanted.length; i++) {
    const file = files[wanted[i]];
    const link = document.createElement("link");
    if (/\.css$/.test(file)) {
      link.rel = "preload";
      link.as = "style";
    } else {
      link.rel = "modulepreload";
    }
    link.crossOrigin = "";
    link.href = `./${file}`;
    document.head.appendChild(link);
  }
}

/** The inline script for index.html: every file each boot route loads at once, without what index.html already loads. */
export function bootPreloadScript(
  chunks: BootChunk[],
  routes: Record<string, string[]> = BOOT_ROUTES,
): string {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const chunkOf = (module: string) => {
    const path = `/src/${module}`;
    const has = (id?: string | null) => !!id?.endsWith(path);
    const chunk =
      chunks.find((c) => has(c.facadeModuleId)) ?? chunks.find((c) => c.moduleIds?.some(has));
    if (!chunk) throw new Error(`boot-preload: no chunk holds ${path.slice(1)}`);
    return chunk.fileName;
  };
  const closure = (roots: string[], skip = new Set<string>()) => {
    const out = new Set<string>();
    const queue = [...roots];
    for (const file of queue) {
      const chunk = byFile.get(file);
      if (out.has(file) || skip.has(file) || !chunk) continue;
      out.add(file);
      for (const css of chunk.viteMetadata?.importedCss ?? []) if (!skip.has(css)) out.add(css);
      queue.push(...(chunk.imports ?? []));
    }
    return out;
  };
  const entry = closure(chunks.filter((c) => c.isEntry).map((c) => c.fileName));
  const files: string[] = [];
  const indexOf = (file: string) => {
    const at = files.indexOf(file);
    return at < 0 ? files.push(file) - 1 : at;
  };
  const atOnce = (path: string) => closure([FRAME, ...(routes[path] ?? [])].map(chunkOf), entry);
  const map = Object.fromEntries(
    Object.keys(routes).map((path) => [path, [...atOnce(path)].map(indexOf)]),
  );
  return `(${preloadRoute.toString()})(${[files, map].map((v) => JSON.stringify(v)).join()})`;
}

/** A stylesheet in <head> blocks the first paint; behind the outline it only blocks the app. */
export function stylesAfterOutline(html: string): string {
  const app = '<div id="app"></div>';
  if (!html.includes(app)) throw new Error("boot-preload: index.html has no app element");
  const links: string[] = [];
  const rest = html.replace(/\s*<link rel="stylesheet"[^>]*>/g, (link) => {
    links.push(link.trim());
    return "";
  });
  return rest.replace(app, () => [...links, app].join("\n    "));
}

export function bootPreloadPlugin(): Plugin {
  return {
    name: "boot-preload",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        const chunks = Object.values(bundle ?? {}).filter((c) => c.type === "chunk");
        // Last in <head>: the links resolve against <base> and queue behind the entry's own files.
        return {
          html: stylesAfterOutline(html),
          tags: [{ tag: "script", children: bootPreloadScript(chunks), injectTo: "head" }],
        };
      },
    },
  };
}
