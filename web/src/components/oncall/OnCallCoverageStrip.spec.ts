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

import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import OnCallCoverageStrip from "@/components/oncall/OnCallCoverageStrip.vue";
import i18n from "@/locales";
import type { OnCallPosition, Rotation } from "@/ts/interfaces/oncall";
import { MICROS_PER_WEEK } from "@/ts/interfaces/oncall";
import { resolveHolder } from "@/utils/oncall";

// Mutable per case, so the phone tests can switch while every other test stays desktop.
const mockViewport = vi.hoisted(() => ({ mdUp: true, lgUp: true }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => !mockViewport.mdUp),
      isTablet: computed(() => mockViewport.mdUp && !mockViewport.lgUp),
      isDesktop: computed(() => mockViewport.lgUp),
      mdUp: computed(() => mockViewport.mdUp),
      lgUp: computed(() => mockViewport.lgUp),
    }),
  };
});

const stubs = {
  OScheduleTimeline: {
    name: "OScheduleTimeline",
    // Mirrors the primitive's real prop list: a stub that omits `axisTicks`
    // silently returns undefined for it, and every assertion about the axis
    // passes without an axis existing.
    props: ["tracks", "nowOffset", "axisTicks", "dayColumns"],
    template: "<div><slot name='legend' /></div>",
  },
};

const FROM = 1_700_000_000_000_000;

const rotation = (
  members: string[],
  over: Partial<Rotation["shift_rules"][number]> = {},
  name = "Primary",
): Rotation => ({
  id: `rot_${name.toLowerCase()}`,
  name,
  shift_rules: [
    {
      name,
      members,
      shift_micros: MICROS_PER_WEEK,
      anchor_micros: FROM,
      ...over,
    },
  ],
});

function bandsOf(wrapper: any) {
  const tracks = wrapper.findComponent({ name: "OScheduleTimeline" }).props("tracks");
  return tracks[0]?.bands ?? [];
}

/// The server's answer when nobody is on leave: whoever each rotation holds.
const heldBy = (rotations: Rotation[]): OnCallPosition[] =>
  rotations.flatMap((r) => {
    const { member } = resolveHolder(r, FROM, "UTC");
    return member
      ? [{ rotation_id: r.id, rotation_name: r.name, rule: "Base", user_email: member }]
      : [];
  });

function render(
  rotations: Rotation[],
  unreachable: string[] = [],
  onCallNow: OnCallPosition[] = heldBy(rotations),
) {
  return mount(OnCallCoverageStrip, {
    props: { rotations, timezone: "UTC", days: 14, fromMicros: FROM, unreachable, onCallNow },
    global: { plugins: [i18n], stubs },
  });
}

describe("OnCallCoverageStrip", () => {
  afterEach(() => {
    mockViewport.mdUp = true;
    mockViewport.lgUp = true;
  });

  // The axis dates are team days, so the strip says which zone they are on.
  it("names the team's zone under the strip", () => {
    const wrapper = mount(OnCallCoverageStrip, {
      props: {
        rotations: [rotation(["ana@o2.ai"])],
        timezone: "Asia/Kolkata",
        days: 14,
        fromMicros: FROM,
      },
      global: { plugins: [i18n], stubs },
    });
    expect(wrapper.find('[data-test="oncall-coverage-zone"]').text()).toBe("Times in Asia/Kolkata");
  });

  describe("on call now (W8)", () => {
    const both = [rotation(["ana@o2.ai"]), rotation(["dan@o2.ai"], {}, "Secondary")];
    const on = (rotation_id: string, rotation_name: string, user_email: string) => ({
      rotation_id,
      rotation_name,
      user_email,
      rule: "Base",
    });
    const now = (wrapper: ReturnType<typeof render>) =>
      wrapper.find('[data-test="oncall-coverage-now"]').text();

    /// The server's answer covers leave and cover shifts, which the rotations here do not.
    it("names who the server says is on call, not who the rotation says", () => {
      const text = now(
        render(
          both,
          [],
          [
            on("rot_primary", "Primary", "ana@o2.ai"),
            on("rot_secondary", "Secondary", "carol@o2.ai"),
          ],
        ),
      );
      expect(text).toContain("Primary: ana@o2.ai");
      expect(text).toContain("Secondary: carol@o2.ai");
      expect(text).not.toContain("dan@o2.ai");
    });

    it("names every holder by their rotation's own name", () => {
      const text = now(
        render(
          both,
          [],
          [
            on("rot_primary", "EMEA", "ana@o2.ai"),
            on("rot_secondary", "APAC", "dan@o2.ai"),
            on("rot_new", "Database", "carol@o2.ai"),
          ],
        ),
      );
      for (const label of ["EMEA: ana@o2.ai", "APAC: dan@o2.ai", "Database: carol@o2.ai"])
        expect(text).toContain(label);
      expect(text).not.toMatch(/Primary|Secondary/);
    });

    /// The server leaves out a rotation with nobody, so the word follows the rotation's place in the team.
    it.each([
      ["rot_primary", "Primary: dan@o2.ai"],
      ["rot_secondary", "Secondary: dan@o2.ai"],
      ["rot_new", "On call nowdan@o2.ai"],
    ])("labels a holder of the unnamed rotation %s by its position", (id, label) => {
      expect(now(render(both, [], [on(id, "", "dan@o2.ai")]))).toContain(label);
    });

    it("says nobody, and no covered sentence, when the server says nobody", () => {
      const wrapper = render([rotation(["ana@o2.ai"])], [], []);
      expect(wrapper.find('[data-test="oncall-coverage-now-nobody"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="oncall-coverage-summary"]').exists()).toBe(false);
    });

    it.each([[[]], [["carol@o2.ai"]]])(
      "does not say nobody is on call while the server names a cover shift, unreachable: %j",
      (unreachable) => {
        const wrapper = render([rotation([])], unreachable, [
          on("rot_primary", "Primary", "carol@o2.ai"),
        ]);
        expect(wrapper.find('[data-test="oncall-coverage-summary"]').exists()).toBe(false);
      },
    );
  });

  /// A covered fortnight is ONE band, not 336 hourly slivers the browser has to
  /// lay out.
  it("merges an unbroken stretch of cover into a single band", () => {
    const bands = bandsOf(render([rotation(["ana@o2.ai", "bob@o2.ai"])]));

    expect(bands).toHaveLength(1);
    expect(bands[0].width).toBeCloseTo(1, 5);
  });

  /// **"Is anybody behind them" counts a SECOND ROTATION**, not the next person
  /// in the same one. The next person is not cover: they are not on call until
  /// the handover, and counting them is how a team with one rotation looked
  /// doubly covered while a single gap would page nobody.
  it("distinguishes one staffed rotation from two", () => {
    const two = bandsOf(
      render([rotation(["ana@o2.ai"]), rotation(["bob@o2.ai"], {}, "Secondary")]),
    );
    const one = bandsOf(render([rotation(["ana@o2.ai", "bob@o2.ai"])]));

    expect(two[0].tone).not.toBe(one[0].tone);
    expect(two[0].tone).not.toBe("gap");
    expect(one[0].tone).not.toBe("gap");
  });

  /// A two-person rotation is still ONE position. Its handover order says who
  /// takes over next, not who is backing the holder up right now.
  it("does not count a rotation's own next person as cover", () => {
    const solo = bandsOf(render([rotation(["ana@o2.ai"])]));
    const pair = bandsOf(render([rotation(["ana@o2.ai", "bob@o2.ai"])]));

    expect(pair[0].tone).toBe(solo[0].tone);
  });

  /// The gap is the whole point of the strip.
  it("marks an unstaffed schedule as a gap", () => {
    const bands = bandsOf(render([]));

    expect(bands).toHaveLength(1);
    expect(bands[0].tone).toBe("gap");
  });

  /// Only the empty band carries text: a fortnight of cover labelled fourteen
  /// times is noise, and the band a reader hunts for is the empty one.
  it("labels only the gap bands", () => {
    expect(bandsOf(render([]))[0].label).toBeTruthy();
    expect(bandsOf(render([rotation(["ana@o2.ai"])]))[0].label).toBe("");
  });

  /// A band is role="img"; a schedule a screen reader cannot read is not a
  /// schedule.
  it("gives every band an accessible name naming its span", () => {
    for (const band of bandsOf(render([rotation(["ana@o2.ai"])]))) {
      expect(band.ariaLabel).toContain("from");
      expect(band.ariaLabel).toContain("to");
    }
  });

  /// I10: the strip was one unbroken bar with no dates under it, so a gap
  /// tomorrow and a gap a fortnight out looked identical. The marks sit on real
  /// local midnights — an even fraction of the window would put "Mon 18" at
  /// half past two on the Monday.
  describe("the time axis", () => {
    function axisOf(wrapper: any) {
      return wrapper.findComponent({ name: "OScheduleTimeline" }).props("axisTicks") ?? [];
    }

    it("labels the strip with dates a reader can count days along", () => {
      const ticks = axisOf(render([rotation(["ana@o2.ai"])]));

      expect(ticks.length).toBeGreaterThan(1);
      // Thinned, never one per day: fourteen labels collide at this zoom.
      expect(ticks.length).toBeLessThanOrEqual(8);
      for (const tick of ticks) {
        expect(tick.offset).toBeGreaterThanOrEqual(0);
        expect(tick.offset).toBeLessThanOrEqual(1);
        expect(String(tick.label)).toMatch(/\d/);
      }
    });

    /// FROM is 14 Nov 2023 22:13 UTC, so the first boundary is under two hours
    /// in — the axis must start where the day starts, not where the strip does.
    it("puts the first mark on the next local midnight, not on the window edge", () => {
      const [first] = axisOf(render([rotation(["ana@o2.ai"])]));
      const dayShare = 1 / 14;

      expect(first.offset).toBeGreaterThan(0);
      expect(first.offset).toBeLessThan(dayShare);
    });

    /// A phone-width strip has room for about four date labels; the laptop's seven ran into each other.
    it("thins the dates further on a phone", () => {
      const laptop = axisOf(render([rotation(["ana@o2.ai"])]));
      mockViewport.mdUp = false;
      const phone = axisOf(render([rotation(["ana@o2.ai"])]));

      expect(phone.length).toBeGreaterThan(1);
      expect(phone.length).toBeLessThanOrEqual(4);
      expect(phone.length).toBeLessThan(laptop.length);
    });
  });

  /// E5: `Covered` is a binary that answers the wrong question. What somebody
  /// acts on is WHEN cover next drops — read off the same runs the bands are
  /// drawn from, so the sentence can never disagree with the picture above it.
  describe("the summary sentence", () => {
    const summaryOf = (wrapper: any) =>
      wrapper.find('[data-test="oncall-coverage-summary"]').text();

    it("says how long there is before cover drops, and for how long", () => {
      // A weekday-only rotation: FROM is a Tuesday evening, so the first hole
      // opens at Saturday midnight — three days out, and two days wide.
      const rotations = [
        rotation(["ana@o2.ai", "bob@o2.ai"], {
          restrictions: [{ days: [0, 1, 2, 3, 4], start_minute: 0, end_minute: 1439 }],
        }),
      ];
      const text = summaryOf(render(rotations));

      expect(text).toContain("Cover drops in");
      expect(text).toContain("3d");
      expect(text).toContain("for 2d");
    });

    /// A hole that is already open is not a thing that will happen.
    it("says nobody is on call when the gap has already started", () => {
      expect(summaryOf(render([]))).toContain("Nobody is on call");
    });

    /// Cover "returning" at the edge of what we drew would be a shift we
    /// invented — the window ending is not a rota starting.
    it("does not promise cover returns at the edge of the window", () => {
      const text = summaryOf(render([]));
      expect(text).toContain("nobody is scheduled in the next 14 days");
      expect(text).not.toContain("cover returns");
    });

    it("stays calm when the whole window is covered", () => {
      expect(summaryOf(render([rotation(["ana@o2.ai", "bob@o2.ai"])]))).toContain(
        "the whole of the next 14 days",
      );
    });
  });

  it("offers a legend for all three states", () => {
    const text = render([rotation(["ana@o2.ai"])]).text();

    expect(text).toContain("Two or more on call");
    expect(text).toContain("One on call");
    expect(text).toContain("Nobody");
  });

  // S6: time held only by people a page would not reach is its own band, never cover.
  describe("unreachable holders", () => {
    it("draws time held only by unreachable people as its own labelled band", () => {
      const wrapper = render([rotation(["ana@o2.ai"])], ["ANA@o2.ai"]);
      const bands = bandsOf(wrapper);

      expect(bands).toHaveLength(1);
      expect(bands[0].tone).toBe("unreachable");
      expect(bands[0].label).toBe("Rostered, unreachable");
      expect(wrapper.text()).toContain("Rostered, unreachable");
    });

    it("counts only the reachable holder when one of two cannot be reached", () => {
      const both = [rotation(["ana@o2.ai"]), rotation(["bob@o2.ai"], {}, "Secondary")];

      expect(bandsOf(render(both, ["bob@o2.ai"]))[0].tone).toBe(
        bandsOf(render([rotation(["ana@o2.ai"])]))[0].tone,
      );
    });

    it("does not call unreachable time covered in the summary", () => {
      const text = render([rotation(["ana@o2.ai"])], ["ana@o2.ai"])
        .find('[data-test="oncall-coverage-summary"]')
        .text();

      expect(text).not.toContain("the whole of the next 14 days");
      expect(text).toContain("Nobody on call can be reached");
    });

    // A hole is every adjacent hole run, so "until" names when reachable cover really returns.
    it("treats an unreachable stretch running into a gap as one hole", () => {
      // Weekdays only, one unreachable person: unreachable on weekdays, nobody at weekends, so nothing reachable all window.
      const rotations = [
        rotation(["ana@o2.ai"], {
          restrictions: [{ days: [0, 1, 2, 3, 4], start_minute: 0, end_minute: 1439 }],
        }),
      ];
      const text = render(rotations, ["ana@o2.ai"])
        .find('[data-test="oncall-coverage-summary"]')
        .text();

      expect(text).toBe("Nobody on call can be reached in the next 14 days");
    });

    it("keeps the legend to three states while nobody is unreachable", () => {
      expect(render([rotation(["ana@o2.ai"])]).text()).not.toContain("Rostered, unreachable");
    });
  });
});
