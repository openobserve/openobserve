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

import { settingCategoryQuery, type CategorySettings } from "@/services/settings.queries";
import { queryClient } from "@/composables/query/queryClient";
import { fetchInto } from "@/composables/query/fetchInto";
import { ref, type Ref } from "vue";
import settings from "@/services/settings";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

export interface HomeDashboard {
  dashboardId: string;
  folderId: string;
  label: I18nText;
}

type SaveOptions = Parameters<typeof settings.setOrgSetting>[5];

/** The org's ui settings right after a change: what a change queued behind it builds on. */
interface SavedChange {
  org: string;
  stored: CategorySettings;
}

/** One org's pin changes: a read that overlapped a change of its org may predate that change's save. */
interface PinActivity {
  /** Bumped when a change starts and when it settles. */
  writes: number;
  inFlight: number;
}

class PinLimitReached extends Error {}

// Older bundles write one object to the legacy key, so the list has its own key and the legacy one is only read.
const SETTING_KEY = "home_dashboards";
const LEGACY_SETTING_KEY = "home_dashboard";
const SETTING_CATEGORY = "ui";
const MAX_HOME_DASHBOARDS = 10;
// Upkeep the user did not ask for, so a refused write must not reach the access boundary.
const QUIET: SaveOptions = { silentForbidden: true };

// Module-level shared reactive state — one source for all consumers.
const homeDashboards: Ref<HomeDashboard[]> = ref([]);
const isLoading = ref(false);
// The pin is per org but this state is shared, so loads are keyed to the org they were started for.
const currentOrg = ref("");
const loadedOrg = ref("");
// Per org, so a save still running for the org just left never holds back the next org's read.
const pinActivity = new Map<string, PinActivity>();
// Each change rewrites the whole list, so changes run one at a time.
let lastChange: Promise<SavedChange | null> = Promise.resolve(null);
// Pins of deleted dashboards that this user could not unpin; this session keeps them off screen.
const goneDashboards = new Set<string>();

const isPin = (value: unknown): value is HomeDashboard =>
  typeof value === "object" && value !== null && !!(value as HomeDashboard).dashboardId;

const toPins = (value: unknown): HomeDashboard[] => {
  const pins = (Array.isArray(value) ? value : [value]).filter(isPin);
  return pins.filter((p, i) => pins.findIndex((q) => q.dashboardId === p.dashboardId) === i);
};

// Once the list exists it wins, even empty; before that, an older version's single pin is a one-pin list.
const pinsIn = (stored: CategorySettings | undefined): HomeDashboard[] =>
  toPins((stored?.[SETTING_KEY] ?? stored?.[LEGACY_SETTING_KEY])?.setting_value);

const shown = (pins: HomeDashboard[]) => pins.filter((p) => !goneDashboards.has(p.dashboardId));

const pinsQuery = (org: string) => settingCategoryQuery(org, SETTING_CATEGORY);

const activityOf = (org: string): PinActivity => {
  const known = pinActivity.get(org);
  if (known) return known;
  const fresh = { writes: 0, inFlight: 0 };
  pinActivity.set(org, fresh);
  return fresh;
};

const without = (pins: HomeDashboard[], ids: string[]) =>
  pins.filter((p) => !ids.includes(p.dashboardId));

function notePinWrite(org: string): void {
  activityOf(org).writes++;
  void queryClient.cancelQueries({ queryKey: pinsQuery(org).queryKey, exact: true });
}

// Unlike the cached read, a 403 throws here: a change must never save over a list it could not read.
async function readStored(org: string): Promise<CategorySettings> {
  return (await settings.listSettings(org, undefined, SETTING_CATEGORY)).data ?? {};
}

/**
 * Shows `change` at once, then saves it on a fresh read, or on the list the change queued ahead of it saved.
 * [weak: a failed save leaves `change` on screen; the caller undoes its own part]
 */
function changePins(
  org: string,
  change: (pins: HomeDashboard[]) => HomeDashboard[],
  options?: SaveOptions,
): Promise<void> {
  const onScreen = change(homeDashboards.value);
  const activity = activityOf(org);
  const queued = activity.inFlight > 0;
  activity.inFlight++;
  notePinWrite(org);
  homeDashboards.value = onScreen;
  const save = lastChange.then(async (previous): Promise<SavedChange> => {
    // A read can still miss the write queued ahead (a lagging replica), so a queued change builds on what it saved.
    const stored = queued && previous?.org === org ? previous.stored : await readStored(org);
    const pins = pinsIn(stored);
    const next = change(pins);
    if (JSON.stringify(next) === JSON.stringify(pins)) return { org, stored };
    await settings.setOrgSetting(org, SETTING_KEY, next, SETTING_CATEGORY, undefined, options);
    return { org, stored: { ...stored, [SETTING_KEY]: { setting_value: next } } };
  });
  lastChange = save.catch(() => null);
  return save
    .finally(() => {
      activity.inFlight--;
      notePinWrite(org);
    })
    .then(({ stored }) => {
      queryClient.setQueryData(pinsQuery(org).queryKey, stored);
      if (org === currentOrg.value && !activity.inFlight)
        homeDashboards.value = shown(pinsIn(stored));
    });
}

export function useHomeDashboard(t: TranslateFn) {
  const isHome = (dashboardId: string) =>
    homeDashboards.value.some((p) => p.dashboardId === dashboardId);

  const isLoadedFor = (org: string | undefined) => !!org && loadedOrg.value === org;

  /** Cached read — see useFavoriteDashboards.load for the same rationale. */
  const load = async (org: string, force = false) => {
    if (!org) return;
    if (org !== currentOrg.value) {
      if (currentOrg.value) homeDashboards.value = [];
      currentOrg.value = org;
      loadedOrg.value = "";
    }
    const activity = activityOf(org);
    const writesAtStart = activity.writes;
    const apply = (val: CategorySettings) => {
      if (org !== currentOrg.value || activity.writes !== writesAtStart || activity.inFlight)
        return;
      homeDashboards.value = shown(pinsIn(val));
      loadedOrg.value = org;
    };
    try {
      if (force) {
        isLoading.value = true;
        const options = pinsQuery(org);
        await queryClient.invalidateQueries({
          queryKey: options.queryKey,
          exact: true,
          refetchType: "none",
        });
        apply(await queryClient.fetchQuery(options));
        return;
      }
      // Stale-while-revalidate: the pinned dashboards stay put while the
      // setting revalidates, so the home button never flickers back to empty.
      await fetchInto(pinsQuery(org), { apply, loading: isLoading });
    } catch {
      // A failed read is transient and must not drop the pins on screen.
    } finally {
      if (org === currentOrg.value) {
        isLoading.value = false;
        loadedOrg.value = org;
      }
    }
  };

  // `fallback` is the already-translated "couldn't do X" line for the caller's
  // action — passed in rather than composed here, so each action keeps its own key.
  const errMessage = (e: any, fallback: I18nText) =>
    e?.response?.status === 403 ? t("dashboard.noPermissionHomeDashboard") : fallback;

  const pinHomeDashboard = async (org: string, d: HomeDashboard) => {
    if (!org || isHome(d.dashboardId)) return;
    // The limit holds for the list that is saved, which another admin may have filled since this tab read it.
    const add = (pins: HomeDashboard[]) => {
      if (pins.some((p) => p.dashboardId === d.dashboardId)) return pins;
      if (pins.length >= MAX_HOME_DASHBOARDS) throw new PinLimitReached();
      return [...pins, d];
    };
    goneDashboards.delete(d.dashboardId);
    try {
      await changePins(org, add);
      analytics.track("home_dashboard_pinned");
    } catch (e: any) {
      homeDashboards.value = without(homeDashboards.value, [d.dashboardId]);
      toast({
        variant: "error",
        message:
          e instanceof PinLimitReached
            ? t("dashboard.homePinLimitReached", { count: MAX_HOME_DASHBOARDS })
            : errMessage(e, t("dashboard.homeDashboardSetFailed")),
      });
    }
  };

  const unpinHomeDashboard = async (org: string, dashboardId: string) => {
    const index = homeDashboards.value.findIndex((p) => p.dashboardId === dashboardId);
    if (!org || index === -1) return;
    const removed = homeDashboards.value[index];
    try {
      await changePins(org, (pins) => without(pins, [dashboardId]));
    } catch (e: any) {
      if (!isHome(dashboardId)) {
        const pins = [...homeDashboards.value];
        pins.splice(index, 0, removed);
        homeDashboards.value = pins;
      }
      toast({
        variant: "error",
        message: errMessage(e, t("dashboard.homeDashboardRemoveFailed")),
      });
    }
  };

  // The server keeps only the legacy single pin in step with deletes and moves, so the list is kept here.
  const forgetHomeDashboards = async (org: string, dashboardIds: string[]) => {
    if (!org || !dashboardIds.length) return;
    await changePins(org, (pins) => without(pins, dashboardIds), QUIET).catch(() => {
      dashboardIds.forEach((id) => goneDashboards.add(id));
    });
  };

  const moveHomeDashboards = async (org: string, dashboardIds: string[], folderId: string) => {
    if (!org || !folderId || !dashboardIds.length) return;
    const retarget = (pins: HomeDashboard[]) =>
      pins.map((p) => (dashboardIds.includes(p.dashboardId) ? { ...p, folderId } : p));
    await changePins(org, retarget, QUIET).catch(() => {
      // Best-effort like the label sync; the pins on screen keep the new folder even unsaved.
    });
  };

  // A renamed dashboard's live title replaces the stored label, and is saved so
  // the next load() does not bring the old one back.
  const updateLabel = (org: string, dashboardId: string, label: string) => {
    const pin = homeDashboards.value.find((p) => p.dashboardId === dashboardId);
    if (!org || !pin || pin.label === label) return;
    const relabel = (pins: HomeDashboard[]) =>
      pins.map((p) => (p.dashboardId === dashboardId ? { ...p, label: raw(label) } : p));
    changePins(org, relabel, QUIET).catch(() => {
      /* label persist is best-effort; the ref already shows the fresh label */
    });
  };

  return {
    homeDashboards,
    isLoading,
    isHome,
    isLoadedFor,
    load,
    pinHomeDashboard,
    unpinHomeDashboard,
    forgetHomeDashboards,
    moveHomeDashboards,
    updateLabel,
  };
}
