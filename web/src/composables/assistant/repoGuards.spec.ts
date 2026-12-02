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

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const WEB = resolve(__dirname, "../../..");
const SRC = join(WEB, "src");

// Frozen allow-lists: legacy code that predates the assistant rules. They only shrink; the remaining AI-event entries are live legacy emitters.
const LEGACY_AI_EVENT_FILES = ["composables/useNLQuery.ts", "services/ai_toolsets.ts"];
const LEGACY_ASSISTANT_UI = [/^components\/ai-assistant\/welcome\//];
const AUTO_AWESOME_CALL_SITES = [
  "components/alerts/AlertsDestinationList.vue",
  "components/alerts/IncidentAiAnalysisCell.vue",
  "components/alerts/IncidentRCAAnalysis.vue",
  "components/alerts/TemplateList.vue",
  // Auto-Observe call sites that are main's own, untouched by the assistant work.
  "components/autoobserve/insight/InsightBlock.vue",
  "components/autoobserve/live/LivePaged.vue",
  "components/autoobserve/detailed/LivePolicy.vue",
  "components/autoobserve/live/LiveIssueBody.vue",
  "components/autoobserve/mock/live/LivePaged.vue",
  "components/alerts/rca/RcaAnalysisBar.vue",
  "components/login/firstSourceOptions.ts",
  // Main's folder icon picker lists every registry icon by name; it is a catalog, not an assistant glyph.
  "lib/forms/EmojiPicker/flatIconCatalog.ts",
  "layouts/MainLayout.vue",
  "components/rum/productAnalytics/funnelParts/FunnelAddStep.vue",
  "components/settings/ServiceIdentitySetup.vue",
  "components/settings/TestModelMatchDialog.vue",
  "enterprise/components/onlineEvals/ScorerList.vue",
  "enterprise/components/onlineEvals/quality/QualityConfigsTable.vue",
  "enterprise/views/AIObservability/AgentSignalDetailPanel.vue",
  "enterprise/views/AIObservability/Index.vue",
  "lib/core/EmptyState/presets.ts",
  "lib/core/Icon/OIcon.icons.ts",
  "plugins/traces/LLMInsightsDashboard.vue",
  "views/Infrastructure/kubernetes2/K8sAttentionList.vue",
  "views/Infrastructure/kubernetes2/K8sDetailsDrawer.vue",
  "views/OverviewTab.vue",
];
// IW-01 AC 4: the assistant's legacy look may be read only by its own files (plus the frozen legacy consumers below).
const AI_TOKEN_OWNERS = [
  /^components\/ai-assistant\//,
  /^components\/common\/O2AIContextAddBtn\.vue$/,
  /^components\/Header\.vue$/,
  /^lib\/styles\/tokens\//,
  /^styles\/utilities\.css$/,
];
const AI_TOKEN_LEGACY_CONSUMERS = [
  "components/alerts/IncidentTimeline.vue",
  "components/autoobserve/v2/ChangesPage.vue",
  "components/autoobserve/mock/v2/ChangesPage.vue",
  "enterprise/components/AIObservability/VersionOverlayChart.vue",
  "enterprise/components/ServiceVersions/RumVersionChart.vue",
  "enterprise/components/ServiceVersions/VersionCompareDrawer.vue",
  "enterprise/components/ServiceVersions/VersionSummaryTiles.vue",
  "components/dbm/DbmSuggestFixButton.vue",
  "components/QueryEditor.vue",
  "lib/core/Button/OButton.vue",
  "lib/core/EmptyState/EmptyStateIngestionChip.vue",
  "utils/activityTimeline.ts",
  "views/HomeView.vue",
];
const AI_ASSISTANT_KEYS: string[] = [
  "aiChat.confirmToolExecution",
  "aiChat.entity.action",
  "aiChat.entity.alert",
  "aiChat.entity.dashboard",
  "aiChat.entity.folder",
  "aiChat.entity.function",
  "aiChat.entity.panel",
  "aiChat.entity.pipeline",
  "aiChat.entity.report",
  "aiChat.entity.stream",
  "aiChat.entity.user",
  "aiChat.errorOccurred",
  "aiChat.toolExecutionFailed",
  "aiChat.unexpectedError",
  "capabilities.alert.description",
  "capabilities.alert.prompt",
  "capabilities.alert.title",
  "capabilities.dashboard.description",
  "capabilities.dashboard.prompt",
  "capabilities.dashboard.title",
  "capabilities.incident.description",
  "capabilities.incident.prompt",
  "capabilities.incident.title",
  "capabilities.query.description",
  "capabilities.query.prompt",
  "capabilities.query.title",
  "creditsExhausted",
  "creditsExhaustedWithRemedy",
  "deleteChatConfirmMessage",
  "deleteChatWithLinksMessage",
  "greeting.afternoon",
  "greeting.evening",
  "greeting.morning",
  "greeting.night",
  "greetingNamed.afternoon",
  "greetingNamed.evening",
  "greetingNamed.morning",
  "greetingNamed.night",
  "messageFailedToSend",
  "placeholderRotation.one",
  "placeholderRotation.three",
  "placeholderRotation.two",
  "responseStoppedByUser",
  "suggestions.lastAlertFired",
  "suggestions.mapStreamSchema",
  "suggestions.promqlCpu",
  "suggestions.regexRedact",
  "suggestions.vrlParseJson",
  "turnErrorCode",
  "turnFailed",
  "turnInterrupted",
  "turnRunning",
  "turnRunningViewer",
  "viewInTarget",
  "viewTarget",
  "welcome.taglineHighlight",
  "welcome.tryOneOfThese",
];
// Status dots and switch tracks only; every composer control is a 6 px square.
const ROUNDED_FULL_FILES = [
  "components/ai-assistant/common/AssistantStatusDot.vue",
  "components/ai-assistant/composer/AssistantDictationWave.vue",
  "components/ai-assistant/composer/AssistantMenuSwitchRow.vue",
  "components/ai-assistant/composer/AssistantAgentPill.vue",
  // Home's chats rail: the pill search and view tabs, and its small row dot.
  "components/ai-assistant/history/AssistantHistoryList.vue",
  "components/ai-assistant/history/AssistantHistoryRow.vue",
  // The round jump-to-latest button.
  "components/ai-assistant/transcript/AssistantTranscript.vue",
  // The floating launcher's working-dots pill.
  "components/ai-assistant/shell/AssistantFloatingLauncher.vue",
  // The minimised chats' row dot, shown when a chat has no signal.
  "components/ai-assistant/shell/AssistantMinimisedEdge.vue",
];

const PURE_CONSTRUCTORS = new Set(["Set", "Map"]);

const TOP_LEVEL_DECLARATIONS = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ImportEqualsDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.EmptyStatement,
]);

interface SourceFile {
  path: string;
  text: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const sources: SourceFile[] = walk(SRC)
  .map((full) => relative(SRC, full).split("\\").join("/"))
  .filter((path) => /\.(vue|ts|js|css)$/.test(path))
  .filter(
    (path) =>
      !/\.(spec|test)\.[jt]s$/.test(path) && !/(^|\/)(__fixtures__|__mocks__|test)\//.test(path),
  )
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));

const inAssistantUi = (path: string) =>
  path.startsWith("components/ai-assistant/") && !LEGACY_ASSISTANT_UI.some((re) => re.test(path));

const offenders = (predicate: (file: SourceFile) => boolean) =>
  sources.filter(predicate).map((file) => file.path);

// Function bodies do not run at import, so only calls outside them count.
function importTimeCalls(node: ts.Node, out: ts.Node[] = []): ts.Node[] {
  if (ts.isFunctionLike(node)) return out;
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) out.push(node);
  ts.forEachChild(node, (child) => {
    importTimeCalls(child, out);
  });
  return out;
}

function calleeRoot(expression: ts.Expression): ts.Expression {
  let node = expression;
  while (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) node = node.expression;
  return node;
}

function isAllowedImportTimeCall(call: ts.Node, file: ts.SourceFile, zodRoots: Set<string>) {
  if (/[@#]__PURE__/.test(file.text.slice(call.getFullStart(), call.getStart(file)))) return true;
  if (ts.isNewExpression(call)) {
    return ts.isIdentifier(call.expression) && PURE_CONSTRUCTORS.has(call.expression.text);
  }
  const root = calleeRoot((call as ts.CallExpression).expression);
  return ts.isIdentifier(root) && zodRoots.has(root.text);
}

// A top-level const built from `z` is itself a schema, so chaining on it (`schema.optional()`) stays pure.
function disallowedImportTimeCalls(file: ts.SourceFile): ts.Node[] {
  const zodRoots = new Set(["z"]);
  const disallowed: ts.Node[] = [];
  for (const statement of file.statements) {
    const bad = importTimeCalls(statement).filter(
      (call) => !isAllowedImportTimeCall(call, file, zodRoots),
    );
    disallowed.push(...bad);
    if (bad.length || !ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const init = declaration.initializer;
      if (init && ts.isIdentifier(declaration.name) && ts.isCallExpression(init)) {
        const root = calleeRoot(init.expression);
        if (ts.isIdentifier(root) && zodRoots.has(root.text)) zodRoots.add(declaration.name.text);
      }
    }
  }
  return disallowed;
}

function leaves(node: unknown, path = "", out: [string, string][] = []): [string, string][] {
  if (typeof node === "string") out.push([path, node]);
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node))
      leaves(value, path ? `${path}.${key}` : key, out);
  }
  return out;
}

const locale = JSON.parse(readFileSync(join(SRC, "locales/languages/en-US.json"), "utf8"));

describe("assistant repo guards", () => {
  it("never wipes sessionStorage outright, so a forced logout keeps assistant drafts (round 1 E-01)", () => {
    expect(offenders((f) => /sessionStorage\.clear\(\)/.test(f.text))).toEqual([]);
  });

  it("changes placement only inside the store", () => {
    expect(
      offenders(
        (f) =>
          /shell\.placement\s*=[^=]/.test(f.text) &&
          f.path !== "composables/assistant/assistantStore.ts",
      ),
    ).toEqual([]);
  });

  it("builds ai_* events only in services/assistantAnalytics.ts", () => {
    // `trackAssistant` is the sanctioned door into the builder, so its call sites are not offenders.
    const call =
      /\b(?!trackAssistant\b)\w*(?:track|addAction)\w*\s*\(\s*(?:[\w.]+\s*,\s*)?["'`]ai_[a-z_]+/;
    expect(
      offenders(
        (f) =>
          call.test(f.text) &&
          f.path !== "services/assistantAnalytics.ts" &&
          !LEGACY_AI_EVENT_FILES.includes(f.path),
      ),
    ).toEqual([]);
  });

  it("keeps v-html out of assistant components except transcript/markdown.ts", () => {
    expect(
      offenders(
        (f) =>
          inAssistantUi(f.path) &&
          /\bv-html\b/.test(f.text) &&
          f.path !== "components/ai-assistant/transcript/markdown.ts",
      ),
    ).toEqual([]);
  });

  it.each([
    ["ai-gradient", /ai-gradient/],
    ["gradient-ai", /gradient-ai/],
    ["chat-bubble-", /chat-bubble-/],
    ["uppercase", /\buppercase\b/],
    ['OIcon name="', /<OIcon[^>]*\sname="/],
  ])("bans %s in assistant components", (_label, pattern) => {
    // The header AI button and the minimised chats tab keep the app-wide gradient look, so only they may use the AI tokens.
    const allowed = (path: string) =>
      /gradient-ai|ai-gradient/.test(pattern.source) &&
      [
        "components/ai-assistant/shell/AssistantHeaderButton.vue",
        "components/ai-assistant/shell/AssistantMinimisedEdge.vue",
      ].includes(path);
    expect(
      offenders((f) => inAssistantUi(f.path) && !allowed(f.path) && pattern.test(f.text)),
    ).toEqual([]);
  });

  it("allows rounded-full only in status dots, switch tracks, the agent pill and Home's chats rail", () => {
    expect(
      offenders(
        (f) =>
          inAssistantUi(f.path) &&
          /\brounded-full\b/.test(f.text) &&
          !ROUNDED_FULL_FILES.includes(f.path),
      ),
    ).toEqual([]);
  });

  it("names auto-awesome only at the frozen call sites; the assistant draws its spark", () => {
    const found = offenders((f) => /["']auto-awesome["']|\/auto-awesome/.test(f.text));
    expect(found.filter((path) => !AUTO_AWESOME_CALL_SITES.includes(path))).toEqual([]);
    expect(found).not.toContain("components/ai-assistant/common/glyphs.ts");
    expect(found).not.toContain("plugins/traces/ThreadView.vue");
  });

  it("adds no aiAssistant.* keys", () => {
    const keys = leaves(locale.aiAssistant).map(([key]) => key);
    expect(keys.sort()).toEqual(AI_ASSISTANT_KEYS);
  });

  it("reads --color-ai-accent, --color-chat-bubble-* and --color-gradient-ai* only from the assistant's files", () => {
    const found = offenders((f) => /ai-accent|chat-bubble-|gradient-ai/.test(f.text));
    const outside = found.filter((path) => !AI_TOKEN_OWNERS.some((re) => re.test(path)));
    expect(outside.filter((path) => !AI_TOKEN_LEGACY_CONSUMERS.includes(path))).toEqual([]);
    expect(
      found.filter(
        (path) =>
          !AI_TOKEN_LEGACY_CONSUMERS.includes(path) &&
          /plugins\/traces\/|enterprise\/(components|views)\/AIObservability/.test(path),
      ),
    ).toEqual([]);
  });

  it("keeps every composables/assistant module free of import-time side effects", () => {
    const files = sources.filter(
      (f) => f.path.startsWith("composables/assistant/") && f.path.endsWith(".ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    const statements = files.flatMap((f) =>
      ts
        .createSourceFile(f.path, f.text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
        .statements.filter((s) => !TOP_LEVEL_DECLARATIONS.has(s.kind))
        .map(
          (s) =>
            `${f.path}: ${s.getText(ts.createSourceFile(f.path, f.text, ts.ScriptTarget.Latest)).slice(0, 60)}`,
        ),
    );
    expect(statements).toEqual([]);
  });

  it("runs no top-level call in composables/assistant except zod schemas, new Set/Map and @__PURE__", () => {
    const files = sources.filter(
      (f) => f.path.startsWith("composables/assistant/") && f.path.endsWith(".ts"),
    );
    const calls = files.flatMap((f) => {
      const file = ts.createSourceFile(f.path, f.text, ts.ScriptTarget.Latest, true);
      return disallowedImportTimeCalls(file).map(
        (call) => `${f.path}: ${call.getText(file).slice(0, 60)}`,
      );
    });
    expect(calls).toEqual([]);
  });

  it.each([
    ["const a = setup();", false],
    ["export const a = new Worker('x');", false],
    ["const a = z.object({}).strict();", true],
    ["const a = new Map([[1, 2]]);", true],
    ["const a = /* @__PURE__ */ build();", true],
    ["const a = () => track();", true],
    ["const a = { b: register() };", false],
    ["const a = z.string();\nconst b = a.optional();", true],
    ["const a = make();\nconst b = a.optional();", false],
  ])("judges %j as side-effect free: %s", (code, allowed) => {
    const file = ts.createSourceFile("probe.ts", code, ts.ScriptTarget.Latest, true);
    expect(disallowedImportTimeCalls(file).length === 0).toBe(allowed);
  });

  it("resolves every assistant colour utility to a registered token", () => {
    const css = readFileSync(join(SRC, "lib/styles/tokens/component.css"), "utf8");
    const registered = new Set(
      [...css.matchAll(/@theme inline \{([\s\S]*?)\n\}/g)].flatMap((block) =>
        [...block[1].matchAll(/--color-([a-z0-9-]+):/g)].map((m) => m[1]),
      ),
    );
    const used = new Set(
      sources
        .filter((f) => inAssistantUi(f.path))
        .flatMap((f) =>
          [...f.text.matchAll(/\b(?:bg|text|ring|border)-(assistant-[a-z-]+)/g)].map((m) => m[1]),
        ),
    );
    expect(used.size).toBeGreaterThan(0);
    expect([...used].filter((name) => !registered.has(name))).toEqual([]);
  });
});

describe("assistant lint config", () => {
  it("keeps the global vue-i18n useI18n ban on assistant files", async () => {
    const { ESLint } = await import("eslint");
    const eslint = new ESLint({ cwd: WEB });
    const config = await eslint.calculateConfigForFile(
      join(WEB, "src/components/ai-assistant/x.vue"),
    );
    const [, options] = config.rules["no-restricted-imports"];
    expect(options.paths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "vue-i18n", importNames: ["useI18n"] }),
      ]),
    );
    expect(config.rules["vue/no-v-html"][0]).toBe(2);
    expect(config.rules["vuejs-accessibility/no-autofocus"][0]).toBe(2);
  }, 60_000);
});
