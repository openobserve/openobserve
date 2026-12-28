// Splits en-US.json at build time: the entry keeps the keys the first screen's modules name, and
// every other key loads in a section chunk imported by each module that names it.
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

// Vite writes every path with "/", also on Windows, where the default join writes backslashes and no path would match.
const { dirname, join } = posix;

type Messages = Record<string, unknown>;

export interface LocaleSplit {
  /** Keys that the entry keeps. */
  entry: Messages;
  /** Per section, the module payload: its keys the entry lacks, plus their linked keys. */
  chunks: Record<string, Messages>;
  /** Sections whose keys are referenced by `code` and not all in the entry. */
  sectionsFor(code: string): string[];
  /** Sections that the sign-in page needs beyond the entry text. */
  signInSections: string[];
  /** Divides another language's messages into what the sign-in page needs and the rest. */
  splitLanguage(messages: Messages): { first: Messages; rest: Messages };
}

const SECTION_ID = "virtual:locale-section/";
const LOADERS_ID = "virtual:locale-section-loaders";
const TEXT_ID = "virtual:locale-text/";
const TEXT_LOADERS_ID = "virtual:locale-text-loaders";

const leavesOf = (messages: Messages): Map<string, unknown> => {
  const out = new Map<string, unknown>();
  const walk = (node: Messages, prefix: string) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === "object" && !Array.isArray(value))
        walk(value as Messages, path);
      else out.set(path, value);
    }
  };
  walk(messages, "");
  return out;
};

const setPath = (target: Messages, path: string, value: unknown) => {
  const parts = path.split(".");
  let node = target;
  for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as Messages;
  node[parts[parts.length - 1]] = value;
};

// vue-i18n linked messages: `@:a.b`, `@:(a.b)` and `@:{'a.b'}`, each optionally with a modifier (`@.lower:`).
const LINK = /@(?:\.\w+)?:\s*(?:\{\s*'([^']+)'\s*\}|\(([^)]+)\)|([A-Za-z0-9_.-]+))/g;

/** Keys that a message links to. */
export const linkTargets = (message: string): string[] =>
  Array.from(message.matchAll(LINK), (m) => m[1] ?? m[2] ?? m[3]);

/** Module graph edges a file loads at once (static imports and re-exports, type-only ones left out). */
function staticImports(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s;}])(import|export)\s+(type\s+)?(?:[^"'`;]*?\sfrom\s*)?["']([^"']+)["']/g;
  for (const m of text.matchAll(re)) if (!m[2]) out.push(m[3]);
  return out;
}

const EXTENSIONS = [
  "",
  ".ts",
  ".vue",
  ".js",
  ".tsx",
  ".jsx",
  ".json",
  "/index.ts",
  "/index.js",
  "/index.vue",
];
const isTestFile = (file: string) =>
  /\.(spec|test)\.[jt]sx?$/.test(file) || /\/(__mocks__|__tests__|test)\//.test(file);

/** Source files of src/ that load with the first screen: main.ts and the app frame, following static imports. */
export function eagerSourceFiles(
  srcDir: string,
  roots = ["main.ts", "layouts/MainLayout.vue"],
): Set<string> {
  const files = new Set(
    (readdirSync(srcDir, { recursive: true }) as string[])
      .filter((f) => /\.(ts|tsx|js|jsx|vue|json)$/.test(f))
      .map((f) => join(srcDir, f.replaceAll("\\", "/")))
      .filter((f) => !isTestFile(f)),
  );
  const resolveSpec = (spec: string, from: string): string[] => {
    const bare = spec.split("?")[0];
    let bases: string[] = [];
    if (bare.startsWith("@/")) bases = [join(srcDir, bare.slice(2))];
    else if (bare.startsWith("@enterprise/")) bases = [join(srcDir, "enterprise", bare.slice(12))];
    else if (bare.startsWith("@zo/"))
      bases = [join(srcDir, bare.slice(4)), join(srcDir, "enterprise", bare.slice(4))];
    else if (bare.startsWith(".")) bases = [join(dirname(from), bare)];
    return bases.flatMap(
      (base) => EXTENSIONS.map((ext) => base + ext).find((p) => files.has(p)) ?? [],
    );
  };
  const seen = new Set<string>();
  const stack = roots.map((r) => join(srcDir, r));
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file) || !files.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".json")) continue;
    for (const spec of staticImports(readFileSync(file, "utf8")))
      stack.push(...resolveSpec(spec, file));
  }
  return seen;
}

const sectionName = (key: string) => key.slice(0, key.indexOf("."));

const groupBySection = (keys: Iterable<string>) => {
  const out = new Map<string, string[]>();
  for (const key of keys) {
    const section = sectionName(key);
    if (!out.has(section)) out.set(section, []);
    out.get(section)!.push(key);
  }
  return out;
};

export function computeLocaleSplit(srcDir: string, messages: Messages): LocaleSplit {
  const literal = new RegExp(
    `["'\`]((?:${Object.keys(messages).join("|")})\\.[A-Za-z0-9_.-]*)`,
    "g",
  );
  const prefixesIn = (code: string) => [
    ...new Set(Array.from(code.matchAll(literal), (m) => m[1])),
  ];

  const leaves = leavesOf(messages);
  const bySection = groupBySection(leaves.keys());
  const matching = (prefix: string, pool: Map<string, string[]>) =>
    (pool.get(sectionName(prefix)) ?? []).filter((k) => k.startsWith(prefix));

  // A key whose message links to another key (`@:other.key`) needs that key loaded with it.
  const withLinks = (
    keys: Iterable<string>,
    skip: Set<string>,
    texts = leaves,
    pool = bySection,
  ) => {
    const out = new Set(keys);
    const stack = [...out];
    while (stack.length) {
      const value = texts.get(stack.pop()!);
      if (typeof value !== "string") continue;
      for (const target of linkTargets(value)) {
        for (const k of matching(target, pool))
          if ((k === target || k.startsWith(`${target}.`)) && !out.has(k) && !skip.has(k)) {
            out.add(k);
            stack.push(k);
          }
      }
    }
    return out;
  };

  const eagerPrefixes = new Set<string>();
  for (const file of eagerSourceFiles(srcDir))
    for (const p of prefixesIn(readFileSync(file, "utf8"))) eagerPrefixes.add(p);
  const entryLeaves = withLinks(
    [...eagerPrefixes].flatMap((p) => matching(p, bySection)),
    new Set(),
  );

  const entry: Messages = {};
  for (const [key, value] of leaves) if (entryLeaves.has(key)) setPath(entry, key, value);
  const restLeaves = groupBySection([...leaves.keys()].filter((key) => !entryLeaves.has(key)));
  const chunks: Record<string, Messages> = {};
  for (const [section, keys] of restLeaves) {
    const payload: Messages = {};
    for (const key of withLinks(keys, entryLeaves)) setPath(payload, key, leaves.get(key));
    chunks[section] = payload;
  }

  // Build guard: a linked key missing when its message renders shows as empty text.
  const broken: string[] = [];
  const hasLeaf = (payload: Messages, path: string) =>
    typeof path
      .split(".")
      .reduce<unknown>((n, part) => (n as Messages | undefined)?.[part], payload) === "string";
  const checkLinks = (payload: Messages, label: string) => {
    for (const [key, value] of leavesOf(payload))
      if (typeof value === "string")
        for (const target of linkTargets(value))
          if (!hasLeaf(entry, target) && !hasLeaf(payload, target))
            broken.push(`${label}: ${key} -> ${target}`);
  };
  checkLinks(entry, "entry");
  for (const [section, payload] of Object.entries(chunks)) checkLinks(payload, section);
  if (broken.length)
    throw new Error(
      `locale-split: linked keys that are not loaded with their message:\n${broken.join("\n")}`,
    );

  const cache = new Map<string, string | null>();
  const sectionOf = (prefix: string) => {
    if (!cache.has(prefix)) {
      cache.set(prefix, matching(prefix, restLeaves).length ? sectionName(prefix) : null);
    }
    return cache.get(prefix)!;
  };
  const sectionsFor = (code: string) =>
    [...new Set(prefixesIn(code).map(sectionOf))].filter((s): s is string => s !== null).sort();

  const signInCode = [...eagerSourceFiles(srcDir, ["views/Login.vue"])].map((file) =>
    readFileSync(file, "utf8"),
  );
  const signInSections = sectionsFor(signInCode.join("\n"));
  const splitLanguage = (other: Messages) => {
    const texts = leavesOf(other);
    const needed = [...texts.keys()].filter(
      (key) => entryLeaves.has(key) || signInSections.includes(sectionName(key)),
    );
    const firstLeaves = withLinks(needed, new Set(), texts, groupBySection(texts.keys()));
    const first: Messages = {};
    const rest: Messages = {};
    for (const [key, value] of texts) setPath(firstLeaves.has(key) ? first : rest, key, value);
    return { first, rest };
  };

  return { entry, chunks, sectionsFor, signInSections, splitLanguage };
}

interface PluginOptions {
  /** Add the section imports to modules (off under unit tests, which merge the whole file). */
  inject: boolean;
}

interface BundleChunk {
  type: string;
  fileName: string;
  code?: string;
  imports?: string[];
  moduleIds?: string[];
}

/** `en-US.json?split` is the entry text; `virtual:locale-section/<name>` registers one section's other keys. */
export function localeSplitPlugin({ inject }: PluginOptions) {
  let srcDir = "";
  let languagesDir = "";
  let enFile = "";
  let registry = "";
  let isBuild = false;
  let state: LocaleSplit | null = null;
  const get = () =>
    (state ??= computeLocaleSplit(srcDir, JSON.parse(readFileSync(enFile, "utf8"))));
  const configResolved = (config: { root: string; command?: string }) => {
    srcDir = join(config.root, "src");
    languagesDir = join(srcDir, "locales/languages");
    enFile = join(languagesDir, "en-US.json");
    registry = join(srcDir, "locales/sectionRegistry.ts");
    isBuild = inject && config.command === "build";
  };
  // Only a build divides the other languages: only its lazy imports wait for the rest (renderDynamicImport below).
  const languageParts = (name: string) =>
    isBuild
      ? `{first: () => import("${TEXT_ID}first/${name}"), rest: () => import("${TEXT_ID}rest/${name}")}`
      : `{first: () => import(${JSON.stringify(join(languagesDir, `${name}.json`))})}`;
  return [
    {
      name: "locale-split-load",
      enforce: "pre" as const,
      configResolved,
      buildStart() {
        state = null;
      },
      // Dev server: an en-US.json edit changes the split, so the text and every module's section imports are rebuilt.
      handleHotUpdate({
        file,
        server,
      }: {
        file: string;
        server: { moduleGraph: { invalidateAll(): void }; ws: { send(payload: object): void } };
      }) {
        if (file !== enFile) return;
        state = null;
        server.moduleGraph.invalidateAll();
        server.ws.send({ type: "full-reload" });
        return [];
      },
      resolveId(id: string) {
        const isVirtual =
          [LOADERS_ID, TEXT_LOADERS_ID].includes(id) ||
          id.startsWith(SECTION_ID) ||
          id.startsWith(TEXT_ID);
        return isVirtual ? `\0${id}` : null;
      },
      load(this: { addWatchFile(file: string): void }, id: string) {
        const [file, query = ""] = id.split("?");
        if (file === enFile && new URLSearchParams(query).has("split")) {
          this.addWatchFile(enFile);
          return JSON.stringify(get().entry);
        }
        if (id === `\0${LOADERS_ID}`) {
          const names = Object.keys(get().chunks);
          return `export default {${names.map((n) => `${JSON.stringify(n)}: () => import(${JSON.stringify(SECTION_ID + n)})`).join(",")}};`;
        }
        if (id === `\0${TEXT_LOADERS_ID}`) {
          const names = readdirSync(languagesDir)
            .filter((f) => f.endsWith(".json") && f !== "en-US.json")
            .map((f) => f.slice(0, -".json".length));
          const signInSections = isBuild ? get().signInSections : [];
          return `export default {${names.map((n) => `${JSON.stringify(n)}: ${languageParts(n)}`).join(",")}};\nexport const signInSections = ${JSON.stringify(signInSections)};`;
        }
        if (id.startsWith(`\0${TEXT_ID}`)) {
          const [part, name] = id.slice(TEXT_ID.length + 1).split("/") as [
            "first" | "rest",
            string,
          ];
          const messages = JSON.parse(readFileSync(join(languagesDir, `${name}.json`), "utf8"));
          const payload = get().splitLanguage(messages)[part];
          return `export default JSON.parse(${JSON.stringify(JSON.stringify(payload))});`;
        }
        if (id.startsWith(`\0${SECTION_ID}`)) {
          const name = id.slice(SECTION_ID.length + 1);
          const payload = get().chunks[name];
          if (!payload) throw new Error(`en-US.json has no split section "${name}"`);
          return `import { addLocaleSection } from ${JSON.stringify(registry)};\naddLocaleSection(${JSON.stringify(name)}, JSON.parse(${JSON.stringify(JSON.stringify(payload))}));\n`;
        }
        return null;
      },
    },
    {
      name: "locale-split-inject",
      enforce: "post" as const,
      configResolved,
      transform(code: string, id: string) {
        if (!inject || id.startsWith("\0") || id.includes("/node_modules/")) return null;
        const [file, query = ""] = id.split("?");
        if (!file.startsWith(`${srcDir}/`) || file.startsWith(join(srcDir, "locales/languages")))
          return null;
        if (
          !/\.(vue|ts|tsx|js|jsx|json)$/.test(file) ||
          /(^|&)(raw|url|inline|worker|sharedworker)\b|type=style/.test(query)
        )
          return null;
        const sections = get().sectionsFor(code);
        if (!sections.length) return null;
        // Appended, so earlier source positions (and the sourcemap) do not move; imports hoist anyway.
        return {
          code: `${code}\n${sections.map((s) => `import ${JSON.stringify(SECTION_ID + s)};`).join("\n")}\n`,
          map: null,
        };
      },
      // A lazy part of the app waits for its text in the active language, so a page never shows English first.
      renderDynamicImport({ targetModuleId }: { targetModuleId: string | null }) {
        const isAppCode =
          inject &&
          targetModuleId?.startsWith(`${srcDir}/`) &&
          !targetModuleId.startsWith(languagesDir);
        return isAppCode
          ? { left: "import(", right: ").then(globalThis.__localeTextReady)" }
          : null;
      },
      // Build guard: every chunk must reach, through static imports, the sections its own text names.
      generateBundle(
        this: { error(message: string): never },
        _options: unknown,
        bundle: Record<string, BundleChunk>,
      ) {
        if (!inject) return;
        const split = get();
        const sectionsIn = (fileName: string, seen = new Set<string>()): Set<string> => {
          const out = new Set<string>();
          const stack = [fileName];
          while (stack.length) {
            const name = stack.pop()!;
            const chunk = bundle[name];
            if (seen.has(name) || !chunk || chunk.type !== "chunk") continue;
            seen.add(name);
            for (const id of chunk.moduleIds ?? [])
              if (id.startsWith(`\0${SECTION_ID}`)) out.add(id.slice(SECTION_ID.length + 1));
            stack.push(...(chunk.imports ?? []));
          }
          return out;
        };
        const missing: string[] = [];
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk" || !chunk.code) continue;
          // Translation files hold prose ("l'ingestion."), not key references.
          if (
            chunk.moduleIds?.every(
              (id) => id.includes("/src/locales/languages/") || id.startsWith(`\0${TEXT_ID}`),
            )
          )
            continue;
          const needed = split.sectionsFor(chunk.code);
          if (!needed.length) continue;
          const have = sectionsIn(chunk.fileName);
          for (const s of needed) if (!have.has(s)) missing.push(`${chunk.fileName}: ${s}`);
        }
        if (missing.length)
          this.error(
            `locale-split: chunks name keys whose text they do not load:\n${missing.join("\n")}`,
          );
      },
    },
  ];
}
