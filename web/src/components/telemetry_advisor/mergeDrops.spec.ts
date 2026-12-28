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
import { dropCount, type MergeDrops } from "./mergeDrops";

const RULE = "cumulativetodelta/o2_advisor_r1";
/** Seconds as the Collector's start time: nanoseconds as text. */
const at = (secs: number, nanos = 0) => String(BigInt(secs) * 1_000_000_000n + BigInt(nanos));
const runs = (started: string, instance = "a", processor = RULE, seen = 0) => ({
  instance,
  started,
  processor,
  seen,
});
const counted = (drops: MergeDrops) => {
  if (drops.state !== "counted") throw new Error(drops.state);
  return drops.count;
};
const read = (started: string, points: number, error = "", instance = "a", seen = 1) => ({
  instance,
  started,
  points,
  error,
  seen,
});

describe("dropCount", () => {
  it("counts a first dropped point, against every point read", () => {
    const count = counted(
      dropCount(
        [runs(at(100))],
        // The two counters of one start are made half a millisecond apart.
        [read(at(100, 500_000), 6), read(at(100, 500_000), 1, "delta.ErrOlderStart", "a", 9)],
        RULE,
      ),
    );
    expect(count).toMatchObject({
      dropped: 1,
      total: 7,
      reasons: [{ error: "delta.ErrOlderStart", points: 1 }],
      restarts: 0,
      merges: 1,
      firstStart: 100_000_000,
      seen: 9,
    });
  });

  it("adds up the starts of the Collector and tells how often the counter began again", () => {
    // A supervised Collector keeps its instance over a restart; another one gets a new id.
    const count = counted(
      dropCount(
        [runs(at(300), "b"), runs(at(100)), runs(at(200))],
        [
          read(at(100), 2, "delta.ErrOutOfOrder"),
          read(at(200), 3, "delta.ErrOutOfOrder"),
          read(at(200), 7, "delta.ErrOlderStart"),
          read(at(300), 5, "", "b"),
        ],
        RULE,
      ),
    );
    expect(count).toMatchObject({ dropped: 12, total: 17, restarts: 2, lastStart: 300_000_000 });
    expect(count.reasons.map((reason) => reason.points)).toEqual([7, 5]);
  });

  it("leaves out other Collectors, and starts from before the rule", () => {
    const count = counted(
      dropCount(
        [runs(at(200)), runs(at(100), "a", "cumulativetodelta/o2_advisor_r2")],
        [
          read(at(100), 40, "delta.ErrOutOfOrder"),
          read(at(200), 4),
          read(at(200), 40, "delta.ErrOutOfOrder", "b"),
        ],
        RULE,
      ),
    );
    expect(count).toMatchObject({ dropped: 0, total: 4, reasons: [], restarts: 0 });
  });

  it("tells how many merges share the count since the last start", () => {
    const count = counted(
      dropCount(
        [
          runs(at(100)),
          runs(at(100), "a", "cumulativetodelta/o2_advisor_gone"),
          runs(at(200)),
          runs(at(200), "a", "cumulativetodelta/o2_advisor_r2"),
        ],
        [read(at(200), 1)],
        RULE,
      ),
    );
    expect(count.merges).toBe(2);
  });

  it("does not call Collectors that run at the same time restarts", () => {
    const together = counted(
      dropCount(
        [runs(at(1000), "a", RULE, 5_000_000_000), runs(at(1010), "b", RULE, 5_000_000_000)],
        [read(at(1000), 1), read(at(1010), 1, "", "b")],
        RULE,
      ),
    );
    expect(together).toMatchObject({ collectors: 2, restarts: 0 });
    // A rollout keeps the old Collector for some seconds, which is one Collector replaced.
    const replaced = counted(
      dropCount(
        [runs(at(1000), "a", RULE, 2_030_000_000), runs(at(2000), "b", RULE, 5_000_000_000)],
        [read(at(1000), 1), read(at(2000), 1, "", "b")],
        RULE,
      ),
    );
    expect(replaced).toMatchObject({ collectors: 1, restarts: 1 });
  });

  it("is no count when the rule's Collector did not report, or was scraped without a start", () => {
    expect(dropCount([], [read(at(100), 5)], RULE)).toEqual({ state: "not_sent" });
    expect(dropCount([runs("0")], [read("0", 5)], RULE)).toEqual({ state: "not_sent" });
  });

  it("tells a Collector that reports but merged nothing yet from one that is silent", () => {
    expect(dropCount([runs(at(100))], [], RULE)).toEqual({ state: "no_points" });
  });
});
