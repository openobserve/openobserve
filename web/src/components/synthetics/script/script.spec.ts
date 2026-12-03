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

import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts === "object" ? key + " " + JSON.stringify(opts) : key,
  })),
}));

const breakpoint = { isMobile: false, isTablet: false, isDesktop: true };
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => breakpoint.isMobile),
      isTablet: computed(() => breakpoint.isTablet),
      isDesktop: computed(() => breakpoint.isDesktop),
    }),
  };
});

import ScriptModeChoice from "./ScriptModeChoice.vue";
import ScriptEditorStep from "./ScriptEditorStep.vue";
import ScriptVariablesPanel from "./ScriptVariablesPanel.vue";
import ScriptRunDetail from "./ScriptRunDetail.vue";
import ScriptRunOutput from "./ScriptRunOutput.vue";
import ScriptSourceView from "./ScriptSourceView.vue";
import type { SyntheticsLocation } from "@/types/synthetics";
import type { ScriptRunInfo } from "@/composables/synthetics/syntheticResultsSchema";
import { emptyScript, type ScriptRowRaw } from "@/utils/synthetics/playwrightScript";

const CodeQueryEditorStub = {
  name: "CodeQueryEditor",
  props: ["query", "readOnly", "language", "editorId", "showAutoComplete"],
  emits: ["update:query"],
  template:
    '<textarea class="editor-stub" :data-language="language" :readonly="readOnly" :value="query" @input="$emit(\'update:query\', $event.target.value)" />',
};
const passthrough = (name: string, extra = "") => ({
  name,
  inheritAttrs: false,
  props: ["content", "variant", "title", "description"],
  template: `<div v-bind="$attrs" :data-variant="variant">{{ title }}{{ content }}${extra}<slot /><slot name="trigger" /><slot name="actions" /></div>`,
});
const STUBS = {
  CodeQueryEditor: CodeQueryEditorStub,
  OBanner: passthrough("OBanner"),
  OPopover: passthrough("OPopover"),
  OEmptyState: passthrough("OEmptyState"),
  OTooltip: passthrough("OTooltip"),
  OBadge: passthrough("OBadge"),
  ODropdown: passthrough("ODropdown"),
  ODropdownItem: passthrough("ODropdownItem"),
  OFile: { name: "OFile", template: "<div />", methods: { open: vi.fn() } },
};

function loc(over: Partial<SyntheticsLocation> & { id: string }): SyntheticsLocation {
  return { label: over.id, kind: "private", enabled: true, ...over } as SyntheticsLocation;
}

// ── A1: mode choice (AC 62, 73) ─────────────────────────────────────────────

describe("ScriptModeChoice", () => {
  function mountChoice(props: Record<string, unknown>) {
    return mount(ScriptModeChoice, {
      props: { modelValue: "record", scriptsEnabled: true, canAuthor: true, ...props },
      global: { stubs: STUBS },
    });
  }

  it("offers both modes on a new check", () => {
    const w = mountChoice({});
    expect(w.find('[data-test="synthetics-create-mode-record"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-create-mode-script"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-create-mode-locked"]').exists()).toBe(false);
  });

  it("shows the mode locked on a saved check", () => {
    const w = mountChoice({ modelValue: "script", locked: true });
    expect(w.find('[data-test="synthetics-create-mode-locked"]').exists()).toBe(true);
    expect(w.text()).toContain("synthetics.script.mode.locked");
  });

  it("disables the script option with the scripts-off copy", () => {
    const w = mountChoice({ scriptsEnabled: false });
    expect(w.find('[data-test="synthetics-create-scripts-off"]').text()).toContain(
      "synthetics.script.blocked.scriptsOff",
    );
    expect(
      w.find('[data-test="synthetics-create-mode-script"]').attributes("data-disabled"),
    ).toBeDefined();
  });

  it("shows the permission copy without the Q1 permission", () => {
    const w = mountChoice({ canAuthor: false });
    expect(w.find('[data-test="synthetics-create-script-no-permission"]').text()).toContain(
      "synthetics.script.blocked.noPermission",
    );
    expect(w.find('[data-test="synthetics-create-scripts-off"]').exists()).toBe(false);
  });
});

// ── A2: script step (AC 63, 67, 72, 73) ─────────────────────────────────────

describe("ScriptEditorStep", () => {
  function mountStep(props: Record<string, unknown> = {}) {
    return mount(ScriptEditorStep, {
      props: {
        script: { ...emptyScript(), source: "test('a', async () => {});" },
        chosenLocations: [],
        releaseVersion: "1.62.1",
        ...props,
      },
      global: { stubs: STUBS },
    });
  }

  it("uses the TypeScript Monaco editor and shows size and release version", () => {
    const w = mountStep();
    expect(w.find(".editor-stub").attributes("data-language")).toBe("typescript");
    expect(w.find('[data-test="synthetics-script-size"]').text()).toContain('"max":256');
    expect(w.find('[data-test="synthetics-script-runner-version"]').text()).toContain("1.62.1");
    expect(w.find('[data-test="synthetics-script-version-mismatch"]').exists()).toBe(false);
  });

  it("fills the editor and file name from an upload", async () => {
    const w = mountStep();
    const file = new File(["test('x', () => {})"], "checkout.spec.ts");
    w.findComponent({ name: "OFile" }).vm.$emit("update:modelValue", file);
    await vi.waitFor(() => expect(w.emitted("update:script")).toBeTruthy());
    expect(w.emitted("update:script")?.[0]?.[0]).toMatchObject({
      filename: "checkout.spec.ts",
      source: "test('x', () => {})",
    });
  });

  it("shows the upload error for a bad suffix or a file over 256 KiB", async () => {
    const w = mountStep();
    w.findComponent({ name: "OFile" }).vm.$emit("update:modelValue", new File(["x"], "a.ts"));
    await flushPromises();
    expect(w.find('[data-test="synthetics-script-upload-error"]').text()).toContain(
      "uploadErrorFilename",
    );
    const big = new File(["x".repeat(256 * 1024 + 1)], "big.spec.ts");
    w.findComponent({ name: "OFile" }).vm.$emit("update:modelValue", big);
    await flushPromises();
    expect(w.find('[data-test="synthetics-script-upload-error"]').text()).toContain(
      "uploadErrorTooLarge",
    );
    expect(w.emitted("update:script")).toBeUndefined();
  });

  it("lists each runner version with its location when they differ", () => {
    const w = mountStep({
      chosenLocations: [
        loc({ id: "a", label: "Berlin", playwright_versions: [{ version: "1.62.1", agents: 1 }] }),
        loc({ id: "b", label: "Tokyo", playwright_versions: [{ version: "1.60.0", agents: 1 }] }),
      ],
    });
    const banner = w.findAll('[data-test="synthetics-script-version-mismatch"]');
    const text = banner.map((b) => b.text()).join(" ");
    expect(text).toContain('"locations":"Berlin"');
    expect(text).toContain('"locations":"Tokyo"');
  });

  it("reads a signature as stale when the parent says a signed input changed", () => {
    const script = { ...emptyScript(), source: "test()", signature: "sig" };
    const badge = (w: ReturnType<typeof mountStep>) =>
      w.find('[data-test="synthetics-script-signature-badge"]').text();
    expect(badge(mountStep({ script }))).toContain("signatureSigned");
    expect(badge(mountStep({ script, signatureStale: true }))).toContain("signatureStale");
  });

  it("warns that a signed-only location needs a new signature and explains signing", () => {
    const w = mountStep({ chosenLocations: [loc({ id: "s", requires_signature: true })] });
    expect(w.find('[data-test="synthetics-script-signature-required-warning"]').text()).toContain(
      "synthetics.script.editor.signatureRequired",
    );
    expect(w.find('[data-test="synthetics-script-signature-about"]').text()).toContain(
      "aboutSigningBody",
    );
    expect(w.find('[data-test="synthetics-script-signature-badge"]').text()).toContain(
      "signatureUnsigned",
    );
  });

  it("is read-only without the Q1 permission: no upload and no editor input", () => {
    const w = mountStep({ readOnly: true });
    expect(w.find('[data-test="synthetics-script-read-only"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-script-upload-btn"]').exists()).toBe(false);
    expect(w.find(".editor-stub").attributes("readonly")).toBeDefined();
  });

  it("moves upload and the version into the overflow menu on a phone", () => {
    breakpoint.isMobile = true;
    breakpoint.isDesktop = false;
    try {
      const w = mountStep();
      expect(w.find('[data-test="synthetics-script-overflow-menu"]').exists()).toBe(true);
    } finally {
      breakpoint.isMobile = false;
      breakpoint.isDesktop = true;
    }
  });

  it("has no Run now: an unsaved script check cannot run (AC 65)", () => {
    const w = mountStep();
    expect(w.html()).not.toMatch(/run-now|rerun/);
  });
});

// ── Variables panel (AC 68) ─────────────────────────────────────────────────

describe("ScriptVariablesPanel", () => {
  const source = "process.env.SHOP_URL; process.env.SHOP_PASS; process.env.MISSING";
  function mountPanel(env: string[] = []) {
    return mount(ScriptVariablesPanel, {
      props: {
        source,
        env,
        options: [
          { name: "SHOP_URL", secret: false },
          { name: "SHOP_PASS", secret: true },
        ],
      },
      global: { stubs: STUBS },
    });
  }

  it("suggests each process.env name, with Not defined and Add variable for a missing one", async () => {
    const w = mountPanel();
    for (const n of ["SHOP_URL", "SHOP_PASS", "MISSING"]) {
      expect(w.find(`[data-test="synthetics-script-env-option-${n}"]`).exists()).toBe(true);
    }
    const missing = w.find('[data-test="synthetics-script-env-option-MISSING"]');
    expect(missing.text()).toContain("synthetics.script.env.notDefined");
    await w.find('[data-test="synthetics-script-env-add-variable-btn-MISSING"]').trigger("click");
    expect(w.emitted("add-variable")?.[0]).toEqual(["MISSING"]);
  });

  it("adds a ticked name to script.env", async () => {
    const w = mountPanel();
    await w
      .find('[data-test="synthetics-script-env-option-SHOP_URL"] [role="checkbox"]')
      .trigger("click");
    expect(w.emitted("update:env")?.at(-1)?.[0]).toEqual(["SHOP_URL"]);
  });

  it("warns about trace and screenshots only when a secret is ticked", () => {
    expect(
      mountPanel(["SHOP_URL"]).find('[data-test="synthetics-script-env-secret-warning"]').exists(),
    ).toBe(false);
    expect(
      mountPanel(["SHOP_PASS"]).find('[data-test="synthetics-script-env-secret-warning"]').exists(),
    ).toBe(true);
  });
});

// ── C: run detail (AC 35, 66, 69, 71, 76, 88) ───────────────────────────────

const XSS = "<img src=x onerror=alert(1)>";
const info = (over: Partial<ScriptRunInfo> = {}): ScriptRunInfo => ({
  runnerVersion: "1.62.1",
  sha256: "abc",
  updatedAt: 1,
  stdout: XSS,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  artifactsWithheld: null,
  statusReason: "",
  errorLocation: "",
  ...over,
});
const rows: ScriptRowRaw[] = [
  {
    step_id: "t1",
    kind: "test",
    title: XSS,
    raw_status: "failed",
    outcome: "unexpected",
    error: XSS,
    error_location: "checkout.spec.ts:12:5",
    screenshot_key: "synthetics/acme/chk/2026/12/03/r/e/shot.png",
  },
  {
    step_id: "s1",
    kind: "step",
    parent_id: "t1",
    title: "Open cart",
    raw_status: "failed",
    outcome: "unexpected",
    error: XSS,
    error_location: "checkout.spec.ts:12:5",
  },
];
const source = {
  filename: "checkout.spec.ts",
  source: "a\nb",
  script_sha256: "abc",
  updated_at: 1,
};
const OTableStub = {
  name: "OTable",
  props: ["data"],
  template: `<div v-bind="$attrs"><template v-for="r in data" :key="r.id">
    <slot name="cell-title" :row="r" /><slot name="cell-status" :row="r" />
    <template v-for="c in r.children" :key="c.id"><slot name="cell-title" :row="c" /><slot name="cell-status" :row="c" /></template>
  </template></div>`,
};
const proxyUrl = (key: string) =>
  `/api/acme/synthetics/chk/artifact?key=${encodeURIComponent(key)}`;

function mountRun(props: Record<string, unknown> = {}) {
  return mount(ScriptRunDetail, {
    props: { rows, info: info(), source, artifactUrl: proxyUrl, ...props },
    global: { stubs: { ...STUBS, OTable: OTableStub } },
  });
}

describe("ScriptRunDetail", () => {
  it("renders titles and errors as text in a <pre>, never as HTML", () => {
    const w = mountRun();
    expect(w.find("img[onerror]").exists()).toBe(false);
    const err = w.find('[data-test="synthetics-run-detail-step-error"]');
    expect(err.element.tagName).toBe("PRE");
    expect(err.text()).toBe(XSS);
    expect(w.find('[data-test="synthetics-run-detail-error-location"]').text()).toContain(
      "checkout.spec.ts:12:5",
    );
  });

  it("shows the test row and the step that started, with labels", () => {
    const w = mountRun();
    expect(w.find('[data-test="synthetics-run-detail-tree-row-t1"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-run-detail-tree-row-s1"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-run-detail-tree-status-t1"]').text()).toBe(
      "synthetics.script.row.failed",
    );
  });

  it("labels a failed test.fail test as Failed as expected", () => {
    const w = mountRun({
      rows: [{ step_id: "t", kind: "test", title: "x", raw_status: "failed", outcome: "expected" }],
    });
    expect(w.find('[data-test="synthetics-run-detail-tree-status-t"]').text()).toBe(
      "synthetics.script.row.failedAsExpected",
    );
  });

  it("puts the execution error banner above the tree of an interrupted run", () => {
    const w = mountRun({ executionError: "The run was interrupted." });
    const html = w.html();
    expect(html.indexOf("synthetics-run-detail-execution-error-banner")).toBeLessThan(
      html.indexOf("synthetics-run-detail-script-tree"),
    );
  });

  it("says why artifacts were withheld", () => {
    const w = mountRun({ info: info({ artifactsWithheld: ["secret used"] }) });
    expect(w.find('[data-test="synthetics-run-detail-artifacts-withheld"]').text()).toContain(
      "secret used",
    );
  });

  it("lists each withheld detail when the probe sends several", () => {
    const w = mountRun({
      info: info({ artifactsWithheld: ["Secret in network body", "Secret in page text"] }),
    });
    const items = w.findAll('[data-test="synthetics-run-detail-artifacts-withheld-detail"]');
    expect(items.map((i) => i.text())).toEqual(["Secret in network body", "Secret in page text"]);
  });

  it("shows the generic withheld text when no reason is given", () => {
    const w = mountRun({ info: info({ artifactsWithheld: [] }) });
    expect(w.find('[data-test="synthetics-run-detail-artifacts-withheld"]').text()).toContain(
      "artifactsWithheldGeneric",
    );
  });

  it("links the screenshot through the proxy (AC 88)", () => {
    const w = mountRun();
    const src = w.find('[data-test="synthetics-run-detail-screenshot"]').attributes("src");
    expect(src).toMatch(/^\/api\/acme\/synthetics\/chk\/artifact\?key=/);
  });

  it("marks the source line of a syntax error that has no rows", () => {
    const w = mountRun({
      rows: [],
      executionError: "SyntaxError: Unexpected token",
      info: info({ errorLocation: "checkout.spec.ts:2:7" }),
    });
    expect(w.find('[data-test="synthetics-run-detail-run-error-location"]').text()).toContain(
      "checkout.spec.ts:2:7",
    );
    expect(
      w.find('[data-test="synthetics-run-detail-script-highlight-line"]').attributes("data-line"),
    ).toBe("2");
  });

  it("shows no source for a zero-row run without a location", () => {
    const w = mountRun({ rows: [] });
    expect(w.find('[data-test="synthetics-run-detail-run-error-location"]').exists()).toBe(false);
    expect(w.find('[data-test="synthetics-run-detail-script-source"]').exists()).toBe(false);
  });

  it("shows the forbidden empty state without read permission", () => {
    const w = mountRun({ source: "forbidden" });
    expect(w.find('[data-test="synthetics-run-detail-script-forbidden"]').exists()).toBe(true);
    expect(w.find('[data-test="synthetics-run-detail-script-source"]').exists()).toBe(false);
  });
});

describe("ScriptSourceView", () => {
  function mountSource(runSha: string, errorLocation = "checkout.spec.ts:2:1") {
    return mount(ScriptSourceView, {
      props: { source, errorLocation, runSha },
      global: { stubs: STUBS },
    });
  }

  it("marks the error line when the run ran the current source", () => {
    const w = mountSource("abc");
    expect(
      w.find('[data-test="synthetics-run-detail-script-highlight-line"]').attributes("data-line"),
    ).toBe("2");
    expect(w.find('[data-test="synthetics-run-detail-script-changed"]').exists()).toBe(false);
  });

  it("says the script changed and marks no line when the hashes differ", () => {
    const w = mountSource("old");
    expect(w.find('[data-test="synthetics-run-detail-script-changed"]').text()).toContain(
      "synthetics.script.run.scriptChanged",
    );
    expect(w.find('[data-test="synthetics-run-detail-script-highlight-line"]').exists()).toBe(
      false,
    );
  });

  it("marks no line for an error in another file", () => {
    const w = mountSource("abc", "helper.ts:2:1");
    expect(w.find('[data-test="synthetics-run-detail-script-highlight-line"]').exists()).toBe(
      false,
    );
  });
});

describe("ScriptRunOutput", () => {
  it("shows stdout and stderr as plain text and the truncation note", () => {
    const w = mount(ScriptRunOutput, {
      props: { info: info({ stderr: "boom", stdoutTruncated: true }) },
      global: { stubs: STUBS },
    });
    const out = w.find('[data-test="synthetics-run-detail-stdout"]');
    expect(out.element.tagName).toBe("PRE");
    expect(out.text()).toBe(XSS);
    expect(w.find("img").exists()).toBe(false);
    expect(w.find('[data-test="synthetics-run-detail-stderr"]').text()).toBe("boom");
    expect(w.find('[data-test="synthetics-run-detail-output-truncated"]').text()).toContain(
      "synthetics.script.run.outputTruncated",
    );
  });
});
