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
import type { TranslateFn } from "@/types/i18n";
import { caseReason, caseWhy, type CaseWhySource, type MovedOutCase } from "./caseWhy";

// Echoes the key and its params, so rows check which sentence and values are picked, not the copy.
const t = ((key: string, named?: unknown) =>
  typeof named === "object" ? `${key}${JSON.stringify(named)}` : key) as TranslateFn;
const k = (key: string, named?: Record<string, unknown>) => t(key, named ?? {});
const W = "siem.cases.why";
const DAY_US = 86_400_000_000;
const NOV_27 = Date.UTC(2026, 10, 27, 12) * 1000;
const IP = { kind: "ip" as const, value: "203.0.113.4" };
const MAIN = { id: "inc-main", title: "Sensitive File Probing" };
const moved = (n: number, unnamed: number[] = []): MovedOutCase[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `inc-${i}`,
    name: unnamed.includes(i) ? null : `203.0.113.${i}`,
    title: `Probe on 203.0.113.${i}`,
  }));
const NEWER = {
  id: "inc-new",
  title: "VPC Flow",
  status: "acknowledged" as const,
  alert_count: 476,
};
const NEWER_META = k(`${W}.meta`, {
  alerts: k(`${W}.alerts`, { n: 476 }),
  detail: "siem.caseStatus.acknowledged",
});
const base: CaseWhySource = { status: "open", first_alert_at: NOV_27, last_alert_at: NOV_27 };

describe("caseReason and caseWhy", () => {
  it.each([
    { name: "a normal case", c: {}, reason: null, leads: [] },
    {
      name: "moved out, with its count and span",
      c: {
        origin: {
          kind: "moved_out",
          from_case: MAIN,
          entity: IP,
          alert_count: 7,
          span_secs: 10_800,
        },
      },
      reason: [null, k(`${W}.reason.movedOut`, { entity: IP.value })],
      leads: [k(`${W}.movedOut`, { entity: IP.value })],
      rest: k(`${W}.alerted`, { n: 7, span: "3 hours" }),
      links: [[MAIN.title, `${W}.mainCase`]],
    },
    {
      name: "moved out, an older case with no count, its entity read from the case",
      c: { origin: { kind: "moved_out", from_case: MAIN }, entities: [IP] },
      reason: [null, k(`${W}.reason.movedOut`, { entity: IP.value })],
      leads: [k(`${W}.movedOut`, { entity: IP.value })],
      noRest: `${W}.alerted`,
      links: [[MAIN.title, `${W}.mainCase`]],
    },
    {
      name: "came back",
      c: { origin: { kind: "came_back", from_case: MAIN } },
      reason: [null, `${W}.reason.cameBack`],
      leads: [`${W}.cameBack`],
      links: [[MAIN.title, `${W}.closedCase`]],
    },
    {
      name: "came back from a case that is gone",
      c: { origin: { kind: "came_back", from_case: { id: "inc-gone", title: null } } },
      reason: [null, `${W}.reason.cameBack`],
      leads: [`${W}.cameBack`],
      links: [["", `${W}.closedCase`]],
    },
    {
      name: "its own case by the detection's setting",
      c: { origin: { kind: "own_case_by_setting", entity: IP } },
      reason: [null, k(`${W}.reason.ownCase`, { label: `${W}.noun.ip` })],
      leads: [k(`${W}.ownCase`, { label: `${W}.noun.ip` })],
    },
    {
      name: "replaced, with the newer case",
      c: {
        detection_gone: {
          replaced: true,
          newer_case: NEWER,
        },
      },
      reason: [`${W}.replaced`, `${W}.reason.newerCase`],
      link: ["inc-new", k(`${W}.newerLink`, { meta: NEWER_META })],
      leads: [k(`${W}.stoppedReplaced`, { date: "Nov 27" })],
      rest: `${W}.canClose`,
      links: [["VPC Flow", NEWER_META]],
    },
    {
      name: "replaced, already closed, with no newer case",
      c: { status: "resolved", detection_gone: { replaced: true } },
      reason: [`${W}.replaced`, `${W}.reason.replacedNoCase`],
      leads: [k(`${W}.stopped`, { date: "Nov 27" })],
      noRest: `${W}.canClose`,
    },
    {
      name: "ended",
      c: { detection_gone: { replaced: false } },
      reason: [`${W}.ended`, `${W}.reason.ended`],
      leads: [k(`${W}.stoppedEnded`, { date: "Nov 27" })],
      rest: `${W}.canClose`,
    },
    {
      name: "came back, then replaced: the tag first, then the origin, then the newer case",
      c: { origin: { kind: "came_back" }, detection_gone: { replaced: true, newer_case: NEWER } },
      reason: [`${W}.replaced`, `${W}.reason.cameBack`],
      link: ["inc-new", k(`${W}.newerLink`, { meta: NEWER_META })],
      leads: [`${W}.cameBack`, k(`${W}.stoppedReplaced`, { date: "Nov 27" })],
    },
    {
      name: "an older case",
      c: {
        older_case: {
          id: "inc-old",
          title: "VPC Flow",
          first_alert_at: NOV_27 - 5 * DAY_US,
          last_alert_at: NOV_27,
          alert_count: 450,
        },
      },
      reason: null,
      leads: [k(`${W}.olderCase`, { date: "Nov 27" })],
      links: [
        [
          "VPC Flow",
          k(`${W}.meta`, { alerts: k(`${W}.alerts`, { n: 450 }), detail: "Nov 22 – 27" }),
        ],
      ],
    },
    {
      name: "one moved-out case",
      c: {},
      moved: moved(1),
      reason: null,
      leads: [k(`${W}.movedOutCases`, { names: "203.0.113.0" })],
      links: [["Probe on 203.0.113.0", null]],
    },
    {
      name: "three moved-out cases: two named, the third counted",
      c: {},
      moved: moved(3),
      reason: null,
      leads: [
        k(`${W}.movedOutCases`, {
          names: `203.0.113.0, 203.0.113.1, and ${k(`${W}.more`, { n: 1 })}`,
        }),
      ],
      links: [
        ["Probe on 203.0.113.0", null],
        ["Probe on 203.0.113.1", null],
      ],
    },
    {
      name: "four moved-out cases, the first with no entity: each named one is linked",
      c: {},
      moved: moved(4, [0]),
      reason: null,
      leads: [
        k(`${W}.movedOutCases`, {
          names: `203.0.113.1, 203.0.113.2, and ${k(`${W}.more`, { n: 2 })}`,
        }),
      ],
      links: [
        ["Probe on 203.0.113.1", null],
        ["Probe on 203.0.113.2", null],
      ],
    },
  ])("$name", ({ c, moved = [], reason, link = null, leads, rest, noRest, links }) => {
    const source = { ...base, ...c } as CaseWhySource;
    const line = caseReason(t, source);
    expect(line && [line.tag, line.text]).toEqual(reason);
    expect(line?.link ? [line.link.id, line.link.label] : null).toEqual(link);
    if (link) expect(line?.full).toContain(NEWER.title);
    const why = caseWhy(t, "en-US", source, moved);
    expect(why?.sections.map((s) => s.lead) ?? []).toEqual(leads);
    const told = why?.sections.flatMap((s) => s.rest) ?? [];
    if (rest) expect(told).toContain(rest);
    if (noRest) expect(told.join(" ")).not.toContain(noRest);
    if (links)
      expect(why?.links.map((l) => [l.title, l.meta?.replace(/\u2009/g, " ") ?? null])).toEqual(
        links,
      );
  });
});
