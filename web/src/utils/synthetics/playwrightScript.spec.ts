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

import { describe, expect, it } from "vitest";
import type { BrowserCheck, SyntheticsLocation } from "@/types/synthetics";
import {
  agentCanBeApproved,
  agentScriptsState,
  validateScriptForSave,
  buildScriptTree,
  countScriptTests,
  findScriptEnvNames,
  firstFailedRow,
  flattenScriptTree,
  highlightLine,
  isScriptRowFailure,
  locationRequiresSignature,
  locationScriptState,
  nextSignatureBaseline,
  parseErrorLocation,
  recordedBrowserLocations,
  rowScreenshotKey,
  runnerVersions,
  scriptByteSize,
  scriptChangedSinceRun,
  scriptEligibleLocations,
  scriptRowLabel,
  signatureIsStale,
  SCRIPT_MAX_BYTES,
  grepLength,
  validateScriptUpload,
  withoutStaleSignature,
  type ScriptRowRaw,
} from "./playwrightScript";
import { buildCreateBrowserTestPayload, mapResponseToBrowserCheck } from "./buildPayload";

function loc(over: Partial<SyntheticsLocation> & { id: string }): SyntheticsLocation {
  return {
    label: over.id,
    kind: "private",
    enabled: true,
    ...over,
  } as SyntheticsLocation;
}

describe("upload checks (AC 63)", () => {
  it("accepts spec and test suffixes", () => {
    expect(validateScriptUpload("checkout.spec.ts", 10)).toBeNull();
    expect(validateScriptUpload("a.test.js", 10)).toBeNull();
    expect(validateScriptUpload("a.spec.mjs", 10)).toBeNull();
  });

  it("refuses a name without a .spec or .test suffix", () => {
    expect(validateScriptUpload("checkout.ts", 10)).toBe("filename");
    expect(validateScriptUpload("../x.spec.ts", 10)).toBe("filename");
  });

  it("refuses a file over 256 KiB", () => {
    expect(validateScriptUpload("a.spec.ts", SCRIPT_MAX_BYTES)).toBeNull();
    expect(validateScriptUpload("a.spec.ts", SCRIPT_MAX_BYTES + 1)).toBe("tooLarge");
  });

  it("counts bytes, not characters", () => {
    expect(scriptByteSize("é")).toBe(2);
  });
});

describe("script variable suggestions (AC 68)", () => {
  it("finds dot and bracket reads in first-seen order", () => {
    const src = `
      await page.goto(process.env.SHOP_URL);
      await page.fill("#p", process.env["SHOP_PASS"]);
      const again = process.env.SHOP_URL;
    `;
    expect(findScriptEnvNames(src)).toEqual(["SHOP_URL", "SHOP_PASS"]);
  });

  it("skips the target variable, reserved names and names the server refuses", () => {
    const src =
      "process.env.O2_TARGET_URL process.env.NODE_OPTIONS process.env.PATH process.env.lower process.env.OK_1";
    expect(findScriptEnvNames(src)).toEqual(["OK_1"]);
  });
});

describe("script locations (AC 64, 67, 72)", () => {
  const list = [
    loc({ id: "pub", kind: "public" } as any),
    loc({ id: "off", enabled: false }),
    loc({ id: "on", script_agents: 1 }),
    loc({ id: "waiting", script_agents: 0, script_agents_waiting: 2 }),
    loc({ id: "unknown", live_status_unknown: true, script_agents: 3 } as any),
  ];

  it("lists only enabled private locations", () => {
    expect(scriptEligibleLocations(list).map((l) => l.id)).toEqual(["on", "waiting", "unknown"]);
  });

  it("keeps a private location with no live browser agent for scripts, not for recording", () => {
    const fresh = [
      loc({ id: "pub", kind: "public" } as any),
      loc({ id: "new" }),
      loc({ id: "browser", types: ["browser"] } as any),
      loc({ id: "proto", types: ["http"] } as any),
    ];
    expect(scriptEligibleLocations(fresh).map((l) => l.id)).toEqual(["new", "browser", "proto"]);
    expect(recordedBrowserLocations(fresh).map((l) => l.id)).toEqual(["pub", "browser"]);
  });

  it("shows Scripts on only with an approved live script agent", () => {
    expect(locationScriptState(list[2])).toBe("scripts-on");
    expect(locationScriptState(list[3])).toBe("no-script-agent");
    expect(locationScriptState(list[4])).toBe("unknown");
  });

  it("marks signed-only locations, never for an unknown status", () => {
    expect(locationRequiresSignature(loc({ id: "s", requires_signature: true }))).toBe(true);
    expect(
      locationRequiresSignature(
        loc({ id: "s", requires_signature: true, live_status_unknown: true } as any),
      ),
    ).toBe(false);
  });

  it("lists each runner version with its locations and flags a mismatch", () => {
    const a = loc({
      id: "a",
      label: "Berlin",
      playwright_versions: [{ version: "1.62.1", agents: 1 }],
    });
    const b = loc({
      id: "b",
      label: "Tokyo",
      playwright_versions: [{ version: "1.60.0", agents: 2 }],
    });
    expect(runnerVersions([a, b], "1.62.1")).toEqual({
      versions: [
        { version: "1.62.1", locations: ["Berlin"] },
        { version: "1.60.0", locations: ["Tokyo"] },
      ],
      mismatch: true,
    });
  });

  it("shows the probe release version with no location chosen", () => {
    expect(runnerVersions([], "1.62.1")).toEqual({
      versions: [{ version: "1.62.1", locations: [] }],
      mismatch: false,
    });
  });
});

const rows: ScriptRowRaw[] = [
  {
    step_id: "t1",
    kind: "test",
    title: "checkout > pays",
    raw_status: "failed",
    outcome: "unexpected",
    duration_ms: 8400,
    screenshot_key: "shot-t1",
    error: "Timeout",
    error_location: "checkout.spec.ts:12:5",
  },
  {
    step_id: "s1",
    kind: "step",
    parent_id: "t1",
    title: "Open cart",
    raw_status: "failed",
    outcome: "unexpected",
    error: "Timeout",
    error_location: "checkout.spec.ts:12:5",
  },
  { step_id: "t2", kind: "test", title: "skipped", raw_status: "skipped", outcome: "skipped" },
  { step_id: "t3", kind: "test", title: "known bug", raw_status: "failed", outcome: "expected" },
  { step_id: "t4", kind: "test", title: "passes", raw_status: "passed", outcome: "flaky" },
  { step_id: "x", kind: "assertion", title: "not a script row" },
];

describe("script tree (AC 71)", () => {
  it("nests steps under their test and drops other kinds", () => {
    const tree = buildScriptTree(rows);
    expect(tree.map((r) => r.id)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(tree[0].children.map((r) => r.id)).toEqual(["s1"]);
    expect(flattenScriptTree(tree).map((r) => r.depth)).toEqual([0, 1, 0, 0, 0]);
  });

  it("keeps an orphan step at the top", () => {
    const tree = buildScriptTree([{ step_id: "s9", kind: "step", parent_id: "gone" }]);
    expect(tree.map((r) => r.id)).toEqual(["s9"]);
  });

  it("opens on the failed step and shows the test screenshot for it", () => {
    const tree = buildScriptTree(rows);
    const first = firstFailedRow(tree);
    expect(first?.id).toBe("s1");
    expect(rowScreenshotKey(first!, flattenScriptTree(tree))).toBe("shot-t1");
  });
});

describe("row labels and failures (AC 25)", () => {
  it("labels rows as section 10.2 says", () => {
    const tree = flattenScriptTree(buildScriptTree(rows));
    expect(tree.map(scriptRowLabel)).toEqual([
      "failed",
      "failed",
      "skipped",
      "failedAsExpected",
      "flaky",
    ]);
    expect(scriptRowLabel({ rawStatus: "timedOut", outcome: "unexpected" })).toBe("timedOut");
    expect(scriptRowLabel({ rawStatus: "interrupted", outcome: "unexpected" })).toBe("interrupted");
  });

  it("counts only unexpected outcomes as failures", () => {
    expect(countScriptTests(rows)).toEqual({ total: 4, failed: 1 });
    // A passed test.fail test is unexpected, so it counts.
    expect(isScriptRowFailure({ outcome: "unexpected" })).toBe(true);
    expect(isScriptRowFailure({ outcome: "skipped" })).toBe(false);
    expect(isScriptRowFailure({ outcome: "expected" })).toBe(false);
  });
});

describe("source line highlight (AC 66)", () => {
  it("parses file:line:col", () => {
    expect(parseErrorLocation("checkout.spec.ts:12:5")).toEqual({
      file: "checkout.spec.ts",
      line: 12,
      column: 5,
    });
    expect(parseErrorLocation("nope")).toBeNull();
  });

  it("marks the line only for the script file and the same source", () => {
    expect(highlightLine("checkout.spec.ts:12:5", "checkout.spec.ts", "abc", "abc")).toBe(12);
    expect(highlightLine("/work/checkout.spec.ts:12:5", "checkout.spec.ts", "abc", "abc")).toBe(12);
    expect(highlightLine("helper.ts:3:1", "checkout.spec.ts", "abc", "abc")).toBeNull();
    expect(highlightLine("checkout.spec.ts:12:5", "checkout.spec.ts", "abc", "def")).toBeNull();
    expect(highlightLine("checkout.spec.ts:12:5", "checkout.spec.ts", null, "abc")).toBeNull();
  });

  it("says the script changed when the hashes differ or one is missing", () => {
    expect(scriptChangedSinceRun("a", "a")).toBe(false);
    expect(scriptChangedSinceRun("a", "b")).toBe(true);
    expect(scriptChangedSinceRun(undefined, "b")).toBe(true);
  });
});

describe("agent script approval (AC 80)", () => {
  it("shows waiting for an unapproved agent that advertises scripts", () => {
    expect(agentScriptsState({ capabilities: { types: ["browser", "browser-script"] } })).toBe(
      "waiting",
    );
    expect(agentScriptsState({ scripts_approved: true })).toBe("approved");
    expect(agentScriptsState({ capabilities: { types: ["browser"] } })).toBe("notApproved");
  });

  it("offers no approval to a probe token or a shared token", () => {
    expect(agentCanBeApproved({ token_kind: "probe" })).toBe(false);
    expect(agentCanBeApproved({ token_kind: "script_agent", shared_token: true })).toBe(false);
    expect(agentCanBeApproved({ token_kind: "script_agent" })).toBe(true);
  });
});

describe("script save checks (AC 70)", () => {
  it("refuses a bad name, an empty source and a filter over 200 characters", () => {
    expect(
      validateScriptForSave({
        filename: "x.ts",
        source: " ",
        grep: "x".repeat(201),
        env: [],
        signature: null,
        signed_revision: null,
      }),
    ).toEqual({ filename: true, source: "empty", grep: true });
    expect(
      validateScriptForSave({
        filename: "a.spec.ts",
        source: "test()",
        grep: "x".repeat(200),
        env: [],
        signature: null,
        signed_revision: null,
      }),
    ).toEqual({});
  });
});

describe("script signature state (AC 82)", () => {
  const signed = {
    url: "https://shop.test",
    retries: 1,
    script: {
      filename: "a.spec.ts",
      source: "test()",
      grep: null,
      env: ["B", "A"],
      signature: "sig-1",
      signed_revision: 3,
    },
  } as unknown as BrowserCheck;

  it("stays signed until a signed input changes, also across a save", () => {
    const base = nextSignatureBaseline(null, signed);
    expect(signatureIsStale(base, signed)).toBe(false);
    const reordered = { ...signed, script: { ...signed.script!, env: ["A", "B"] } };
    expect(signatureIsStale(base, reordered)).toBe(false);
    const edited = { ...signed, script: { ...signed.script!, source: "test(1)" } };
    expect(signatureIsStale(nextSignatureBaseline(base, edited), edited)).toBe(true);
    for (const change of [{ url: "https://evil.test" }, { retries: 2 }]) {
      expect(signatureIsStale(base, { ...signed, ...change })).toBe(true);
    }
  });

  it("takes a new signature as covering the inputs of that moment", () => {
    const base = nextSignatureBaseline(null, signed);
    const resigned = {
      ...signed,
      url: "https://new.test",
      script: { ...signed.script!, signature: "sig-2" },
    };
    const next = nextSignatureBaseline(base, resigned);
    expect(signatureIsStale(next, resigned)).toBe(false);
    const unsigned = { ...signed, script: { ...signed.script!, signature: null } };
    expect(nextSignatureBaseline(next, unsigned)).toBeNull();
  });
});

describe("saving an edited signed script (AC 82)", () => {
  const saved = mapResponseToBrowserCheck({
    id: "c1",
    name: "Checkout",
    type: "browser",
    target: "https://shop.test",
    locations: ["p1"],
    config: {
      runtime: "playwright-test",
      script: {
        filename: "a.spec.ts",
        source: "test()",
        grep: null,
        env: ["SHOP_PASS"],
        signature: "sig-1",
        signed_revision: 3,
      },
    },
  });
  const scriptOf = (payload: Record<string, unknown>) => (payload.config as any).script;

  it("sends neither signature nor revision once an edit broke the signature", () => {
    const baseline = nextSignatureBaseline(null, saved);
    const edited = { ...saved, script: { ...saved.script!, source: "test(1)" } };
    const sent = scriptOf(buildCreateBrowserTestPayload(withoutStaleSignature(edited, baseline)));
    expect(sent.source).toBe("test(1)");
    expect(sent.signature).toBeNull();
    expect(sent.signed_revision).toBeNull();
  });

  it("keeps both while the signed inputs are unchanged", () => {
    const baseline = nextSignatureBaseline(null, saved);
    const sent = scriptOf(buildCreateBrowserTestPayload(withoutStaleSignature(saved, baseline)));
    expect(sent.signature).toBe("sig-1");
    expect(sent.signed_revision).toBe(3);
  });
});

describe("filter length in code points", () => {
  it("names a target placeholder that env does not list (design 4.2)", () => {
    const script = emptyScriptFor();
    expect(validateScriptForSave(script, "https://{{SHOP_HOST}}/x").targetName).toBe("SHOP_HOST");
    expect(
      validateScriptForSave({ ...script, env: ["SHOP_HOST"] }, "https://{{ SHOP_HOST }}/x")
        .targetName,
    ).toBeUndefined();
    expect(validateScriptForSave(script, "https://shop.example").targetName).toBeUndefined();
  });

  it("counts an emoji as one, as the server and the agent do", () => {
    expect(grepLength("😀".repeat(200))).toBe(200);
    const script = { ...emptyScriptFor(), grep: "😀".repeat(200) };
    expect(validateScriptForSave(script).grep).toBeUndefined();
    expect(validateScriptForSave({ ...script, grep: "😀".repeat(201) }).grep).toBe(true);
  });
});

function emptyScriptFor() {
  return {
    filename: "a.spec.ts",
    source: "test()",
    grep: null as string | null,
    env: [] as string[],
    signature: null,
    signed_revision: null,
  };
}
