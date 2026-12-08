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

import { fileURLToPath, URL } from "node:url";
import { spawn } from "node:child_process";

import { defineConfig, loadEnv } from "vite";

import { assistantBundlePlugin } from "./scripts/assistantBundlePlugin";

// Runs `node <scriptPath>` as a child process and resolves when it finishes.
// We use spawn (not execFileSync/execFile) for two reasons:
//   - stdio: "inherit" streams the script's logs straight to the terminal so a
//     slow/failed fetch is visible instead of looking like a silent hang.
//   - it's async, so awaiting it doesn't block Vite's event loop synchronously.
// spawn is event-based, so we wrap it in a Promise: resolve on exit code 0,
// reject otherwise — the rejection propagates out of the async config hook and
// FAILS the build (this is what makes DS_CONTENT_STRICT actually abort).
const runNode = (scriptPath: string, env: NodeJS.ProcessEnv): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("node", [scriptPath], { stdio: "inherit", env });
    child.on("error", reject); // process could not be started at all
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`fetch-datasource-content exited with ${code}`)),
    );
  });
import vue from "@vitejs/plugin-vue";
import vueJsx from "@vitejs/plugin-vue-jsx";
import nodePolyfills from "rollup-plugin-node-polyfills";
import { NodeGlobalsPolyfillPlugin } from "@esbuild-plugins/node-globals-polyfill";
import path from "path";
import dotenv from "dotenv";
import fs from "fs-extra";
import { visualizer } from "rollup-plugin-visualizer";
import "dotenv/config";

import istanbul from "vite-plugin-istanbul";
import monacoEditorPlugin from "vite-plugin-monaco-editor";
import Icons from "unplugin-icons/vite";

// Load environment variables from the appropriate .env file
if (process.env.NODE_ENV === "production") {
  dotenv.config({ path: ".env.production" });
} else if (process.env.NODE_ENV === "devcloud") {
  dotenv.config({ path: ".env.devcloud" });
} else {
  dotenv.config();
}

const isTesting = process.env.NODE_ENV === "test";

let buildTime = Date.now();

const enterpriseResolverPlugin = {
  name: "enterprise-resolver",
  async resolveId(source: string) {
    if (source.startsWith("@zo/")) {
      const fileName = source.replace("@zo/", "");

      const enterprisePath = path.resolve(__dirname, `./src/enterprise/${fileName}`);
      const defaultPath = path.resolve(__dirname, `./src/${fileName}`);

      if (process.env.VITE_OPENOBSERVE_CLOUD == "true" && (await fs.pathExists(enterprisePath))) {
        return enterprisePath;
      }

      return defaultPath;
    }

    return undefined;
  },
};

// The Geist fonts are vendored and get compiled into the OpenObserve binary
// with the rest of dist/, and the OFL requires its text to travel with them.
// Vite only emits assets that are imported, so the license is copied explicitly.
const fontLicensePlugin = {
  name: "font-license",
  apply: "build" as const,
  generateBundle() {
    const src = path.resolve(__dirname, "src/styles/fonts/OFL.txt");
    (this as any).emitFile({
      type: "asset",
      fileName: "fonts/OFL.txt",
      source: fs.readFileSync(src, "utf8"),
    });
  },
};

// `en-US.json?without=a,b` is the file without those top-level keys and `en-US.json?block=a` is key `a`
// alone, so a block can leave the entry chunk while en-US.json stays the one translation source.
// `en-US.json?core` is only the keys the entry and MainLayout code name, so the shell paints before the rest arrives.
const EN_US_CORE_PLACEHOLDER = "__O2_EN_US_CORE__";
let localeBlocksIsBuild = false;
type GraphCtx = {
  getModuleIds(): IterableIterator<string>;
  getModuleInfo(id: string): {
    code: string | null;
    importedIds: readonly string[];
    dynamicallyImportedIds: readonly string[];
  } | null;
};
const enUsCoreMessages = (ctx: GraphCtx, file: string) => {
  const all = JSON.parse(fs.readFileSync(file, "utf8"));
  const ids = [...ctx.getModuleIds()];
  const seen = new Set<string>();
  const stack = ids.filter(
    (m) => m.endsWith("/src/main.ts") || m.endsWith("/src/layouts/MainLayout.vue"),
  );
  // Async components the layout and header render early (banner, return bar, assistant button) need their keys too.
  const early = (m: string) =>
    m.includes("/src/layouts/MainLayout.vue") || m.includes("/src/components/Header.vue");
  for (const m of ids.filter(early)) {
    const code = ctx.getModuleInfo(m)?.code ?? "";
    for (const [, spec] of code.matchAll(/import\(\s*["'`]([^"'`]+\.vue)["'`]/g)) {
      const tail = spec.replace(/^(@\/|(\.\.?\/)+)/, "");
      stack.push(
        ...ids.filter((x) =>
          x.endsWith(spec.startsWith("@/") ? `/src/${tail}` : `/${tail.split("/").pop()}`),
        ),
      );
    }
  }
  while (stack.length) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(ctx.getModuleInfo(id)?.importedIds ?? []));
  }
  const get = (path: string) =>
    path.split(".").reduce((o: any, k) => (o && typeof o === "object" ? o[k] : undefined), all);
  const core: Record<string, any> = {};
  const put = (path: string, value: unknown) => {
    const keys = path.split(".");
    let o = core;
    for (const k of keys.slice(0, -1)) o = o[k] = o[k] && typeof o[k] === "object" ? o[k] : {};
    o[keys[keys.length - 1]] = value;
  };
  // A literal key, or the static prefix of a built one (`ns.a.${x}`, "ns.a." + x), keeps that subtree.
  const keyRe = /["'`]([A-Za-z_$][\w$]*(?:\.[\w$-]+)*)(\.?)(["'`]|\$\{)/g;
  for (const id of seen) {
    if (id.includes("node_modules/")) continue;
    const code = ctx.getModuleInfo(id)?.code ?? "";
    for (const [, key, dot, end] of code.matchAll(keyRe)) {
      if (!(key.split(".")[0] in all) || (!key.includes(".") && !dot && end !== "${")) continue;
      const value = get(key);
      if (value !== undefined) put(key, value);
    }
  }
  return core;
};
const localeBlocksPlugin = {
  name: "locale-blocks",
  enforce: "pre" as const,
  configResolved(config: { command: string }) {
    localeBlocksIsBuild = config.command === "build";
  },
  load(this: { addWatchFile(file: string): void }, id: string) {
    const [file, query = ""] = id.split("?");
    const params = new URLSearchParams(query);
    const block = params.get("block");
    const without = params.get("without");
    const isCore = params.has("core");
    if (
      !file.endsWith("/src/locales/languages/en-US.json") ||
      ((block ?? without) === null && !isCore)
    ) {
      return null;
    }
    this.addWatchFile(file);
    // Filled in renderChunk, once the whole module graph is known; dev and tests serve every key.
    if (isCore) {
      return localeBlocksIsBuild
        ? JSON.stringify(EN_US_CORE_PLACEHOLDER)
        : fs.readFileSync(file, "utf8");
    }
    const messages = JSON.parse(fs.readFileSync(file, "utf8"));
    if (block !== null) {
      if (!(block in messages)) throw new Error(`en-US.json has no top-level key "${block}"`);
      return JSON.stringify(messages[block]);
    }
    for (const key of without!.split(",")) delete messages[key];
    return JSON.stringify(messages);
  },
  renderChunk(this: GraphCtx, code: string) {
    const placeholder = new RegExp(`(["'\`])${EN_US_CORE_PLACEHOLDER}\\1`);
    if (!placeholder.test(code)) return null;
    const file = path.resolve(__dirname, "src/locales/languages/en-US.json");
    const core = JSON.stringify(JSON.stringify(enUsCoreMessages(this, file)));
    return { code: code.replace(placeholder, () => `JSON.parse(${core})`), map: null };
  },
};

function monacoEditorTestResolver() {
  return {
    name: "monaco-editor-test-resolver",
    enforce: "post",
    resolveId(id: string) {
      if (id === "monaco-editor") {
        return {
          id: "monaco-editor/esm/vs/editor/editor.api",
        };
      }
      return null;
    },
  };
}

// Fetches AI data-source UI markdown from the content repo before Vite starts,
// so import.meta.glob can bundle it. Covers `vite dev` and every build mode.
// Builds (CI/prod) force a fresh pull AND fail if it can't be fetched, so we
// never ship stale or missing content; the dev server stays lenient (uses the
// cached generated/ dir). Override with DS_CONTENT_STRICT / DS_CONTENT_FORCE.
// See scripts/fetch-datasource-content.mjs.
const datasourceContentPlugin = {
  name: "datasource-content",
  enforce: "pre" as const,
  // async so it doesn't block Vite's event loop; the script itself caps each
  // fetch with a timeout and only retries under DS_CONTENT_STRICT (builds/CI).
  async config(_config: any, env: { command: string }) {
    // env.command is "build" (vite build / CI / prod) or "serve" (dev server).
    const isBuild = env?.command === "build";
    await runNode(path.resolve(__dirname, "scripts/fetch-datasource-content.mjs"), {
      // Inherit the parent env (PATH, etc.) so git/node resolve, and so any
      // DS_CONTENT_* the dev set (REPO/REF/TIMEOUT) flows through to the script.
      ...process.env,
      // Policy flags (the `?? ` lets an explicitly-set env var override):
      //   STRICT: a failed fetch exits non-zero → build fails. On for builds,
      //   off for dev (dev falls back to cache / the legacy snippet).
      DS_CONTENT_STRICT: process.env.DS_CONTENT_STRICT ?? (isBuild ? "1" : ""),
      //   FORCE: re-fetch the latest instead of reusing the cached generated/
      //   dir. On for builds (always ship fresh), off for dev (fast restarts).
      DS_CONTENT_FORCE: process.env.DS_CONTENT_FORCE ?? (isBuild ? "1" : ""),
    });
  },
};

// let filePath = path.resolve(process.cwd(), "src");
// if (process.env.VITE_OPENOBSERVE_CLOUD === "true") {
// const filePath = path.resolve(process.cwd(), "src/enterprise");
// }

// const enterprisePath = path.resolve(process.cwd(), 'src/enterprise');
// const srcPath = path.resolve(process.cwd(), 'src');

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const isProd = mode === "production";

  // Feature-group logging: console.log/debug/info('<namespace>', ...) calls
  // are kept in dev only when their namespace matches VITE_DEBUG_GROUPS
  // (.env, comma-separated, supports trailing-* wildcards). loadEnv reads
  // every .env* file. console.error/warn are never filtered or stripped.
  const allowedGroups = (loadEnv(mode, process.cwd(), "").VITE_DEBUG_GROUPS ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);

  const debugFilterPlugin = {
    name: "vite-plugin-debug-filter",
    transform(code: string, id: string) {
      if (isProd || id.includes("node_modules") || !id.match(/\.(vue|ts|js)$/)) return;
      return {
        code: code.replace(
          /console\.(?:log|debug|info)\(\s*['"`]([^'"`]+)['"`]/g,
          (match, namespace) => {
            const isAllowed = allowedGroups.some((group) => {
              if (group.endsWith("*")) return namespace.startsWith(group.slice(0, -1));
              return namespace === group || namespace.startsWith(`${group}:`);
            });
            // `false &&` instead of commenting out: multi-line calls stay
            // valid JS, and short-circuiting keeps the args unevaluated.
            return isAllowed ? match : `false && ${match}`;
          },
        ),
        map: null,
      };
    },
  };

  return {
    define: {
      __VUE_I18N_FULL_INSTALL__: true,
      __VUE_I18N_LEGACY_API__: false,
      __INTLIFY_PROD_DEVTOOLS__: false,
      __INTLIFY_JIT_COMPILATION__: true,
      __BUILD_TIME__: buildTime,
    },
    server: {
      port: 8081,
      // headers: {
      //   "Content-Security-Policy":
      //     "default-src 'self'; connect-src 'self' http://localhost:5080;  script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:;img-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; block-all-mixed-content;",
      // },
    },
    base: "./",
    plugins: [
      vue(),
      localeBlocksPlugin,
      fontLicensePlugin,
      debugFilterPlugin,
      process.env.VITE_COVERAGE === "true" &&
        istanbul({
          include: "src/**/*",
          exclude: ["node_modules", "test/", "src/**/*.spec.{ts,js}"],
          extension: [".js", ".ts", ".vue"],
          requireEnv: false,
          forceBuildInstrument: true,
        }),
      enterpriseResolverPlugin,
      // The public shared page must load without the assistant runtime; any build fails if it can.
      !isTesting && assistantBundlePlugin(),
      // Register the content fetcher for dev + builds, but NOT under vitest
      // (tests mock the content/manifest and must stay offline/deterministic).
      // `false` entries are dropped by the `.filter(Boolean)` at the end.
      !isTesting && datasourceContentPlugin,
      Icons({
        compiler: "vue3",
        autoInstall: false,
      }),
      vueJsx(),
      !isTesting &&
        (monacoEditorPlugin as any).default({
          customDistPath: () => path.resolve(__dirname, "dist/monacoeditorwork"),
        }),
      isTesting && monacoEditorTestResolver(),
    ].filter(Boolean),
    css: {},
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
        "@enterprise": fileURLToPath(new URL("./src/enterprise", import.meta.url)),
        stream: "rollup-plugin-node-polyfills/polyfills/stream",
        events: "rollup-plugin-node-polyfills/polyfills/events",
        assert: "assert",
        crypto: "crypto-browserify",
        util: "util",
        "./runtimeConfig": "./runtimeConfig.browser",
      },
    },
    build: {
      sourcemap: false,
      target: "es2020",
      chunkSizeWarningLimit: 4000,
      rollupOptions: {
        plugins: [
          nodePolyfills() as any,
          visualizer({
            // Opt in with ANALYZE=true; every build used to pop the report open.
            open: process.env.ANALYZE === "true",
            gzipSize: true,
            brotliSize: true,
          }),
        ],
        output: {
          manualChunks: (() => {
            const byPackage: Record<string, string[]> = {
              "o2cs-o2-rum": [
                "@openobserve/browser-logs",
                "@openobserve/browser-rum",
                "@openobserve/browser-rum-core",
                "@openobserve/browser-core",
              ],
              "o2cs-date-fns": ["date-fns", "date-fns-tz"],
              moment: ["moment", "moment-timezone"],
              lodash: ["lodash-es"],
              echarts: [
                "echarts/core",
                "echarts/renderers",
                "echarts/components",
                "echarts/features",
                "echarts/charts",
              ],
              luxon: ["luxon"],
              marked: ["marked"],
              jszip: ["jszip"],
              leaflet: ["leaflet"],
              gridstack: ["gridstack"],
              "highlight.js": ["highlight.js"],
              // The entry needs these; left ungrouped they land in the monaco chunk and drag all of it onto every page.
              "o2cs-node-polyfills": ["buffer", "process", "base64-js", "ieee754"],
            };

            type ModuleInfoFn = (id: string) => {
              importedIds: readonly string[];
              dynamicallyImportedIds?: readonly string[];
              importers?: readonly string[];
              code?: string | null;
            } | null;
            const staticClosure = (root: string | undefined, info: ModuleInfoFn) => {
              const seen = new Set<string>();
              const stack = root ? [root] : [];
              while (stack.length) {
                const id = stack.pop() as string;
                if (seen.has(id)) continue;
                seen.add(id);
                stack.push(...(info(id)?.importedIds ?? []));
              }
              return seen;
            };
            let shellModules: Set<string> | null = null;
            let entryModules: Set<string> | null = null;
            // Top pages whose small static modules ship as a few files: on a slow link every extra file costs a round trip.
            const TOP_PAGES: Record<string, string> = {
              home: "/src/views/HomeView.vue",
              logs: "/src/plugins/logs/Index.vue",
              dash: "/src/views/Dashboards/Dashboards.vue",
              metrics: "/src/plugins/metrics/explorer/MetricsExplorer.vue",
              traces: "/src/plugins/traces/Index.vue",
              alerts: "/src/components/alerts/AlertList.vue",
            };
            const SMALL_MODULE = 16 * 1024;
            let pageGroup: Map<string, string> | null = null;
            // Group = the exact set of top pages that reach a module, so a top page never loads code it does not need.
            const buildPageGroups = (ids: string[], info: ModuleInfoFn) => {
              const groups = new Map<string, string>();
              const pinned = (m: string) => entryModules!.has(m) || shellModules!.has(m);
              const reach = new Map<string, string[]>();
              for (const [key, file] of Object.entries(TOP_PAGES)) {
                const root = ids.find((m) => m.endsWith(file));
                for (const m of staticClosure(root, info)) {
                  if (!pinned(m)) reach.set(m, [...(reach.get(m) ?? []), key]);
                }
              }
              // Split off what the rest of the app reaches without passing through a top page, so other routes skip top-page-only code.
              const roots = Object.values(TOP_PAGES);
              const isRoot = (m: string) => roots.some((r) => m.endsWith(r));
              const shared = new Set<string>();
              const stack = [...entryModules!, ...shellModules!].flatMap(
                (m) => info(m)?.dynamicallyImportedIds ?? [],
              );
              const seen = new Set<string>();
              while (stack.length) {
                const m = stack.pop() as string;
                if (seen.has(m) || isRoot(m)) continue;
                seen.add(m);
                if (reach.has(m)) shared.add(m);
                const mi = info(m);
                stack.push(...(mi?.importedIds ?? []), ...(mi?.dynamicallyImportedIds ?? []));
              }
              // Small vendor chunks most pages load anyway; never echarts, monaco or moment.
              const vendor = (m: string) =>
                ["lodash", "luxon", "o2cs-date-fns", "o2cs-node-polyfills"].some((c) =>
                  byPackage[c].some((pkg) => m.includes(`node_modules/${pkg}/`)),
                );
              // Rollup pulls a grouped module's unassigned imports into its group, so a module joins only if every import is grouped, pinned or vendor.
              const eligible = new Set(
                [...reach.keys()].filter(
                  (m) =>
                    !m.includes("node_modules/") &&
                    (info(m)?.code?.length ?? Infinity) < SMALL_MODULE,
                ),
              );
              for (let changed = true; changed;) {
                changed = false;
                for (const m of eligible) {
                  const deps = info(m)?.importedIds ?? [];
                  if (deps.every((d) => eligible.has(d) || pinned(d) || vendor(d))) continue;
                  eligible.delete(m);
                  changed = true;
                }
              }
              for (const [m, keys] of reach) {
                if (eligible.has(m))
                  groups.set(m, `pg-${keys.join("-")}${shared.has(m) ? "-x" : ""}`);
              }
              return groups;
            };

            return (
              id: string,
              meta: { getModuleIds: () => IterableIterator<string>; getModuleInfo: ModuleInfoFn },
            ) => {
              // Monaco is one chunk, and has to be.
              //
              // `loadMonaco()` imports editor.api before editor.all.js because
              // the api bootstraps the DI container that the feature
              // contributions register against. Awaiting them in that order
              // only fixes the order they are FETCHED; what decides the order
              // their module bodies RUN is how rollup groups them. Left to the
              // size heuristic, editor.all.js landed in a chunk that also
              // carried echarts and jszip and got evaluated first, and every
              // contribution then failed to instantiate:
              //
              //   [createInstance] ps depends on UNKNOWN service ISuggestMemories
              //   [createInstance] an depends on UNKNOWN service actionWidgetService
              //
              // The editor still renders and still highlights, so this reads as
              // "autocomplete stopped working" rather than as a load failure —
              // getContribution("editor.contrib.suggestController") is simply
              // null and Ctrl+Space does nothing. Keeping every monaco module in
              // one chunk keeps its own import order intact.
              if (id.includes("node_modules/monaco-editor/")) return "monaco-editor";
              // Shared helpers in a leaf chunk: elsewhere they drag a lazy chunk into the entry or make a vendor chunk import the app (cycle).
              if (
                id.includes("vite/preload-helper") ||
                id.includes("rollup-plugin-node-polyfills/polyfills/global.js") ||
                id === "\0commonjsHelpers.js"
              )
                return "o2cs-node-polyfills";

              for (const [chunk, packages] of Object.entries(byPackage)) {
                if (packages.some((pkg) => id.includes(`node_modules/${pkg}/`))) {
                  return chunk;
                }
              }

              // All en-US parts are awaited before mount, so one file instead of a dozen round trips.
              if (id.includes("/src/locales/languages/en-US.json") && !id.endsWith("?core"))
                return "en-US";

              // Everything MainLayout statically needs (and the entry does not) ships as two files: every page renders inside it, so nothing extra loads.
              // The entry's own graph is pinned too, else rollup pulls it into the shell chunk as a dependency.
              if (!shellModules || !entryModules) {
                const ids = [...meta.getModuleIds()];
                const main = ids.find((m) => m.endsWith("/src/main.ts"));
                entryModules = staticClosure(main, meta.getModuleInfo);
                if (main) entryModules.delete(main);
                shellModules = staticClosure(
                  ids.find((m) => m.endsWith("/src/layouts/MainLayout.vue")),
                  meta.getModuleInfo,
                );
                for (const m of entryModules) shellModules.delete(m);
              }
              if (entryModules.has(id)) return "app";
              if (shellModules.has(id)) {
                return id.includes("node_modules/") ? "o2cs-shell-vendor" : "shell";
              }
              pageGroup ??= buildPageGroups([...meta.getModuleIds()], meta.getModuleInfo);
              return pageGroup.get(id);
            };
          })(),
          chunkFileNames: ({ name }) => {
            if (name.startsWith("o2cs-")) {
              return `assets/vendor/${name}.[hash].js`;
            }

            if (name.includes("editor.api")) {
              return `assets/${name}.[hash].js`;
            }

            if (name.includes("monaco-editor")) {
              return `assets/${name}.[hash].js`;
            }

            if (name.includes("moment")) {
              return `assets/${name}.[hash].js`;
            }

            return `assets/${name}.[hash].js`;
          },
        },
      },
      outDir: path.resolve(__dirname, "dist"),
    },
    optimizeDeps: {
      esbuildOptions: {
        plugins: [NodeGlobalsPolyfillPlugin({ buffer: true })],
        target: "es2020",
      },
      exclude: [],
      force: false,
    },
    esbuild: {
      // Production hard-drop: dead-code elimination erases all
      // console.log/debug/info lines (console.error/warn are kept)
      pure: isProd ? ["console.log", "console.debug", "console.info"] : [],
    },
  };
});
