// Copyright 2026 OpenObserve Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import type { AutoResolveSaved } from "@/services/autoresolve";
import { gt } from "@/types/i18n";
import { savedByAlert } from "@/utils/autoresolve/alertAutoResolve";
import {
  confirmDetectionDelete,
  detectionAutoResolveRow,
  detectionDeleteWarning,
} from "./detectionAutoResolve";

const link = (alertId: string, extra = {}) =>
  autoresolveSavedTrigger({ id: `t-${alertId}`, alert_id: alertId, ...extra });
const SQL = autoresolveSaved({ id: "s-sql", name: "Block SQL sources", triggers: [link("d-sql")] });
const OKTA = autoresolveSaved({
  id: "s-okta",
  name: "Lock sprayed accounts",
  triggers: [link("d-okta", { enabled: false }), link("d-ssh")],
});
const HIDDEN = autoresolveSaved({
  id: "s-hidden",
  name: "Isolate host",
  triggers: [link("d-other", { alert_hidden: true, alert_name: null })],
});
const BY_ALERT = savedByAlert([SQL, OKTA, HIDDEN]);
const savedFor = (alertId: string) => BY_ALERT.get(alertId) ?? [];

// A list row: `id`, not `alert_id`, and the folder name as text with its id beside it.
const detection = (id: string) => ({
  id,
  name: `${id}__web`,
  folder_id: "f-siem",
  folder_name: "Security",
  is_real_time: false,
  alert_type: "scheduled",
});

describe("detectionAutoResolveRow", () => {
  it.each([
    ["attached", "d-sql", ["Block SQL sources"]],
    ["none", "d-dns", []],
    ["paused on this detection", "d-okta", ["Lock sprayed accounts"]],
    ["attached through another detection's AutoResolve", "d-ssh", ["Lock sprayed accounts"]],
    ["attached only to an alert hidden from the person", "d-hidden", []],
  ])("a detection row %s gets its own AutoResolves", (_case, id, names) => {
    const row = detectionAutoResolveRow(detection(id));

    expect(savedFor(row.alert_id).map((saved) => saved.name)).toEqual(names);
    expect(row.folder_name).toEqual({ id: "f-siem" });
  });
});

describe("detectionDeleteWarning", () => {
  it.each([
    ["one without an AutoResolve", ["d-dns"], []],
    [
      "one with an AutoResolve",
      ["d-sql"],
      [
        "1 AutoResolve starts from this detection: Block SQL sources. It stays saved and keeps its other alerts. Nothing starts it from this detection again.",
      ],
    ],
    [
      "a selection where two of three start one",
      ["d-sql", "d-dns", "d-okta"],
      [
        "SQL: 1 AutoResolve starts from this detection: Block SQL sources.",
        "OKTA: 1 AutoResolve starts from this detection: Lock sprayed accounts.",
        "They stay saved and keep their other alerts. Nothing starts them from these detections again.",
      ],
    ],
  ])("deleting %s warns once per detection that starts one", (_case, ids, warning) => {
    const titles: Record<string, string> = { "d-sql": "SQL", "d-dns": "DNS", "d-okta": "OKTA" };
    const detections = ids.map((alertId) => ({ alertId, title: titles[alertId] }));

    expect(detectionDeleteWarning(detections, savedFor, gt)).toEqual(warning);
  });
});

describe("confirmDetectionDelete", () => {
  const SQL_WARNING =
    "1 AutoResolve starts from this detection: Block SQL sources. It stays saved and keeps its other alerts. Nothing starts it from this detection again.";
  const UNKNOWN =
    "Could not check which AutoResolves start from this detection. Any that do stop starting from it.";
  type Read = { isError: boolean; data?: AutoResolveSaved[]; error?: unknown };
  const list = (...saved: AutoResolveSaved[]): Read => ({ isError: false, data: saved });
  const failed = (status: number): Read => ({ isError: true, error: { response: { status } } });

  // Each row: the reads in order (shown, then one re-check per Delete), the warnings asked, the result.
  it.each<[string, boolean, Read[], string[][], boolean[], boolean]>([
    ["AutoResolve off: nothing is read or warned of", false, [], [[]], [true], true],
    [
      "a fresh read names it, and the re-check agrees",
      true,
      [list(SQL), list(SQL)],
      [[SQL_WARNING]],
      [true],
      true,
    ],
    [
      "a read that fails warns that it could not check",
      true,
      [failed(500), failed(500)],
      [[UNKNOWN]],
      [true],
      true,
    ],
    [
      "a read refused to the person warns that it could not check",
      true,
      [failed(403), list(SQL)],
      [[UNKNOWN]],
      [true],
      true,
    ],
    [
      "a server without AutoResolve warns of nothing",
      true,
      [failed(404), failed(404)],
      [[]],
      [true],
      true,
    ],
    [
      "one attached while the confirm was open is asked about again",
      true,
      [list(), list(SQL), list(SQL)],
      [[], [SQL_WARNING]],
      [true, true],
      true,
    ],
    [
      "a re-check that fails after a named warning asks again with could not check",
      true,
      [list(SQL), failed(500), failed(500)],
      [[SQL_WARNING], [UNKNOWN]],
      [true, true],
      true,
    ],
    ["Cancel deletes nothing", true, [list(SQL)], [[SQL_WARNING]], [false], false],
  ])("%s", async (_case, enabled, reads, warnings, answers, result) => {
    const reload = vi.fn(async () => ({ error: null, ...reads.shift()! }));
    const ask = vi.fn(async (_warning: unknown) => answers.shift()!);

    const ok = await confirmDetectionDelete(
      [{ alertId: "d-sql", title: "SQL" }],
      { enabled, reload },
      ask,
      gt,
    );

    expect(ok).toBe(result);
    expect(ask.mock.calls.map(([warning]) => warning)).toEqual(warnings);
    expect(reads).toEqual([]);
  });
});
