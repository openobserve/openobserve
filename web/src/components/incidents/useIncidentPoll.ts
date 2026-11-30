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

import { computed, onMounted, onUnmounted, ref } from "vue";
import type { TranslateFn } from "@/types/i18n";

export const RECOVERY_CHECKS_POLL_MS = 30_000;
export const BRIEF_POLL_MS = 60_000;

export function formatIncidentElapsed(ms: number, t: TranslateFn) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (!hours) return t("alerts.incidents.v2.minutes", { minutes });
  const remainder = minutes % 60;
  return remainder
    ? t("alerts.incidents.v2.hoursMinutes", { hours, minutes: remainder })
    : t("alerts.incidents.v2.hours", { hours });
}

export function formatIncidentStaleness(ms: number, t: TranslateFn) {
  return t("alerts.incidents.v2.minutes", { minutes: Math.max(1, Math.floor(ms / 60_000)) });
}

type PollReason = "visible" | "scheduled" | "retry";

export function useIncidentPoll(
  interval: number,
  read: (reason: PollReason) => Promise<unknown>,
  { enabled = true, cancel }: { enabled?: boolean; cancel?: () => Promise<unknown> } = {},
) {
  const startedAt = Date.now();
  const updatedAt = ref<number>();
  const misses = ref(0);
  let activeRequest: symbol | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextTickAt = startedAt + interval;
  let stopped = false;

  const staleSince = computed(() =>
    misses.value >= 2 ? (updatedAt.value ?? startedAt) : undefined,
  );

  async function poll(reason: PollReason) {
    if (!enabled || document.hidden || stopped) return;
    const replace = reason === "retry" ? cancel : undefined;
    if (activeRequest && !replace) {
      if (reason === "scheduled") {
        const age = Date.now() - (updatedAt.value ?? startedAt);
        misses.value = age >= 2 * interval ? Math.max(2, misses.value) : misses.value + 1;
      }
      return;
    }
    const request = Symbol();
    activeRequest = request;
    try {
      if (replace) await replace();
      if (stopped || activeRequest !== request || document.hidden) return;
      await read(reason);
      if (stopped || activeRequest !== request) return;
      updatedAt.value = Date.now();
      misses.value = 0;
    } catch {
      if (reason === "scheduled" && !stopped && activeRequest === request) misses.value++;
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (document.hidden) return;
    timer = setTimeout(
      () => {
        const now = Date.now();
        if (now - nextTickAt >= interval && now - (updatedAt.value ?? startedAt) >= 2 * interval) {
          misses.value = Math.max(2, misses.value);
        }
        nextTickAt = now + interval;
        void poll("scheduled");
        schedule();
      },
      Math.max(0, nextTickAt - Date.now()),
    );
  }

  function visibilityChanged() {
    clearTimeout(timer);
    if (document.hidden) return;
    const now = Date.now();
    if (now - (updatedAt.value ?? startedAt) >= 2 * interval) {
      misses.value = Math.max(2, misses.value);
    }
    nextTickAt = now + interval;
    void poll("visible");
    schedule();
  }

  onMounted(() => {
    if (!enabled) return;
    document.addEventListener("visibilitychange", visibilityChanged);
    void poll("visible");
    schedule();
  });

  onUnmounted(() => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibilityChanged);
  });

  return { refresh: () => poll("retry"), staleSince, updatedAt };
}
