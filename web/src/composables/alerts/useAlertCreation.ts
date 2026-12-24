// Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * The launcher every "create an alert from here" entry point goes through.
 *
 * A surface supplies a pure adapter that returns an AlertPrefill; this
 * normalizes it (enforcing the contract's invariants), stashes it, and routes to
 * the alert form. Surfaces never touch the router, the storage key, or the
 * query-param shape.
 */

import { ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import type { AlertBuildOptions, AlertPrefill } from "@/ts/interfaces/alertPrefill";
import { isPrefillBlocked, normalizePrefill } from "@/utils/alerts/alertPrefill";
import { getAlertSource } from "@/utils/alerts/alertSourceRegistry";
import { writeAlertPrefill } from "@/utils/alerts/alertPrefillStorage";
import { featureState } from "@/utils/featureGate";

export interface OpenAlertCreationOptions {
  /** Folder the alert lands in. Defaults to the org's default folder. */
  folder?: string;
}

export interface AlertCreationDialogState {
  open: boolean;
  prefill: AlertPrefill;
  options: OpenAlertCreationOptions;
  /**
   * The surface's builder, retained so the dialog can re-parameterise the
   * prefill (e.g. switching pattern mode) by asking the SOURCE to rebuild
   * rather than editing SQL itself. Kept out of the persisted payload — only
   * the resulting prefill is stored.
   */
  build?: (options?: AlertBuildOptions) => AlertPrefill;
}

/**
 * Module-level singleton, rendered by CreateAlertDialogProvider at the app root
 * — deliberately NOT owned by CreateAlertAction.
 *
 * Most entry points are dropdown items, and reka-ui unmounts a dropdown's
 * content the moment an item is selected. A dialog rendered inside the action
 * therefore died in the same tick it was born: the user saw it flash open and
 * vanish. Hoisting the state out of the trigger's subtree means the dialog
 * outlives whatever opened it.
 *
 * Same shape as useConfirmDialog — only one alert-creation dialog at a time.
 */
const dialogState = ref<AlertCreationDialogState | null>(null);

export const alertCreationDialog = dialogState;

/** Ask for the confirm dialog. Safe to call from a control that is about to unmount. */
export const requestAlertCreation = (
  prefill: AlertPrefill,
  options: OpenAlertCreationOptions = {},
  build?: (options?: AlertBuildOptions) => AlertPrefill,
): void => {
  dialogState.value = { open: true, prefill: normalizePrefill(prefill), options, build };
};

/**
 * Re-run the source's builder with new options and swap the result in. Used when
 * the dialog offers a choice only the source can act on — folding patterns into
 * the query, say — so the dialog never has to understand the query itself.
 */
export const rebuildAlertPrefill = (buildOptions: AlertBuildOptions): void => {
  const current = dialogState.value;
  if (!current?.build) return;

  dialogState.value = {
    ...current,
    prefill: normalizePrefill(current.build(buildOptions)),
  };
};

export const closeAlertCreationDialog = (): void => {
  dialogState.value = null;
};

/** Bumped when a prefill lands on the add-alert route already open, whose form does not remount on its own. */
export const formPrefillRevision = ref(0);

let draftKeptOnArrival = false;

/** True once after Keep draft on the list-hosted form, so the fresh add-alert view skips the restore dialog. */
export const consumeDraftKeptOnArrival = (): boolean => {
  const kept = draftKeptOnArrival;
  draftKeptOnArrival = false;
  return kept;
};

const NEW_FORM_ROUTES = ["addAlert", "addAnomalyDetection"];
const FORM_ROUTES = [...NEW_FORM_ROUTES, "editAlert", "editAnomalyDetection"];

export interface UseAlertCreationDeps {
  /** Supplied by callers outside a setup() context, which cannot call useRouter/useStore. */
  router?: any;
  store?: any;
}

export const useAlertCreation = (deps: UseAlertCreationDeps = {}) => {
  const router = deps.router ?? useRouter();
  const store = deps.store ?? useStore();

  /**
   * Normalize + persist + navigate. Returns false without navigating when the
   * prefill carries a blocking warning — the caller (CreateAlertAction) has
   * already shown the user why, and taking them to a form that cannot work
   * would be worse than staying put.
   */
  const openAlertCreation = (
    prefill: AlertPrefill,
    opts: OpenAlertCreationOptions = {},
  ): boolean => {
    // Reads the store directly: deps callers run outside setup, where useLicenseLock cannot.
    if (featureState(store?.state.zoConfig?.features, "alerts") === "locked") return false;

    const normalized = normalizePrefill(prefill);

    if (isPrefillBlocked(normalized)) return false;

    const returnTo: unknown = router.currentRoute?.value?.fullPath;
    writeAlertPrefill(
      getAlertSource(normalized.source).returnsToSource && typeof returnTo === "string"
        ? { ...normalized, returnTo }
        : normalized,
    );

    // Every one of these renders AddAlertView, so the form is reused rather than remounted.
    const onOpenForm = FORM_ROUTES.includes(router.currentRoute?.value?.name);
    const current = router.currentRoute?.value;
    const onListForm = current?.name === "alertList" && current?.query?.action === "add";
    draftKeptOnArrival = onListForm;
    // The open new-alert form is refilled in place, so its old entry would be a Back that changes only the address.
    const navigate = NEW_FORM_ROUTES.includes(current?.name) ? router.replace : router.push;
    const navigation = navigate({
      name: "addAlert",
      query: {
        org_identifier: store.state.selectedOrganization.identifier,
        folder: opts.folder ?? "default",
        // Small, shareable, inert on its own — the payload rides sessionStorage.
        prefill: normalized.source,
      },
    });
    // Stay resolves with a failure (or rejects), and the form stays where it is.
    if (onListForm) {
      void Promise.resolve(navigation).then(
        (failure) => {
          if (failure) draftKeptOnArrival = false;
        },
        () => {
          draftKeptOnArrival = false;
        },
      );
    }
    if (onOpenForm) void Promise.resolve(navigation).then(() => (formPrefillRevision.value += 1));

    return true;
  };

  return { openAlertCreation };
};
