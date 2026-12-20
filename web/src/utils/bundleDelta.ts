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

export const REPORT_VERSION = 1;
export const MAX_GROWTH_BYTES = 2_000;
export const OVERRIDE_LABEL = "entry-size-ok";
export const LABEL_ALLOWANCE_BYTES = 50_000;
export const EXTERNAL_CONTENT_DIR = "src/assets/ai-datasource-content/";
// Separate from OVERRIDE_LABEL, so accepting lazy growth does not also raise the entry limit.
export const LAZY_OVERRIDE_LABEL = "lazy-size-ok";
// Lazy chunks: only a large net growth fails, so code moved between chunks or a renamed chunk never does.
export const LAZY_MAX_GROWTH_BYTES = 102_400;
export const LAZY_CHUNK_WARN_BYTES = 51_200;
// Translations are report-only; the en-US source strings are app text the entry advice sends to lazy blocks, so they count.
export const LOCALE_CHUNK_PREFIX = "src/locales/";
export const SOURCE_LOCALE_KEY = "src/locales/languages/en-US.json";

// `b` is the module minified and gzipped on its own, `d` the entry modules that import it directly, `v` those that
// reach it only through a module rollup emptied (a barrel can show an importer that does not use it), `c` its chunk.
export interface ModuleEntry {
  b: number;
  d: string[];
  v: string[];
  c: string;
}

export interface EntryReport {
  version: number;
  dsContentSha: string;
  total: number;
  js: number;
  css: number;
  assets: Record<string, number>;
  externalGz: number;
  modules: Record<string, ModuleEntry>;
  // Absent in reports written before lazy chunks were measured.
  lazy?: LazyReport;
}

// `chunks` is gzip per stable chunk key, translation chunks included; `total` leaves them out.
export interface LazyReport {
  total: number;
  localeTotal: number;
  chunks: Record<string, number>;
}

export interface RawChunk {
  externalGz: number;
  modules: Record<string, [number, string[], string[]]>;
}

export interface RawReport {
  dsContentSha: string;
  chunks: Record<string, RawChunk>;
  // Output file → stable key, for every chunk and CSS file outside the entry; bundle-delta.mjs adds script assets.
  lazy?: Record<string, string>;
}

export type Status = "pass" | "fail" | "no-base";

const SHARED_CHUNK_DOOR = "(no entry module imports it)";

export interface Door {
  from: string[];
  to: string;
  bytes: number;
  modules: number;
}

export interface ModuleRow {
  id: string;
  delta: number;
  kind: "new" | "grew" | "shrank" | "left";
  door: string;
}

export interface Verdict {
  status: Status;
  base: EntryReport | null;
  head: EntryReport;
  delta: number;
  external: number;
  own: number;
  limit: number;
  overrideApplied: boolean;
  groups: Array<[string, number]>;
  doors: Door[];
  locales: Array<[string, number]>;
  modules: ModuleRow[];
  lazy: LazyVerdict;
}

export interface LazyRow {
  key: string;
  base: number;
  head: number;
  delta: number;
  kind: "new" | "grew" | "shrank" | "removed";
}

export interface LazyVerdict {
  status: "pass" | "fail" | "skipped";
  note: string;
  base: LazyReport | null;
  head: LazyReport | null;
  delta: number;
  // Entry shrinkage (≤ 0) counted against lazy growth, so moving code out of the entry never fails.
  entryOffset: number;
  charged: number;
  overrideApplied: boolean;
  rows: LazyRow[];
  warnings: LazyRow[];
}

const chunkName = (file: string) =>
  file.replace(/^.*\//, "").replace(/[.-][\w-]{8}\.(?:m?js|css)$/, "");

// Vite emits `?url` scripts and web workers as assets, not chunks, so the plugin cannot list them: key them by name.
export function withScriptAssets(
  keys: Record<string, string>,
  files: string[],
): Record<string, string> {
  const out = { ...keys };
  for (const f of files) if (/\.m?js$/.test(f)) out[f] ??= `asset:${chunkName(f)}`;
  return out;
}

const isLocale = (key: string) =>
  key.startsWith(LOCALE_CHUNK_PREFIX) && !key.startsWith(SOURCE_LOCALE_KEY);

// `lazyGzip` is gzip per output file; files without a key (Monaco workers, public files) are not counted.
export function buildLazy(
  keys: Record<string, string>,
  lazyGzip: Record<string, number>,
): LazyReport {
  const chunks: Record<string, number> = {};
  for (const [file, bytes] of Object.entries(lazyGzip)) {
    if (file in keys) chunks[keys[file]] = (chunks[keys[file]] ?? 0) + bytes;
  }
  const sum = (locale: boolean) =>
    Object.entries(chunks)
      .filter(([k]) => isLocale(k) === locale)
      .reduce((s, [, n]) => s + n, 0);
  return { total: sum(false), localeTotal: sum(true), chunks };
}

export function buildReport(
  raw: RawReport,
  assetGzip: Record<string, number>,
  lazyGzip?: Record<string, number>,
): EntryReport {
  const modules: Record<string, ModuleEntry> = {};
  let externalGz = 0;
  for (const [file, chunk] of Object.entries(raw.chunks)) {
    if (!(file in assetGzip)) continue;
    externalGz += chunk.externalGz;
    for (const [id, [bytes, direct, via]] of Object.entries(chunk.modules)) {
      const m = (modules[id] ??= { b: 0, d: [], v: [], c: chunkName(file) });
      m.b += bytes;
      for (const p of direct) if (!m.d.includes(p)) m.d.push(p);
      for (const p of via) if (!m.v.includes(p)) m.v.push(p);
    }
  }
  const sum = (keep: (asset: string) => boolean) =>
    Object.entries(assetGzip)
      .filter(([asset]) => keep(asset))
      .reduce((s, [, n]) => s + n, 0);
  return {
    version: REPORT_VERSION,
    dsContentSha: raw.dsContentSha,
    total: sum(() => true),
    js: sum((a) => a.endsWith(".js")),
    css: sum((a) => a.endsWith(".css")),
    assets: assetGzip,
    externalGz,
    modules,
    ...(raw.lazy && lazyGzip ? { lazy: buildLazy(raw.lazy, lazyGzip) } : {}),
  };
}

export function groupOf(id: string): string {
  const nm = id.lastIndexOf("node_modules/");
  if (nm >= 0) {
    const parts = id.slice(nm + 13).split("/");
    return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  if (id.startsWith("locale:")) return "locale (en-US)";
  if (id.startsWith(EXTERNAL_CONTENT_DIR)) return "AI data-source content (external repo)";
  const parts = id.split("/");
  if (parts[0] !== "src") return parts[0];
  const deep = ["components", "lib", "plugins", "composables", "utils", "services"].includes(
    parts[1],
  );
  return parts.slice(0, deep ? 3 : 2).join("/");
}

// Module ids are file paths from the PR: keep them from breaking a table or from starting a workflow command.
const safe = (text: string) =>
  Array.from(text, (ch) =>
    ch < " " || ch === "\u007f" || ch === "`" || ch === "|" ? "?" : ch,
  ).join("");

const fromCell = (d: Door) =>
  `\`${safe(d.from[0])}\`${d.from.length > 1 ? ` (+${d.from.length - 1} more)` : ""}`;

function labelOf(id: string): string {
  const nm = id.lastIndexOf("node_modules/");
  return safe(nm >= 0 ? `${groupOf(id)} (npm)` : id);
}

// A new module's door is the import edge from a module that was already in the base entry; every module that
// entered only through that one is charged to it, so the author sees the single edge to make lazy.
export function findDoors(
  base: EntryReport,
  head: EntryReport,
): { doors: Door[]; doorOf: Map<string, string> } {
  const added = Object.keys(head.modules)
    .filter((id) => !(id in base.modules))
    .sort();
  const children = new Map<string, string[]>();
  const importers = (id: string) => [...head.modules[id].d, ...head.modules[id].v];
  for (const id of added)
    for (const p of importers(id)) (children.get(p) ?? children.set(p, []).get(p)!).push(id);
  const old = (list: string[]) => list.filter((p) => p in base.modules).sort();
  const doors = new Map<string, Door>();
  const doorOf = new Map<string, string>();
  const spread = (queue: string[]) => {
    for (let i = 0; i < queue.length; i++) {
      for (const child of children.get(queue[i]) ?? []) {
        if (doorOf.has(child)) continue;
        doorOf.set(child, doorOf.get(queue[i])!);
        queue.push(child);
      }
    }
  };
  const open = (id: string) => {
    const from = old(head.modules[id].d).length ? old(head.modules[id].d) : old(importers(id));
    doors.set(id, { from, to: id, bytes: 0, modules: 0 });
    doorOf.set(id, id);
  };
  // A direct old importer is a real edge; one seen only through an emptied barrel may be false, so it counts
  // only when no new module imports the module too.
  const first = added.filter(
    (id) =>
      old(head.modules[id].d).length ||
      (old(head.modules[id].v).length && importers(id).every((p) => p in base.modules)),
  );
  first.forEach(open);
  spread([...first]);
  // New modules that import each other in a cycle have no such door: the first of them with an old importer opens one.
  for (const id of added) {
    if (doorOf.has(id) || !old(importers(id)).length) continue;
    open(id);
    spread([id]);
  }
  const chunkBytes = new Map<string, number>();
  const charge = (id: string, door: string) => {
    doors.get(door)!.bytes += head.modules[id].b;
    doors.get(door)!.modules++;
    doorOf.set(id, door);
    const slot = `${door}\u0001${head.modules[id].c}`;
    chunkBytes.set(slot, (chunkBytes.get(slot) ?? 0) + head.modules[id].b);
  };
  for (const id of added) if (doorOf.has(id)) charge(id, doorOf.get(id)!);
  // A module with no importer of its own rides in a chunk: charge it to the door that put most of that chunk in.
  for (const id of added) {
    if (doorOf.has(id)) continue;
    const chunk = head.modules[id].c;
    const best = [...doors.keys()]
      .map((k) => [k, chunkBytes.get(`${k}\u0001${chunk}`) ?? 0] as const)
      .sort((x, y) => y[1] - x[1])[0];
    const key = best && best[1] > 0 ? best[0] : `chunk ${chunk}`;
    if (!doors.has(key))
      doors.set(key, { from: [SHARED_CHUNK_DOOR], to: key, bytes: 0, modules: 0 });
    charge(id, key);
  }
  return { doors: [...doors.values()].sort((a, b) => b.bytes - a.bytes), doorOf };
}

// Content from the other repo is a different input from this PR's code: its bytes are shown but not charged.
// Both sides carry the gzip of all content modules compressed together, which is how they sit in the chunk.
function externalBytes(base: EntryReport, head: EntryReport): number {
  if (!base.dsContentSha || !head.dsContentSha || base.dsContentSha === head.dsContentSha) return 0;
  return head.externalGz - base.externalGz;
}

export function diffLazy(
  base: EntryReport | null,
  head: EntryReport,
  labels: string[],
): LazyVerdict {
  const overrideApplied = labels.includes(LAZY_OVERRIDE_LABEL);
  const b = base?.lazy ?? null;
  const h = head.lazy ?? null;
  const skip = (note: string): LazyVerdict => ({
    status: "skipped",
    note,
    base: b,
    head: h,
    delta: 0,
    entryOffset: 0,
    charged: 0,
    overrideApplied,
    rows: [],
    warnings: [],
  });
  if (!base) return skip("No base report, so lazy chunks were not compared.");
  if (!b)
    return skip(
      "The base report has no lazy chunk sizes (written by older tooling), so lazy chunks were not compared.",
    );
  if (!h)
    return skip(
      "This build's report has no lazy chunk sizes (written by older tooling), so lazy chunks were not compared.",
    );
  const rows: LazyRow[] = [];
  for (const key of new Set([...Object.keys(b.chunks), ...Object.keys(h.chunks)])) {
    const was = b.chunks[key] ?? 0;
    const now = h.chunks[key] ?? 0;
    if (was === now) continue;
    const kind = !(key in b.chunks)
      ? "new"
      : !(key in h.chunks)
        ? "removed"
        : now > was
          ? "grew"
          : "shrank";
    rows.push({ key, base: was, head: now, delta: now - was, kind });
  }
  rows.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  const delta = h.total - b.total;
  const entryOffset = Math.min(0, head.total - base.total);
  const charged = delta + entryOffset;
  return {
    status: charged > LAZY_MAX_GROWTH_BYTES && !overrideApplied ? "fail" : "pass",
    note: "",
    base: b,
    head: h,
    delta,
    entryOffset,
    charged,
    overrideApplied,
    rows: rows.slice(0, 15),
    warnings: rows.filter(
      (r) => r.kind === "grew" && r.delta > LAZY_CHUNK_WARN_BYTES && !isLocale(r.key),
    ),
  };
}

export function diffReports(
  base: EntryReport | null,
  head: EntryReport,
  labels: string[],
): Verdict {
  const overrideApplied = labels.includes(OVERRIDE_LABEL);
  const limit = MAX_GROWTH_BYTES + (overrideApplied ? LABEL_ALLOWANCE_BYTES : 0);
  if (!base) {
    return {
      status: "no-base",
      base,
      head,
      delta: 0,
      external: 0,
      own: 0,
      limit,
      overrideApplied,
      groups: [],
      doors: [],
      locales: [],
      modules: [],
      lazy: diffLazy(base, head, labels),
    };
  }
  const delta = head.total - base.total;
  const external = externalBytes(base, head);
  const own = delta - external;
  const { doors, doorOf } = findDoors(base, head);
  const rows: ModuleRow[] = [];
  const byGroup = new Map<string, number>();
  for (const id of new Set([...Object.keys(base.modules), ...Object.keys(head.modules)])) {
    const d = (head.modules[id]?.b ?? 0) - (base.modules[id]?.b ?? 0);
    if (d === 0) continue;
    byGroup.set(groupOf(id), (byGroup.get(groupOf(id)) ?? 0) + d);
    const kind = !(id in base.modules)
      ? "new"
      : !(id in head.modules)
        ? "left"
        : d > 0
          ? "grew"
          : "shrank";
    const door = doorOf.get(id);
    rows.push({
      id,
      delta: d,
      kind,
      door: door ? `${doors.find((x) => x.to === door)!.from[0]} → ${door}` : "",
    });
  }
  const bySize = (a: { delta: number }, b: { delta: number }) =>
    Math.abs(b.delta) - Math.abs(a.delta);
  return {
    status: own > limit ? "fail" : "pass",
    base,
    head,
    delta,
    external,
    own,
    limit,
    overrideApplied,
    groups: [...byGroup]
      .filter(([, v]) => Math.abs(v) >= 100)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, 12),
    doors: doors.filter((d) => d.bytes >= 300).slice(0, 8),
    locales: rows
      .filter((r) => r.id.startsWith("locale:") && Math.abs(r.delta) >= 50)
      .sort(bySize)
      .slice(0, 8)
      .map((r) => [r.id.slice(7), r.delta]),
    modules: rows
      .filter((r) => r.delta >= 150)
      .sort(bySize)
      .slice(0, 15),
    lazy: diffLazy(base, head, labels),
  };
}

const n = (v: number) => v.toLocaleString("en-US");
const signed = (v: number) => `${v >= 0 ? "+" : "-"}${n(Math.abs(Math.round(v)))}`;

const HEADINGS = {
  pass: "### Entry bundle: ✅ within the growth limit",
  fail: "### Entry bundle: ❌ over the growth limit",
  "no-base": "### Entry bundle: ⚠️ not compared (no base report)",
} as const;

function table(header: string[], rows: string[][]): string[] {
  return [
    "",
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "--").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ];
}

export function renderMarkdown(v: Verdict): string {
  const out: string[] = [HEADINGS[v.status]];
  const { base, head } = v;
  if (!base) {
    out.push(
      "",
      `The base commit's report is not available, so growth was not checked. Entry now: ${n(head.total)} B gzip (JS ${n(head.js)}, CSS ${n(head.css)}).`,
    );
    return out.join("\n");
  }
  out.push(
    ...table(
      ["", "base", "head", "Δ gzip B"],
      [
        ["entry total (JS + CSS)", n(base.total), n(head.total), signed(v.delta)],
        ["JS", n(base.js), n(head.js), signed(head.js - base.js)],
        ["CSS", n(base.css), n(head.css), signed(head.css - base.css)],
      ],
    ),
  );
  if (v.external !== 0) {
    out.push(
      "",
      `AI data-source content moved ${safe(base.dsContentSha.slice(0, 8))} → ${safe(head.dsContentSha.slice(0, 8))}: about ${signed(v.external)} B of the change comes from that repository and is not charged to this PR.`,
    );
  }
  const allowance = v.overrideApplied
    ? `, includes the ${n(LABEL_ALLOWANCE_BYTES)} B \`${OVERRIDE_LABEL}\` allowance`
    : "";
  out.push(
    "",
    `Growth from this PR's own code: **${signed(v.own)} B** (limit ${signed(v.limit)} B${allowance}).`,
  );
  if (v.doors.length) {
    out.push(
      "",
      "**New imports that let code into the entry** (an entry module → the module it newly imports, with everything that came in behind it)",
    );
    out.push(
      ...table(
        ["entry module", "newly imported", "Δ B", "modules"],
        v.doors.map((d) => [
          fromCell(d),
          `\`${labelOf(d.to)}\``,
          signed(d.bytes),
          String(d.modules),
        ]),
      ),
    );
  }
  if (v.groups.length)
    out.push(
      "",
      "**Growth by package / directory**",
      ...table(
        ["group", "Δ B"],
        v.groups.map(([g, d]) => [safe(g), signed(d)]),
      ),
    );
  if (v.locales.length)
    out.push(
      "",
      "**Locale namespaces in the entry**",
      ...table(
        ["namespace", "Δ B"],
        v.locales.map(([k, d]) => [safe(k), signed(d)]),
      ),
    );
  if (v.modules.length) {
    out.push(
      "",
      "**Largest new or grown modules**",
      ...table(
        ["module", "", "Δ B", "entered through"],
        v.modules.map((m) => [
          `\`${safe(m.id)}\``,
          m.kind,
          signed(m.delta),
          m.door ? `\`${safe(m.door)}\`` : "",
        ]),
      ),
    );
  }
  out.push(
    "",
    "_Totals are real gzip. Module, group and namespace numbers are each module minified and gzipped on its own, so they do not add up to the total._",
  );
  if (v.status === "fail") out.push("", failureAdvice(v));
  return out.join("\n");
}

function failureAdvice(v: Verdict): string {
  const top = v.doors[0];
  const edge = top
    ? `Start with ${fromCell(top)} → \`${labelOf(top.to)}\` (${signed(top.bytes)} B): `
    : "";
  return `${edge}load the new code lazily (dynamic \`import()\` for routes, dialogs and heavy packages; locale text follows the code that names it). If it must be in the entry, add the \`${OVERRIDE_LABEL}\` label, state the reason in the PR body, then re-run the failed job.`;
}

const LAZY_HEADINGS = {
  pass: "### Lazy chunks: ✅ within the growth limit",
  fail: "### Lazy chunks: ❌ over the growth limit",
  skipped: "### Lazy chunks: ⚠️ not compared",
} as const;

export function renderLazyMarkdown(v: LazyVerdict): string {
  const out: string[] = [LAZY_HEADINGS[v.status]];
  if (v.status === "skipped" || !v.base || !v.head) {
    const now = v.head
      ? ` Lazy chunks now: ${n(v.head.total)} B gzip, translation chunks ${n(v.head.localeTotal)} B.`
      : "";
    out.push("", `${v.note}${now}`);
    return out.join("\n");
  }
  const { base, head } = v;
  out.push(
    ...table(
      ["", "base", "head", "Δ gzip B"],
      [
        ["lazy total (JS + CSS, no translations)", n(base.total), n(head.total), signed(v.delta)],
        [
          "translation chunks (not checked)",
          n(base.localeTotal),
          n(head.localeTotal),
          signed(head.localeTotal - base.localeTotal),
        ],
      ],
    ),
    "",
    `Net lazy growth: **${signed(v.charged)} B** (limit ${signed(LAZY_MAX_GROWTH_BYTES)} B). Code that moved between chunks or a renamed chunk does not count; an existing chunk that grew more than ${n(LAZY_CHUNK_WARN_BYTES)} B gets a warning only.`,
  );
  if (v.entryOffset < 0)
    out.push(
      "",
      `The entry shrank ${n(-v.entryOffset)} B, so lazy growth of ${signed(v.delta)} B counts as ${signed(v.charged)} B: code moved out of the entry is not charged.`,
    );
  if (v.status === "fail" || (v.overrideApplied && v.charged > LAZY_MAX_GROWTH_BYTES))
    out.push("", lazyAdvice(v));
  if (v.rows.length)
    out.push(
      "",
      "**Largest lazy chunk changes**",
      ...table(
        ["chunk", "", "base", "head", "Δ B"],
        v.rows.map((r) => [`\`${safe(r.key)}\``, r.kind, n(r.base), n(r.head), signed(r.delta)]),
      ),
    );
  return out.join("\n");
}

export function lazyAdvice(v: LazyVerdict): string {
  if (v.overrideApplied)
    return `The \`${LAZY_OVERRIDE_LABEL}\` label is set, so this growth is accepted.`;
  return `Lazy chunks grew ${signed(v.charged)} B gzip (limit ${signed(LAZY_MAX_GROWTH_BYTES)} B). Load heavy packages only where they are used (dynamic \`import()\`), or add the \`${LAZY_OVERRIDE_LABEL}\` label, state the reason in the PR body, then re-run the failed job.`;
}

export function annotation(v: Verdict): string {
  if (v.status === "no-base")
    return "No base report for the commit this PR is merged onto; entry growth was not checked.";
  return `Entry grew ${signed(v.own)} B gzip from this PR (limit ${signed(v.limit)} B). ${failureAdvice(v)}`.replace(
    /\n/g,
    " ",
  );
}
