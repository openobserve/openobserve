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
import { defineComponent, h, nextTick, ref, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluate, respondMessage } from "@/utils/incidents/respondRules";
import type { RespondInput } from "@/utils/incidents/respondRules.types";
import {
  RESPOND_IDLE_MS,
  RESPOND_TOUCH_IDLE_MS,
  RESPOND_WITHHELD_MS,
  useDeferredLayout,
} from "./useDeferredLayout";

const AT = 1_700_000_000_000_000;
const base = { phase: "open", createdAt: AT, fixApplied: "attempt-1" } as const;
const withFix = layout();
const failed = layout({ ...base, notRecoveringAt: AT });
const noData = layout({ ...base, recovery: "nodata" });
const stale = layout(base, true);

function layout(incident: RespondInput["incident"] = base, stale = false) {
  return evaluate({
    incident,
    viewer: { role: "other", width: "desktop" },
    overrides: {},
    now: AT,
    stale,
  });
}

async function mountLayout() {
  const target = shallowRef(withFix);
  const report = vi.fn();
  let deferred: ReturnType<typeof useDeferredLayout> | undefined;
  const harness = mount(
    defineComponent({
      setup() {
        const main = ref<HTMLElement | null>(null);
        deferred = useDeferredLayout(target, main, { onWithheld: report });
        return () =>
          h("main", { ref: main }, [
            h("section", { "data-respond-panel": "cause" }),
            h("section", { "data-respond-panel": "next" }, h("button", { id: "hold-target" })),
            h("section", { "data-respond-panel": "recovery" }, h("button", { id: "later-target" })),
            h("div", { id: "outside-panel" }),
          ]);
      },
    }),
    { attachTo: document.body },
  );
  await nextTick();
  if (!deferred) throw new Error("Layout was not mounted");
  return {
    ...deferred,
    target,
    report,
    main: harness.element,
    button: harness.get<HTMLButtonElement>("#hold-target").element,
    later: harness.get<HTMLButtonElement>("#later-target").element,
    outside: harness.get("#outside-panel").element,
    unmount: () => harness.unmount(),
  };
}

function pointer(target: Element, type: string, pointerType = "mouse") {
  target.dispatchEvent(new PointerEvent(type, { pointerType, pointerId: 1, bubbles: true }));
}

describe("G2 Respond layout deferral", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("applies urgent fixed surfaces while deferring the fold for pointer and scroll idle", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      view.target.value = failed;
      expect(view.applied.value?.statusLine).toEqual(failed.statusLine);
      expect(view.applied.value?.panels.next).toMatchObject({
        state: "line",
        tone: "danger",
        deterioration: failed.panels.next.deterioration,
      });
      expect(view.pendingCount.value).toBe(1);
      vi.advanceTimersByTime(RESPOND_IDLE_MS);
      expect(view.pendingCount.value).toBe(1);
      pointer(view.main, "pointerleave");
      vi.advanceTimersByTime(RESPOND_IDLE_MS - 1);
      window.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(RESPOND_IDLE_MS - 1);
      window.dispatchEvent(new KeyboardEvent("keydown"));
      vi.advanceTimersByTime(RESPOND_IDLE_MS - 1);
      expect(view.pendingCount.value).toBe(1);
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("applies no data and stale immediately while deferring insertion of the reason chip", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      view.target.value = noData;
      expect(view.applied.value?.panels.recovery.tone).toBe("warning");
      expect(view.applied.value?.statusLine).toEqual(noData.statusLine);
      expect(view.applied.value?.panels.recovery.reason).toBeUndefined();
      expect(view.pendingCount.value).toBe(1);
      view.target.value = stale;
      expect(view.applied.value?.statusLine?.kind).toBe("stale");
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("keeps a focused target and reports a hold beyond 20 seconds once", async () => {
    const view = await mountLayout();
    try {
      view.button.focus();
      view.target.value = failed;
      vi.advanceTimersByTime(RESPOND_WITHHELD_MS);
      expect(view.report).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(view.withheldOver20s.value).toBe(1);
      expect(view.report).toHaveBeenCalledExactlyOnceWith("next");
      vi.advanceTimersByTime(RESPOND_WITHHELD_MS);
      expect(view.applied.value?.panels.next.state).toBe("line");
      expect(document.activeElement).toBe(view.button);
      expect(view.withheldOver20s.value).toBe(1);
      view.button.blur();
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
    } finally {
      view.unmount();
    }
  });

  it("keeps a pressed target through pointer release and permits explicit Show", async () => {
    const view = await mountLayout();
    try {
      pointer(view.button, "pointerdown");
      view.target.value = failed;
      vi.advanceTimersByTime(RESPOND_IDLE_MS);
      expect(view.pendingCount.value).toBe(1);
      pointer(view.button, "pointerup");
      expect(view.applied.value?.panels.next.state).toBe("line");
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
      pointer(view.main, "pointerenter");
      view.target.value = withFix;
      expect(view.pendingCount.value).toBe(1);
      view.show();
      expect(view.applied.value?.panels.next.state).toBe("line");
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("holds a fold above the focused element in DOM order", async () => {
    const view = await mountLayout();
    try {
      view.later.focus();
      view.target.value = failed;
      vi.advanceTimersByTime(RESPOND_IDLE_MS + 1);
      expect(document.activeElement).toBe(view.later);
      expect(view.applied.value?.panels.next.state).toBe("line");
      expect(view.pendingCount.value).toBe(1);
      view.later.blur();
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
    } finally {
      view.unmount();
    }
  });

  it("does not hold a change below the focused element", async () => {
    const view = await mountLayout();
    try {
      view.button.focus();
      view.target.value = noData;
      vi.advanceTimersByTime(RESPOND_IDLE_MS + 1);
      expect(document.activeElement).toBe(view.button);
      expect(view.applied.value?.panels.recovery.reason).toEqual(noData.panels.recovery.reason);
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("holds a fold while a pointer presses anywhere in main", async () => {
    const view = await mountLayout();
    try {
      pointer(view.outside, "pointerdown");
      pointer(view.main, "pointerleave");
      view.target.value = failed;
      vi.advanceTimersByTime(RESPOND_IDLE_MS + 1);
      expect(view.applied.value?.panels.next.state).toBe("line");
      expect(view.pendingCount.value).toBe(1);
      pointer(view.outside, "pointerup");
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
    } finally {
      view.unmount();
    }
  });

  it("holds reason-chip removal and applies text edits to an existing chip", async () => {
    const view = await mountLayout();
    try {
      const claimed = respondMessage("why.fixAppliedAt", { times: { time: AT - 1 } });
      view.target.value = {
        ...withFix,
        panels: { ...withFix.panels, next: { ...withFix.panels.next, reason: claimed } },
      };
      vi.advanceTimersByTime(RESPOND_IDLE_MS + 1);
      expect(view.applied.value?.panels.next.reason).toEqual(claimed);
      pointer(view.main, "pointerenter");
      const reason = respondMessage("why.fixAppliedAt", { times: { time: AT } });
      view.target.value = {
        ...withFix,
        panels: { ...withFix.panels, next: { ...withFix.panels.next, reason } },
      };
      expect(view.applied.value?.panels.next.reason).toEqual(reason);
      expect(view.pendingCount.value).toBe(0);

      view.target.value = {
        ...withFix,
        panels: { ...withFix.panels, next: { ...withFix.panels.next, reason: undefined } },
      };
      expect(view.applied.value?.panels.next.reason).toEqual(reason);
      expect(view.pendingCount.value).toBe(1);
      pointer(view.main, "pointerleave");
      vi.advanceTimersByTime(RESPOND_IDLE_MS);
      expect(view.applied.value?.panels.next.reason).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it("updates an existing chip's text while the associated lens change waits", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      view.target.value = {
        ...withFix,
        impactLens: "traffic",
        panels: {
          ...withFix.panels,
          impact: {
            ...withFix.panels.impact,
            reason: respondMessage("why.traffic", { params: { ratio: 3 } }),
          },
        },
      };
      view.show();

      const reason = respondMessage("why.dependency", { params: { edge: "orders-db" } });
      view.target.value = {
        ...withFix,
        impactLens: "dependency",
        panels: { ...withFix.panels, impact: { ...withFix.panels.impact, reason } },
      };
      expect(view.applied.value?.panels.impact.reason).toEqual(reason);
      expect(view.applied.value?.impactLens).toBe("traffic");
      expect(view.pendingCount.value).toBe(1);
    } finally {
      view.unmount();
    }
  });

  it("changes the findings identity when a pending target is replaced at the same count", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      const rollback = {
        at: AT,
        target: "checkout",
        optionKey: "rollback-checkout",
        restartCheck: false,
      };
      view.target.value = { ...withFix, rollbackConfirmations: [rollback] };
      const before = view.pendingIdentity.value;
      expect(before).not.toBe("");
      view.target.value = { ...withFix, rollbackConfirmations: [{ ...rollback }] };
      expect(view.pendingIdentity.value).toBe(before);
      view.target.value = {
        ...withFix,
        rollbackConfirmations: [{ ...rollback, target: "payments" }],
      };
      expect(view.pendingCount.value).toBe(1);
      expect(view.pendingIdentity.value).not.toBe(before);
    } finally {
      view.unmount();
    }
  });

  it("waits for a touch scroll stop outside the changing panel", async () => {
    const view = await mountLayout();
    const hit = vi.fn((): Element => view.button);
    const descriptor = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
    try {
      pointer(view.button, "pointerdown", "touch");
      view.target.value = failed;
      pointer(view.button, "pointerup", "touch");
      vi.advanceTimersByTime(RESPOND_IDLE_MS);
      expect(view.pendingCount.value).toBe(1);
      window.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(RESPOND_TOUCH_IDLE_MS);
      expect(view.pendingCount.value).toBe(1);
      hit.mockReturnValue(view.outside);
      window.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(RESPOND_TOUCH_IDLE_MS - 1);
      expect(view.pendingCount.value).toBe(1);
      vi.advanceTimersByTime(1);
      expect(view.applied.value?.panels.next.state).toBe("expanded");
    } finally {
      if (descriptor) Object.defineProperty(document, "elementFromPoint", descriptor);
      else Reflect.deleteProperty(document, "elementFromPoint");
      view.unmount();
    }
  });

  it("defers a replacement interactive target with the same panel state", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      view.target.value = {
        ...withFix,
        rollbackConfirmations: [
          { at: AT, target: "checkout", optionKey: "rollback-checkout", restartCheck: false },
        ],
      };
      expect(view.pendingCount.value).toBe(1);
      expect(view.applied.value?.rollbackConfirmations).toBeUndefined();
      view.target.value = withFix;
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it.each(["observed", "scope changed"] as const)(
    "revokes a focused Copy immediately when rollback is %s",
    async (change) => {
      const view = await mountLayout();
      try {
        const option = {
          key: "rollback-checkout",
          label: respondMessage("next.openChange"),
          tier: 1 as const,
          filled: true,
          command: "kubectl set image deployment/checkout checkout=checkout:v1",
        };
        const showing = {
          ...withFix,
          structural: { ...withFix.structural, nextOptions: true },
          nextOptions: [option],
        };
        view.target.value = showing;
        view.show();
        view.button.focus();
        expect(view.canCopy(option.key, option.command)).toBe(true);

        view.target.value =
          change === "observed"
            ? {
                ...showing,
                rollbackConfirmations: [
                  {
                    at: AT,
                    target: "checkout",
                    optionKey: option.key,
                    restartCheck: false,
                  },
                ],
              }
            : { ...showing, nextOptions: [{ ...option, command: undefined }] };

        expect(view.canCopy(option.key, option.command)).toBe(false);
        expect(view.applied.value?.nextOptions?.[0].command).toBe(option.command);
        expect(view.applied.value?.rollbackConfirmations).toBeUndefined();
        expect(view.pendingCount.value).toBe(1);
        expect(document.activeElement).toBe(view.button);
      } finally {
        view.unmount();
      }
    },
  );

  it("holds the live Cause presentation while a later control has focus", async () => {
    const view = await mountLayout();
    try {
      view.target.value = { ...withFix, causeCard: { state: "theory" } };
      view.show();
      view.button.focus();
      view.target.value = { ...withFix, causeCard: { state: "verdict" } };
      expect(view.applied.value?.causeCard?.state).toBe("theory");
      expect(view.pendingCount.value).toBe(1);
      expect(view.show()).toEqual(["cause"]);
      expect(view.applied.value?.causeCard?.state).toBe("verdict");
    } finally {
      view.unmount();
    }
  });

  it("defers the downtime link while stale still takes the fixed status line immediately", async () => {
    const view = await mountLayout();
    try {
      pointer(view.main, "pointerenter");
      view.target.value = layout({ ...base, downtimeId: "downtime-1" });
      expect(view.applied.value?.statusLine).toBeUndefined();
      expect(view.pendingCount.value).toBe(1);
      view.target.value = layout({ ...base, downtimeId: "downtime-1" }, true);
      expect(view.applied.value?.statusLine?.kind).toBe("stale");
      expect(view.pendingCount.value).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("cancels reporting and pending timers on unmount", async () => {
    const view = await mountLayout();
    pointer(view.main, "pointerenter");
    view.target.value = failed;
    view.unmount();
    const timers = vi.getTimerCount();
    view.target.value = noData;
    expect(view.show()).toEqual([]);
    expect(vi.getTimerCount()).toBe(timers);
    vi.advanceTimersByTime(RESPOND_WITHHELD_MS + 1);
    expect(view.report).not.toHaveBeenCalled();
    expect(view.applied.value?.panels.next.state).toBe("line");
  });
});
