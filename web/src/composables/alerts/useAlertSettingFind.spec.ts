// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, afterEach } from "vitest";
import { reactive } from "vue";
import {
  ALERT_SETTING_TIERS,
  isAdvancedHome,
  type AlertSettingId,
} from "@/components/alerts/alertSettingTiers";
import type { AlertSettingTiers } from "./useAlertSettingTiers";
import { findControl, focusControl, LANDED_MS, useAlertSettingFind } from "./useAlertSettingFind";
import { ALERT_FIND_ENTRIES, type AlertFindId } from "@/components/alerts/alertSettingFind";

// A visible stand-in for a rendered control; jsdom reports no layout boxes by itself.
const mountControl = (testId: string, inner = "<input />") => {
  const el = document.createElement("div");
  el.dataset.test = testId;
  el.innerHTML = inner;
  el.getClientRects = () => [{}] as unknown as DOMRectList;
  document.body.appendChild(el);
  return el;
};

// A setting the tiers do not hold is always visible, as in useAlertSettingTiers.
const fakeTiers = (onShow: (id: AlertSettingId) => void) => {
  const state = reactive({ revealed: new Set<string>() });
  const defOf = (id: AlertSettingId) => ALERT_SETTING_TIERS.find((d) => d.id === id);
  const tiers: AlertSettingTiers = {
    isVisible: (id) => !defOf(id) || state.revealed.has(id),
    isExpanded: () => false,
    advancedRows: () => [],
    isRevealed: (id) => state.revealed.has(id),
    inAdvanced: (id) => {
      const def = defOf(id);
      return !!def && isAdvancedHome(def);
    },
    setAdvancedSlot: vi.fn(),
    advancedSlotFor: () => null,
    reveal: vi.fn((id: AlertSettingId) => {
      state.revealed.add(id);
      onShow(id);
    }),
    conceal: vi.fn(),
    toggle: vi.fn(),
  };
  return tiers;
};

const setup = () => {
  const tiers = fakeTiers((id) => mountControl(ALERT_FIND_ENTRIES[id as AlertFindId].targets[0]));
  const goToSection = vi.fn();
  const reveal = vi.fn();
  const showTab = vi.fn();
  const find = useAlertSettingFind({ tiers, goToSection, showTab, reveal });
  return { find, tiers, goToSection, showTab, reveal };
};

describe("useAlertSettingFind", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  // Every id a link or a suggestion passes, with the tab and section its control lives in.
  it.each([
    ["destinations", "condition", "notify", false],
    ["checkEvery", "condition", "condition", false],
    ["cooldown", "condition", "condition", true],
    ["holdFor", "condition", "condition", true],
    ["suppressRepeats", "condition", "condition", true],
    ["keepFiring", "condition", "condition", true],
    ["ruleExpression", "advanced", "condition", true],
    ["recovery", "condition", "notify", true],
    ["oncall", "advanced", "notify", true],
    ["priority", "advanced", "notify", true],
  ] as const)("%s opens the %s tab, reveals and focuses", async (id, tab, section, revealed) => {
    const { find, tiers, showTab, reveal, goToSection } = setup();
    if (!revealed) mountControl(ALERT_FIND_ENTRIES[id].targets[0]);
    await find.select(id);
    expect(showTab).toHaveBeenCalledWith(tab);
    expect(tiers.reveal).toHaveBeenCalledTimes(revealed ? 1 : 0);
    expect(reveal.mock.calls[0][0].dataset.test).toBe(ALERT_FIND_ENTRIES[id].targets[0]);
    expect(reveal.mock.calls[0][0].contains(document.activeElement)).toBe(true);
    document.body.innerHTML = "";
    await find.select(id);
    expect(goToSection).toHaveBeenCalledWith(section);
  });

  it("marks the row it lands on for a moment, so a jump to another step shows where it went", async () => {
    vi.useFakeTimers();
    const { find } = setup();
    const row = document.createElement("div");
    row.setAttribute("data-o-setting-row", "");
    document.body.appendChild(row);
    row.appendChild(mountControl("alert-settings-silence-duration-input"));
    await find.select("cooldown");
    expect(row.hasAttribute("data-landed")).toBe(true);
    vi.advanceTimersByTime(LANDED_MS);
    expect(row.hasAttribute("data-landed")).toBe(false);
    vi.useRealTimers();
  });

  it("ignores unknown ids", async () => {
    const { find, goToSection } = setup();
    await find.select("nope");
    expect(goToSection).not.toHaveBeenCalled();
  });
});

describe("findControl / focusControl", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("takes the first target that is on screen", () => {
    const hidden = document.createElement("div");
    hidden.dataset.test = "alert-check-every-input";
    document.body.appendChild(hidden);
    const unit = mountControl("alert-check-every-unit-select", "<button>min</button>");
    expect(findControl(ALERT_FIND_ENTRIES.checkEvery)).toBe(unit);
  });

  it("focuses the control itself when it is focusable", () => {
    const el = mountControl("x", "");
    const button = document.createElement("button");
    el.appendChild(button);
    focusControl(button);
    expect(document.activeElement).toBe(button);
  });
});
