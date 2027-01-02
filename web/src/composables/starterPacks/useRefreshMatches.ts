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

import { computed, onScopeDispose, reactive, ref, toRefs } from "vue";

import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import { runFullCheck } from "./packChecks";
import { forgetFailedFields } from "./packMatchData";
import { ageText } from "./packCopy";
import { packs, packTitle } from "./usePackCatalog";
import type { PackInstallRecord } from "./types";
import {
  matchesKey,
  signedIn,
  useBrowserMatches,
  type BrowserInterrupted,
} from "./useBrowserMatches";
import { useFindMore } from "./useFindMore";
import { useInstallRecords } from "./useInstallRecords";

const MINUTE_MS = 60_000;

interface CheckState {
  running: boolean;
  failed: boolean;
  /** The last check failed because the server refused its reads. */
  refused: boolean;
}

const LOCAL_TIME: Intl.DateTimeFormatOptions = {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

// Kept per org and user, so a header drawn again during a check still shows it running.
const states = new Map<string, CheckState>();

const stateOf = (org: string): CheckState => {
  const key = matchesKey(org, signedIn());
  let state = states.get(key);
  if (!state) {
    state = reactive({ running: false, failed: false, refused: false });
    states.set(key, state);
  }
  return state;
};

/** Forgets how every org's last check ended. */
export const resetRefreshMatches = () => states.clear();

// Same counting as the setup flow's progress: folders are not items, kept items were never made.
const progressOf = (record: PackInstallRecord) => {
  const items = record.items.filter(({ kind }) => kind !== "folder");
  return {
    done: items.filter(({ status }) => status === "created").length,
    total: items.filter(({ status }) => status !== "existing" && status !== "skipped").length,
  };
};

/** Runs the full match check and saves it as this browser's copy, for the popup's Check Again. */
export function useRefreshMatches(org: string) {
  const { t } = useI18nTyped();
  const finder = useFindMore(org);
  const records = useInstallRecords(org);
  const matches = useBrowserMatches(org);
  const state = stateOf(org);
  const nowMs = ref(Date.now());
  const clock = setInterval(() => (nowMs.value = Date.now()), MINUTE_MS);
  onScopeDispose(() => clearInterval(clock));

  const installState = async () => {
    const live = await Promise.all(
      packs().map(async (pack) => ({
        pack,
        rows: await records.list(pack.id, true),
      })),
    );
    const installedPackIds = live
      .filter(({ rows }) => rows.some(({ status }) => status === "complete"))
      .map(({ pack }) => pack.id);
    const interrupted = live.flatMap(({ pack, rows }): BrowserInterrupted[] => {
      const stopped = rows.find(({ status }) => status !== "complete");
      return stopped ? [{ packId: pack.id, label: packTitle(pack), ...progressOf(stopped) }] : [];
    });
    return { installedPackIds, interrupted };
  };

  const run = async (fresh: boolean): Promise<boolean> => {
    try {
      if (fresh) forgetFailedFields(org);
      await finder.check(fresh);
      const result = finder.result.value;
      if (finder.state.value !== "ready" || !result) throw new Error("check failed");
      const { installedPackIds, interrupted } = await installState();
      matches.saveFull(result, installedPackIds, interrupted);
      nowMs.value = Date.now();
      Object.assign(state, { failed: false, refused: false });
      return true;
    } catch {
      // The last good result stays, and the popup says the check failed.
      Object.assign(state, { failed: true, refused: finder.state.value === "refused" });
      return false;
    } finally {
      state.running = false;
    }
  };

  /** `fresh` re-reads the stream lists the page holds; a check already running is joined instead. */
  const refresh = (fresh = false): Promise<boolean> => {
    state.running = true;
    return runFullCheck(org, () => run(fresh));
  };

  const checkedAt = computed(() => matches.copy.value?.checkedAt ?? null);

  const checkedLabel = computed((): I18nText | null => {
    if (checkedAt.value === null) return null;
    const when = ageText(t, nowMs.value - checkedAt.value);
    return t("starterPacks.matchCheck.checked", { when });
  });

  const checkedTip = computed((): I18nText | null =>
    checkedAt.value === null
      ? null
      : t("starterPacks.matchCheck.checkedAt", {
          time: raw(new Date(checkedAt.value).toLocaleString(undefined, LOCAL_TIME)),
        }),
  );

  return { ...toRefs(state), refresh, checkedLabel, checkedTip };
}
