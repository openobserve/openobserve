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

import { computed, ref, shallowReactive, watch } from "vue";
import {
  MutationObserver,
  useQueryClient,
  type MutationObserverOptions,
} from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AutoResolveSaved } from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  linkedAlerts,
  linkForAlert,
  type AlertAutoResolveNotAttached,
  type LinkedAlerts,
} from "@/utils/autoresolve/alertAutoResolve";
import { savedRefusal } from "@/utils/autoresolve/autoresolveText";

// Outside any one component, so a failed swap outlives steps, tab switches and closing.
const RECOVERIES = shallowReactive(new Map<string, AlertAutoResolveNotAttached>());
// One AutoResolve write per org and alert at a time, seen by every drawer, form and tab on it.
const LOCKS = shallowReactive(new Set<string>());

/** Where an alert's AutoResolve section is: its list, the saved picker, a saved one's form, or
 *  the drawer's box that starts one run on the alert now. */
export type AlertAutoResolveMode = "list" | "pick" | "edit" | "triage";

/** What a write holding an alert's lock reports, so every path keeps its recovery alike. */
export type AlertAutoResolveHeld = {
  /** An AutoResolve is now attached to the alert, so a failed swap's Retry is moot. */
  attached: () => void;
  /** After a swap's refused add, with the old link gone: puts it back, else records the pick. */
  putBack: (
    restore: () => Promise<AutoResolveSaved>,
    pick: AutoResolveSaved,
    refusal: I18nText,
  ) => Promise<AutoResolveSaved | null>;
  /** The org the write began in, where each of its calls goes. */
  org: string;
};

/**
 * Picking, swapping and editing the AutoResolves of one saved alert, and the attach that a
 * swap rolls back when the new link is refused.
 */
export function useAlertAutoResolveAttach(alert: () => { id: string; name: string }) {
  const { t } = useI18nTyped();
  const orgId = useOrgId();

  const mode = ref<AlertAutoResolveMode>("list");
  const swapping = ref<AutoResolveSaved | null>(null);
  const editing = ref<AutoResolveSaved | null>(null);
  const pickRefusal = ref<I18nText | null>(null);
  const keyOf = (alertId: string) => `${orgId.value}/${alertId}`;
  const lock = useAlertAutoResolveLock(() => alert().id);
  const notAttached = computed<AlertAutoResolveNotAttached | null>({
    get: () => RECOVERIES.get(keyOf(alert().id)) ?? null,
    set: (failed) => {
      if (failed) RECOVERIES.set(keyOf(alert().id), failed);
      else RECOVERIES.delete(keyOf(alert().id));
    },
  });
  // A swap or retry is writing: its recovery belongs to this alert, so the person stays on it.
  const busy = ref(false);

  const toList = () => {
    mode.value = "list";
    swapping.value = null;
    editing.value = null;
    pickRefusal.value = null;
  };
  // A picker belongs to the org it opened in, so another org's view starts at the list.
  watch(orgId, toList);
  /** Back to the list on the person's request; ignored while a swap or retry is writing. */
  const leave = () => {
    if (!busy.value) toList();
  };

  // Each opening is a new picker, so a write from an earlier one on the same alert leaves it be.
  let pickerSession = 0;
  const openPicker = (old: AutoResolveSaved | null) => {
    pickerSession += 1;
    pickRefusal.value = null;
    swapping.value = old;
    mode.value = "pick";
  };

  const openEdit = (saved: AutoResolveSaved) => {
    editing.value = saved;
    mode.value = "edit";
  };

  const editingAlerts = computed<LinkedAlerts>(() => {
    if (!editing.value) return { names: [], hidden: 0 };
    const { id, name } = alert();
    const here = linkForAlert(editing.value, id)?.alert_name ?? name;
    const others = linkedAlerts(editing.value, id);
    return { names: [here, ...others.names], hidden: others.hidden };
  });

  /** The title of the pick and edit modes. */
  const title = computed<I18nText>(() => {
    if (mode.value === "edit" && editing.value) {
      return t("alerts.autoresolve.drawer.editTitle", { name: raw(editing.value.name) });
    }
    return swapping.value
      ? t("alerts.autoresolve.drawer.swapTitle", { name: raw(swapping.value.name) })
      : t("alerts.autoresolve.add.useSaved");
  });
  /** The subtitle of the pick and edit modes. */
  const subTitle = computed<I18nText>(() => {
    if (mode.value === "edit") {
      const count = editingAlerts.value.names.length + editingAlerts.value.hidden;
      return t("alerts.autoresolve.drawer.editSubtitle", { count }, count);
    }
    return t("alerts.autoresolve.drawer.forAlert", { alert: raw(alert().name) });
  });

  const attach = useAlertAutoResolveMutation(addAutoResolveSavedTriggerMutation);
  const remove = useAlertAutoResolveMutation(removeAutoResolveSavedTriggerMutation);

  const write = (step: (held: AlertAutoResolveHeld) => Promise<void>) =>
    lock.hold(async (held) => {
      busy.value = true;
      try {
        await step(held);
      } finally {
        busy.value = false;
      }
    });

  const onAttach = (pick: AutoResolveSaved, old: AutoResolveSaved | null) =>
    write((held) => swapIn(pick, old, held));

  const swapIn = async (
    pick: AutoResolveSaved,
    old: AutoResolveSaved | null,
    held: AlertAutoResolveHeld,
  ) => {
    const alertId = alert().id;
    const session = pickerSession;
    // A picker opened later, on this or another alert or org, is not this write's to update.
    const here = () =>
      session === pickerSession && alert().id === alertId && orgId.value === held.org;
    pickRefusal.value = null;
    const oldLink = old ? linkForAlert(old, alertId) : null;
    if (old && oldLink) {
      try {
        await remove.mutateAsync({ org: held.org, v: { id: old.id, triggerId: oldLink.id } });
      } catch (err) {
        if (here()) pickRefusal.value = savedRefusal(err, t);
        return;
      }
    }
    try {
      await attach.mutateAsync({ org: held.org, v: { id: pick.id, alertId, kind: "alert" } });
      held.attached();
    } catch (err) {
      const refusal = savedRefusal(err, t);
      if (old && oldLink) {
        // The old link is already gone: put it back so the alert keeps an AutoResolve.
        const back = { org: held.org, v: { id: old.id, alertId, kind: "alert" as const } };
        const restored = await held.putBack(() => attach.mutateAsync(back), pick, refusal);
        if (!restored) {
          if (here()) toList();
          return;
        }
        // The link came back under a new id, which the next swap has to remove.
        if (swapping.value && here()) swapping.value = restored;
      }
      // Nothing changed for the alert, so the picker says why.
      if (here()) pickRefusal.value = refusal;
      return;
    }
    if (here()) toList();
  };

  const retry = () => {
    const alertId = alert().id;
    const key = keyOf(alertId);
    return write(async (held) => {
      const failed = RECOVERIES.get(key);
      if (!failed) return;
      try {
        await attach.mutateAsync({
          org: held.org,
          v: { id: failed.saved.id, alertId, kind: "alert" },
        });
        held.attached();
      } catch (err) {
        RECOVERIES.set(key, { saved: failed.saved, refusal: savedRefusal(err, t) });
      }
    });
  };

  return {
    mode,
    swapping,
    editing,
    pickRefusal,
    notAttached,
    busy,
    locked: lock.locked,
    editingAlerts,
    title,
    subTitle,
    attach,
    remove,
    toList,
    leave,
    openPicker,
    openEdit,
    onAttach,
    retry,
  };
}

/** One saved alert's AutoResolve write lock; `hold` skips the write while another one holds it. */
export function useAlertAutoResolveLock(alertId: () => string) {
  const orgId = useOrgId();
  const key = () => `${orgId.value}/${alertId()}`;
  const locked = computed(() => LOCKS.has(key()));
  /** Ends the alert's failed-swap Retry, as an attach that lands does. */
  const attached = () => RECOVERIES.delete(key());
  // Released when the write settles, even after its component unmounts, so no lock is left behind.
  const hold = async (write: (held: AlertAutoResolveHeld) => Promise<unknown>) => {
    const heldKey = key();
    const org = orgId.value;
    if (LOCKS.has(heldKey)) return;
    LOCKS.add(heldKey);
    // Any attach that lands for the alert, on any path, ends its failed swap's Retry.
    const attached = () => RECOVERIES.delete(heldKey);
    const putBack: AlertAutoResolveHeld["putBack"] = async (restore, pick, refusal) => {
      const restored = await restore().catch(() => null);
      if (restored) attached();
      else RECOVERIES.set(heldKey, { saved: pick, refusal });
      return restored;
    };
    try {
      await write({ attached, putBack, org });
    } finally {
      LOCKS.delete(heldKey);
    }
  };
  return { locked, hold, attached };
}

/** Each call runs and refreshes in the org it names, not the org shown when it settles. */
export function useAlertAutoResolveMutation<R, V>(
  make: (org: string) => MutationObserverOptions<R, Error, V>,
) {
  const client = useQueryClient();
  const pending = ref(0);
  const mutateAsync = async ({ org, v }: { org: string; v: V }) => {
    const observer = new MutationObserver(client, make(org));
    pending.value += 1;
    try {
      return await observer.mutate(v);
    } finally {
      // Detached, so the settled mutation leaves the cache.
      observer.reset();
      pending.value -= 1;
    }
  };
  return { mutateAsync, isPending: computed(() => pending.value > 0) };
}
