// Records, for every module that ships in the entry chunks, its own minified+gzip size and the entry modules that import it.
// Writes .bundle-report/entry-modules.json (outside dist/, which ships in the binary); scripts/bundle-delta.mjs reads it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

import { transformWithEsbuild } from "vite";

import { EXTERNAL_CONTENT_DIR } from "../src/utils/bundleDelta";
import { computeLocaleSplit } from "./localeSplitPlugin";

interface ChunkLike {
  type: string;
  fileName: string;
  name: string;
  isEntry: boolean;
  viteMetadata?: { importedCss: Set<string> };
  facadeModuleId?: string | null;
  imports: string[];
  modules: Record<string, { renderedLength: number; code: string | null }>;
}

interface ModuleGraph {
  getModuleInfo(
    id: string,
  ): { importers: readonly string[]; importedIds: readonly string[] } | null;
  warn(message: string): void;
}

// The en-US JSON is one rollup module; report it per top-level namespace so a growing namespace shows up by name.
function localeNamespaces(id: string): Record<string, string> | null {
  const [file, query = ""] = id.split("?");
  if (!file.endsWith("/src/locales/languages/en-US.json")) return null;
  const all = JSON.parse(readFileSync(file, "utf8"));
  // The entry holds only part of each namespace, so count that part.
  const shipped = new URLSearchParams(query).has("split")
    ? computeLocaleSplit(file.replace(/\/locales\/languages\/.*/, ""), all).entry
    : all;
  return Object.fromEntries(Object.entries(shipped).map(([k, v]) => [k, JSON.stringify(v)]));
}

// A .vue file and its ?vue&type=... parts are one module to the author.
const keyOf = (id: string, root: string) =>
  id.replace(/^\0/, "").replace(/\?.*/, "").replace(`${root}/`, "");

function staticClosure(graph: ModuleGraph, roots: string[]): Set<string> {
  const seen = new Set(roots);
  const queue = [...roots];
  for (let i = 0; i < queue.length; i++) {
    for (const next of graph.getModuleInfo(queue[i])?.importedIds ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

// The nearest importers that put code in the entry: direct ones, and ones seen through eager modules rollup emptied
// (barrels, type files), which may not really use this module.
function parentsOf(
  graph: ModuleGraph,
  id: string,
  eager: Set<string>,
  rendered: Set<string>,
  root: string,
) {
  const self = keyOf(id, root);
  const direct = new Set<string>();
  const via = new Set<string>();
  const seen = new Set([id]);
  const queue: Array<[string, boolean]> = [[id, false]];
  for (let i = 0; i < queue.length; i++) {
    const [current, throughEmpty] = queue[i];
    for (const up of graph.getModuleInfo(current)?.importers ?? []) {
      if (seen.has(up) || !eager.has(up)) continue;
      seen.add(up);
      const key = keyOf(up, root);
      if (key !== self && rendered.has(key)) (throughEmpty ? via : direct).add(key);
      else queue.push([up, true]);
    }
  }
  return { d: [...direct], v: [...via].filter((k) => !direct.has(k)) };
}

async function minified(code: string, id: string): Promise<string> {
  const min = await transformWithEsbuild(code, `${id.replace(/\?.*/, "")}.js`, {
    minify: true,
    loader: "js",
    target: "es2020",
  });
  return min.code;
}

const gzipLength = (text: string) => gzipSync(text).length;

function entryChunkFiles(chunks: ChunkLike[]): Set<string> {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const files = new Set<string>();
  const queue = chunks.filter((c) => c.isEntry).map((c) => c.fileName);
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file) || !byFile.has(file)) continue;
    files.add(file);
    queue.push(...byFile.get(file)!.imports);
  }
  return files;
}

interface ReportContext {
  graph: ModuleGraph;
  eager: Set<string>;
  rendered: Set<string>;
  root: string;
}

async function reportChunk(chunk: ChunkLike, ctx: ReportContext) {
  const modules: Record<string, [number, string[], string[]]> = {};
  const add = (key: string, bytes: number, parents: { d: string[]; v: string[] }) => {
    const prev = modules[key] ?? [0, [], []];
    modules[key] = [
      prev[0] + bytes,
      [...new Set([...prev[1], ...parents.d])],
      [...new Set([...prev[2], ...parents.v])],
    ];
  };
  const live = Object.entries(chunk.modules).filter(([, m]) => m.renderedLength > 0 && m.code);
  const external: string[] = [];
  const codes = await Promise.all(
    live.map(([id, m]) =>
      minified(m.code!, id).catch((err: Error) => {
        ctx.graph.warn(`entry-report: counted ${id} unminified (${err.message})`);
        return m.code!;
      }),
    ),
  );
  live.forEach(([id, m], i) => {
    const parents = parentsOf(ctx.graph, id, ctx.eager, ctx.rendered, ctx.root);
    const namespaces = localeNamespaces(id);
    if (namespaces) {
      for (const [ns, json] of Object.entries(namespaces))
        add(`locale:${ns}`, gzipLength(json), parents);
      return;
    }
    const key = keyOf(id, ctx.root);
    if (key.startsWith(EXTERNAL_CONTENT_DIR)) external.push(codes[i]);
    add(key, gzipLength(codes[i]), parents);
  });
  return { modules, externalGz: external.length ? gzipLength(external.join("\n")) : 0 };
}

// Key a lazy chunk by its source path (or chunk name), never by its hashed file name, so a key means the same code in every build.
function lazyKeys(chunks: ChunkLike[], root: string): Record<string, string> {
  const named = chunks.filter((c) => !c.facadeModuleId);
  const dupes = new Set(named.map((c) => c.name).filter((n, i, all) => all.indexOf(n) !== i));
  const out: Record<string, string> = {};
  const rel = (id: string) => relative(root, id.replace(/^\0/, ""));
  for (const c of chunks) {
    let key = c.facadeModuleId ? rel(c.facadeModuleId) : `chunk:${c.name}`;
    // Same-named chunks are told apart by their first module id (query kept); an empty one has nothing to tell apart.
    if (!c.facadeModuleId && dupes.has(c.name))
      key += `:${Object.keys(c.modules).map(rel).sort()[0] ?? "#empty"}`;
    out[c.fileName] = key;
    for (const css of c.viteMetadata?.importedCss ?? []) out[css] ??= `${key} [css]`;
  }
  return out;
}

export function entryReportPlugin(root: string) {
  return {
    name: "entry-report",
    apply: "build" as const,
    async generateBundle(this: ModuleGraph, _options: unknown, bundle: Record<string, ChunkLike>) {
      const chunks = Object.values(bundle).filter((c) => c.type === "chunk");
      const files = entryChunkFiles(chunks);
      const inEntry = chunks.filter((c) => files.has(c.fileName));
      const rendered = new Set<string>();
      for (const c of inEntry) {
        for (const [id, m] of Object.entries(c.modules))
          if (m.renderedLength > 0) rendered.add(keyOf(id, root));
      }
      const eager = staticClosure(
        this,
        chunks.filter((c) => c.isEntry && c.facadeModuleId).map((c) => c.facadeModuleId!),
      );
      const out: Record<string, Awaited<ReturnType<typeof reportChunk>>> = {};
      for (const c of inEntry)
        out[c.fileName] = await reportChunk(c, { graph: this, eager, rendered, root });
      let dsContentSha = "";
      try {
        dsContentSha = JSON.parse(
          readFileSync(
            join(root, "src/assets/ai-datasource-content/generated/.fetch.json"),
            "utf8",
          ),
        ).sha;
      } catch {
        // content not fetched (dev build): leave empty, the diff then charges everything
      }
      mkdirSync(join(root, ".bundle-report"), { recursive: true });
      writeFileSync(
        join(root, ".bundle-report/entry-modules.json"),
        JSON.stringify({
          dsContentSha,
          chunks: out,
          lazy: lazyKeys(
            chunks.filter((c) => !files.has(c.fileName)),
            root,
          ),
        }),
      );
    },
  };
}
