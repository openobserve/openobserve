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

import { onMounted, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { isRespondLine, RESPOND_AREAS } from "@/utils/incidents/respondRules";
import type {
  RespondChange,
  RespondLayout,
  RespondPanel,
  RespondPanelLayout,
} from "@/utils/incidents/respondRules.types";

export const RESPOND_IDLE_MS = 2_000;
export const RESPOND_TOUCH_IDLE_MS = 1_000;
export const RESPOND_WITHHELD_MS = 20_000;

const PANELS = [...RESPOND_AREAS.evidence, ...RESPOND_AREAS.action, ...RESPOND_AREAS.record];
const CONTENT_PANELS = {
  impactLens: "impact",
  headerChip: "alerts",
  scopeRows: "recovery",
  hideCauseLead: "cause",
  stakeholderUpdate: "timeline",
  nextOptions: "next",
  rollbackConfirmations: "next",
  retract: "next",
} satisfies Partial<Record<RespondChange, RespondPanel>>;
const CONTENT_CHANGES = Object.keys(CONTENT_PANELS) as (keyof typeof CONTENT_PANELS)[];

function contentSignature(layout: RespondLayout, change: keyof typeof CONTENT_PANELS) {
  if (change === "stakeholderUpdate") {
    const update = layout.stakeholderUpdate;
    return JSON.stringify(update ? [update.reason.key, update.recipient] : null);
  }
  if (change === "retract") {
    return JSON.stringify(layout.retract?.touchDescription?.key ?? Boolean(layout.retract));
  }
  return JSON.stringify(layout[change] ?? null);
}

function fillsEmptySlots(
  previous: RespondLayout["nextOptions"],
  next: RespondLayout["nextOptions"],
) {
  const occupied = previous?.length ?? 0;
  return (
    next !== undefined &&
    next.length > occupied &&
    next.slice(occupied).every((option) => option.tier === 5) &&
    JSON.stringify(next.slice(0, occupied)) === JSON.stringify(previous ?? [])
  );
}

function panelForChange(change: RespondChange) {
  const content = CONTENT_CHANGES.find((key) => key === change);
  return content ? CONTENT_PANELS[content] : PANELS.find((panel) => panel === change);
}

function causePresentation({ causeCard }: RespondLayout) {
  return causeCard?.loading ? "loading" : causeCard?.error ? "error" : causeCard?.state;
}

function hasReasonChip(panel: RespondPanel, { state, reason }: RespondPanelLayout) {
  return Boolean(reason && state !== "cut" && !(panel === "alerts" && isRespondLine(state)));
}

export function useDeferredLayout(
  target: Readonly<Ref<RespondLayout | undefined>>,
  main: Readonly<Ref<HTMLElement | null>>,
  options: {
    onWithheld?: (change: RespondChange) => void;
    initialDataReady?: Readonly<Ref<boolean>>;
  } = {},
) {
  const applied = shallowRef(target.value);
  const pendingCount = ref(0);
  const pendingIdentity = ref("");
  const withheldOver20s = ref(0);
  const pending = new Map<RespondChange, { signature: string; since: number; reported: boolean }>();
  let initialDataApplied = options.initialDataReady?.value ?? true;
  let disposed = false;
  const pressed = new Map<number, { target: Element; inMain: boolean }>();
  let pointerInside = false;
  let touch = false;
  let touchPoint: { x: number; y: number; target: Element } | undefined;
  let scrollAt: number | undefined;
  let idleSince = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function update(
    next: RespondLayout | undefined,
    reveal?: readonly RespondChange[],
    initial = false,
  ) {
    if (disposed) return;
    const old = applied.value;
    const retained = new Set<RespondChange>();
    if (!next || !old || initial) {
      applied.value = next;
    } else {
      const result = { ...next, panels: { ...next.panels } };
      const defer = (key: RespondChange, signature: string, reasonChip = false) => {
        const structural = reasonChip || next.structural[key] || old.structural[key];
        if (!structural || reveal?.includes(key)) return false;
        retained.add(key);
        if (pending.get(key)?.signature !== signature) {
          pending.set(key, { signature, since: Date.now(), reported: false });
        }
        return true;
      };
      for (const panel of PANELS) {
        const previous = old.panels[panel];
        const incoming = next.panels[panel];
        const stateChanged = previous.state !== incoming.state;
        const chipChanged = hasReasonChip(panel, previous) !== hasReasonChip(panel, incoming);
        const incomingCause = panel === "cause" ? causePresentation(next) : undefined;
        const causeChanged = panel === "cause" && incomingCause !== causePresentation(old);
        if (!stateChanged && !chipChanged && !causeChanged) continue;
        const signature = JSON.stringify([
          stateChanged ? incoming.state : null,
          chipChanged ? (incoming.reason?.key ?? false) : null,
          causeChanged ? incomingCause : null,
        ]);
        if (defer(panel, signature, chipChanged)) {
          result.panels[panel] = {
            ...incoming,
            state: previous.state,
            held: stateChanged ? previous.held : incoming.held,
            reason: chipChanged ? previous.reason : incoming.reason,
            summary: causeChanged ? previous.summary : incoming.summary,
          };
          if (causeChanged) result.causeCard = old.causeCard;
        }
      }
      for (const key of CONTENT_CHANGES) {
        const signature = contentSignature(next, key);
        if (key === "nextOptions" && fillsEmptySlots(old.nextOptions, next.nextOptions)) continue;
        if (signature !== contentSignature(old, key) && defer(key, signature)) {
          Object.assign(result, { [key]: old[key] });
          if (key === "nextOptions" && isRespondLine(result.panels.next.state)) {
            result.panels.next = { ...result.panels.next, summary: old.panels.next.summary };
          }
        }
      }
      const nextTone = next.statusLine?.tone;
      const previousDowntime = old.statusLine?.downtimeId;
      const nextDowntime = next.statusLine?.downtimeId;
      if (
        nextTone !== "danger" &&
        nextTone !== "warning" &&
        previousDowntime !== nextDowntime &&
        defer("statusLine", JSON.stringify(nextDowntime ?? null))
      ) {
        result.statusLine = old.statusLine;
        result.structural = { ...next.structural, statusLine: old.structural.statusLine };
      }
      applied.value = result;
    }
    for (const key of pending.keys()) {
      if (!retained.has(key)) pending.delete(key);
    }
    pendingCount.value = pending.size;
    pendingIdentity.value = pending.size
      ? JSON.stringify([...pending].map(([key, entry]) => [key, entry.signature]).sort())
      : "";
    schedule();
  }

  function panelElement(panel: RespondPanel) {
    return main.value?.querySelector(`[data-respond-panel="${panel}"]`);
  }

  function panelOf(change: RespondChange) {
    if (change === "headerChip") return document.querySelector("[data-respond-duplicates]");
    if (change === "statusLine") return document.querySelector("[data-respond-status]");
    const panel = panelForChange(change);
    return panel ? panelElement(panel) : undefined;
  }

  function isBlocked(change: RespondChange) {
    const element = panelOf(change);
    const active = document.activeElement;
    if (element?.contains(active)) return true;
    const panel = panelForChange(change);
    const panelChange = panel !== undefined && change !== "headerChip";
    for (const { target, inMain } of pressed.values()) {
      if (element?.contains(target) || (panelChange && inMain)) return true;
    }
    if (!panel || !panelChange || !active || !main.value?.contains(active)) return false;
    const anchor =
      element ??
      PANELS.slice(PANELS.indexOf(panel) + 1)
        .map(panelElement)
        .find(Boolean);
    return Boolean(
      anchor && anchor.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  }

  function eligibleAt(change: RespondChange, since: number): number {
    if (isBlocked(change)) return Infinity;
    if (!touch) return pointerInside ? Infinity : Math.max(idleSince + RESPOND_IDLE_MS, since);
    if (scrollAt === undefined) return Infinity;
    const stop = scrollAt + RESPOND_TOUCH_IDLE_MS;
    if (stop < since) return Infinity;
    if (stop > Date.now()) return stop;
    const target = touchPoint
      ? typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(touchPoint.x, touchPoint.y)
        : touchPoint.target
      : null;
    return panelOf(change)?.contains(target) ? Infinity : stop;
  }

  function schedule() {
    if (disposed) return;
    clearTimeout(timer);
    let nextAt = Infinity;
    for (const [change, waiting] of pending) {
      nextAt = Math.min(
        nextAt,
        eligibleAt(change, waiting.since),
        waiting.reported ? Infinity : waiting.since + RESPOND_WITHHELD_MS + 1,
      );
    }
    if (nextAt !== Infinity) timer = setTimeout(flush, Math.max(0, nextAt - Date.now()));
  }

  function flush() {
    if (disposed) return;
    const now = Date.now();
    const ready: RespondChange[] = [];
    for (const [change, waiting] of pending) {
      if (now - waiting.since > RESPOND_WITHHELD_MS && !waiting.reported) {
        waiting.reported = true;
        withheldOver20s.value++;
        options.onWithheld?.(change);
        if (disposed) return;
      }
      if (eligibleAt(change, waiting.since) <= now) ready.push(change);
    }
    if (ready.length) show(ready);
    else schedule();
  }

  function show(changes?: readonly RespondChange[]) {
    if (disposed) return [];
    const reveal = changes ?? [...pending.keys()];
    const affected = new Set(reveal.map(panelForChange));
    update(target.value, reveal);
    return PANELS.filter((panel) => affected.has(panel));
  }

  function onEnter(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    touch = false;
    pointerInside = true;
    schedule();
  }

  function onLeave(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    pointerInside = false;
    idleSince = Date.now();
    schedule();
  }

  function onPointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    pressed.set(event.pointerId, {
      target: event.target,
      inMain: main.value?.contains(event.target) ?? false,
    });
    touch = event.pointerType === "touch";
    if (touch) {
      touchPoint = { x: event.clientX, y: event.clientY, target: event.target };
      scrollAt = undefined;
    }
    schedule();
  }

  function onPointerMove(event: PointerEvent) {
    if (!touch || event.pointerType !== "touch" || !touchPoint) return;
    touchPoint = { ...touchPoint, x: event.clientX, y: event.clientY };
  }

  function onPointerEnd(event: PointerEvent) {
    if (event.type === "pointerup") onPointerMove(event);
    pressed.delete(event.pointerId);
    schedule();
  }

  function onScroll() {
    idleSince = Date.now();
    if (touch) scrollAt = idleSince;
    schedule();
  }

  function onKeydown() {
    touch = false;
    idleSince = Date.now();
    schedule();
  }

  function onFocusChange() {
    if (disposed || !pending.size) return;
    clearTimeout(timer);
    timer = setTimeout(flush, 0);
  }

  function onBlur() {
    pressed.clear();
    pointerInside = false;
    idleSince = Date.now();
    schedule();
  }

  watch(
    [target, () => options.initialDataReady?.value ?? true],
    ([next, ready]) => {
      const initial = !initialDataApplied && Boolean(next) && ready;
      if (initial) initialDataApplied = true;
      update(next, undefined, initial);
    },
    { flush: "sync" },
  );
  watch(
    main,
    (element, _, onCleanup) => {
      pointerInside = element?.matches(":hover") ?? false;
      element?.addEventListener("pointerenter", onEnter);
      element?.addEventListener("pointerleave", onLeave);
      schedule();
      onCleanup(() => {
        element?.removeEventListener("pointerenter", onEnter);
        element?.removeEventListener("pointerleave", onLeave);
      });
    },
    { flush: "post" },
  );

  onMounted(() => {
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKeydown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("focusin", onFocusChange, true);
    window.addEventListener("focusout", onFocusChange, true);
    window.addEventListener("blur", onBlur);
  });
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    pending.clear();
    pressed.clear();
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("keydown", onKeydown, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("focusin", onFocusChange, true);
    window.removeEventListener("focusout", onFocusChange, true);
    window.removeEventListener("blur", onBlur);
  });

  function canCopy(key: string, command: string) {
    const latest = target.value;
    if (!latest || !command) return false;
    return (
      latest.nextOptions?.some((option) => option.key === key && option.command === command) ===
        true && !latest.rollbackConfirmations?.some((item) => item.optionKey === key)
    );
  }

  return { applied, canCopy, pendingCount, pendingIdentity, show, withheldOver20s };
}
