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

import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  toRaw,
  type ComputedRef,
  type InjectionKey,
  type Ref,
} from "vue";

import type { AssistantError, TurnState, useAssistantStore } from "@/composables/assistant";
import type { I18nText } from "@/types/i18n";

/** How long a cap sentence stays under the tray (`40` §2.6). */
export const CAP_NOTICE_MS = 6_000;

/** At and below this width chips sit behind `+N`. */
export const COMPOSER_NARROW_REM = 24;

/** The narrowest window; popovers take its width less 3 px a side. */
export const COMPOSER_TIGHT_REM = 20;

/** Below this the agent pill drops its name: + menu, Past 15 Minutes, the named pill, mic and Send need 24.5 rem. */
export const COMPOSER_AGENT_LABEL_REM = 24.5;

/** Chips shown before `+N` by width: none when narrow, one at 27 rem, three in a full view. */
export const COMPOSER_WIDE_REM = 40;

/** A strip chip stays 1.5 rem tall but takes 2.75 rem taps on touch and below md; its ✕ stays on top. */
export const CHIP_HIT_AREA_CLASS = [
  "max-md:relative max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-2.5",
  "pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2.5",
  "[&>button]:relative [&>button]:z-1",
].join(" ");

/** A 1.5 × 0.875 rem switch takes a 2.75 rem tap area on touch and below md. */
export const SWITCH_HIT_AREA_CLASS = [
  "max-md:[&_[role=switch]]:after:absolute max-md:[&_[role=switch]]:after:-inset-x-2.5 max-md:[&_[role=switch]]:after:-inset-y-4",
  "pointer-coarse:[&_[role=switch]]:after:absolute pointer-coarse:[&_[role=switch]]:after:-inset-x-2.5 pointer-coarse:[&_[role=switch]]:after:-inset-y-4",
].join(" ");

/** A strip link reads as inline text but fills the strip's 2.75 rem height on touch and below md. */
export const STRIP_LINK_CLASS =
  "h-auto! min-h-0! px-0! font-medium max-md:min-h-11! pointer-coarse:min-h-11!";

/** Refused sends the composer counts down on its error row. */
export const BUSY_CODES: ReadonlySet<string> = new Set(["turn_limit", "rate_limited"]);

const UNSENT_CODES: ReadonlySet<string> = new Set(["unreachable", "offline"]);

/** The refusal the composer's own row states; a `failed` turn never restored its text, so its outcome keeps the Retry. */
export function composerRowOf(turn: TurnState): AssistantError | null {
  if (turn.state !== "refused") return null;
  const { error } = turn;
  if (UNSENT_CODES.has(error.code)) return error;
  return BUSY_CODES.has(error.code) && error.retryAfterMs ? error : null;
}

/** A cleared draft's notice; `token` is `null` across orgs, where no Undo is offered (`40` §9). */
export interface ClearedNotice {
  token: string | null;
  org?: string;
  at: number;
  /** New chat: the chat that kept its draft; "Bring it here" moves it in (SH-03 AC 6, V6). */
  from?: string;
}

type Store = ReturnType<typeof useAssistantStore>;

/** View state of one session's composer that must survive a container move; never a draft. */
export interface ComposerUi {
  /** The composer region's next sentence; `seq` makes a repeat speak again. */
  status: { seq: number; text: I18nText } | null;
  cap: { text: I18nText; at: number } | null;
  cleared: ClearedNotice | null;
  /** The inline mention whose card shows, and the drawn token it sits on. */
  tokenCard: { chipId: string; anchor: Element } | null;
  /** The pointer is on that card, so leaving the token does not close it. */
  tokenCardHovered: boolean;
}

/** What a control inside the composer needs to know about the composer's own width. */
export interface ComposerLayout {
  narrow: boolean;
  tight: boolean;
  wide: boolean;
  /** The agent pill shows its icon only, with its name in a tooltip and the aria-label. */
  agentIconOnly?: boolean;
}

export const composerLayoutKey: InjectionKey<ComputedRef<ComposerLayout>> =
  Symbol("assistantComposerLayout");

const states = reactive(new Map<string, ComposerUi>());

let seq = 0;

/** The composer's layout for a control inside it; outside a composer nothing is narrow. */
export function useComposerLayout(): ComputedRef<ComposerLayout> {
  return inject(
    composerLayoutKey,
    computed(() => ({ narrow: false, tight: false, wide: false })),
    false,
  );
}

/** True while focus is in `box` or in a popover, which is teleported out of the box that opened it. */
export function focusIn(box: Element | null): boolean {
  const active = document.activeElement;
  return !!active && (!!box?.contains(active) || !!active.closest("[data-o-popover-content]"));
}

/** One popover width on every board; 3 px a side short of a 20 rem window. */
export function composerPopoverClass(tight: boolean): string {
  return tight ? "w-[calc(20rem-0.375rem)]" : "w-[min(20rem,calc(100vw-0.375rem))]";
}

/** The per-session view state the composer, the tray and the shell share. */
export function composerUi(sid: string): ComposerUi {
  let state = states.get(sid);
  if (!state) {
    states.set(sid, {
      status: null,
      cap: null,
      cleared: null,
      tokenCard: null,
      tokenCardHovered: false,
    });
    state = states.get(sid)!;
  }
  return state;
}

/** Speaks once through the composer's `role="status"` region (`95` §2). */
export function announceComposer(sid: string, text: I18nText): void {
  seq += 1;
  composerUi(sid).status = { seq, text };
}

/** States a cap under the tray for 6 s; never a toast (CT-02 AC 7, CT-10 AC 4). */
export function noteCap(sid: string, text: I18nText, now: number = Date.now()): void {
  composerUi(sid).cap = { text, at: now };
  announceComposer(sid, text);
}

/** The New chat or org-switch notice, shown by whichever container renders `sid` (CT-06 AC 5–6). */
export function noteDraftCleared(sid: string, notice: ClearedNotice): void {
  composerUi(sid).cleared = notice;
}

/** Moves a chat's whole staged payload (text, chips, images, time, removed fields) into another, so it never lives in both (S7, S8, V6). */
export function moveDraft(store: Store, from: string, to: string): void {
  const source = store.state.sessions[from]?.composer;
  const target = store.state.sessions[to]?.composer;
  if (!source || !target) return;
  const { text, chips, images, timeOverride, removedPageKeys } = toRaw(source);
  store.stage(to, { text, mode: target.text.trim() ? "append" : "replace" });
  // A choice already made in the target chat wins over the copied one (V6).
  store.setDraft(to, {
    timeOverride: target.timeOverride ?? (timeOverride ? { ...timeOverride } : null),
    removedPageKeys: [...new Set([...target.removedPageKeys, ...removedPageKeys])],
  });
  // What the target refuses at its caps stays in the source chat instead of being lost.
  const keptChips = chips.filter((chip) => !store.addChip(to, { ...toRaw(chip) }).ok);
  const keptImages = images.filter((image) => !store.addImage(to, { ...toRaw(image) }).ok);
  store.setDraft(from, {
    text: "",
    chips: keptChips.map((chip) => ({ ...toRaw(chip) })),
    images: keptImages.map((image) => ({ ...toRaw(image) })),
    timeOverride: null,
    removedPageKeys: [],
  });
}

/** Drops the view state of chats that no longer exist, so the map does not grow per chat forever (S11). */
export function forgetComposerUi(live: ReadonlySet<string>): void {
  for (const sid of [...states.keys()]) if (sid && !live.has(sid)) states.delete(sid);
}

/** Lets a spec start from no notices; never called by app code. */
export function resetComposerUiForTests(): void {
  states.clear();
  seq = 0;
}

export interface ComposerWidth {
  /** The composer's own width in px; 0 until measured. */
  width: Ref<number>;
  narrow: ComputedRef<boolean>;
  tight: ComputedRef<boolean>;
  wide: ComputedRef<boolean>;
  agentIconOnly: ComputedRef<boolean>;
}

/** Follows the composer's own width, since a window or a sidebar is narrow on any screen. */
export function useComposerWidth(root: Ref<HTMLElement | null>): ComposerWidth {
  const width = ref(0);
  const rem = ref(16);
  let observer: ResizeObserver | null = null;

  const atMost = (limit: number) => width.value > 0 && width.value <= limit * rem.value;

  onMounted(() => {
    const target = root.value;
    if (!target || typeof ResizeObserver === "undefined") return;
    rem.value = parseFloat(getComputedStyle(document.documentElement).fontSize) || rem.value;
    observer = new ResizeObserver(() => (width.value = target.getBoundingClientRect().width));
    observer.observe(target);
  });
  onBeforeUnmount(() => observer?.disconnect());

  return {
    width,
    narrow: computed(() => atMost(COMPOSER_NARROW_REM)),
    tight: computed(() => atMost(COMPOSER_TIGHT_REM)),
    wide: computed(() => width.value >= COMPOSER_WIDE_REM * rem.value),
    agentIconOnly: computed(
      () => width.value > 0 && width.value < COMPOSER_AGENT_LABEL_REM * rem.value,
    ),
  };
}
