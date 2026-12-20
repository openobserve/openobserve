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

import { computed, reactive, ref } from "vue";
import { MutationObserver, useQuery, useQueryClient } from "@tanstack/vue-query";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useAlertListAutoResolve } from "@/components/alerts/useAlertListAutoResolve";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AutoResolveSaved } from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { attachableSaved, firingLink } from "@/utils/autoresolve/alertAutoResolve";
import { savedRefusal } from "@/utils/autoresolve/autoresolveText";
import { AUTORESOLVES_PATH, type AlertFieldChange } from "@/utils/alerts/alertFormDiff";

/** The alert the Destinations field picks AutoResolves for, as the form holds it now. */
export interface AlertAutoResolvePickTarget {
  /** Empty for an alert that is not saved yet. */
  id: string;
  createsIncident: boolean;
  /** The form's alert type; only "false" is a scheduled alert. */
  isRealTime: string | boolean;
}

/** The picks not written yet, by AutoResolve id. */
export interface AlertAutoResolvePending {
  added: string[];
  removed: string[];
}

/** One AutoResolve the Destinations field offers. */
export interface AlertAutoResolveOption {
  label: I18nText;
  value: string;
  /** The saved AutoResolve's goal, the row's second line. */
  detail?: I18nText;
}

/**
 * The AutoResolves picked in an alert's Destinations field: a pending diff over the links the
 * saved list holds; `unlinkDropped` writes removals before the alert save, `apply` links after.
 */
export function useAlertAutoResolvePicks(alert: () => AlertAutoResolvePickTarget) {
  const { t } = useI18nTyped();
  const orgId = useOrgId();

  // The same gate as the form's AutoResolve section: AutoResolve on, and a scheduled alert.
  const autoResolve = useAlertListAutoResolve(() => false, { value: raw("") });
  const shown = computed(() => autoResolve.shown && String(alert().isRealTime) === "false");

  const summary = useQuery(() =>
    Object.assign(autoresolveSummaryQuery(orgId.value), {
      enabled: shown.value && !!orgId.value,
    }),
  );

  const linked = computed(() => {
    const id = alert().id;
    if (!shown.value || !id) return new Map<string, AutoResolveSaved>();
    return new Map(
      autoResolve
        .savedFor(id)
        .filter((saved) => firingLink(saved, id))
        .map((saved) => [saved.id, saved]),
    );
  });

  // Linked ones stay listed so they can be removed; the rest follow the picker's attach rule.
  const offered = computed<AutoResolveSaved[]>(() => {
    if (!shown.value) return [];
    const all = autoResolve.listed;
    const attachable = attachableSaved(all, summary.data.value, alert().id);
    return all.filter((saved) => linked.value.has(saved.id) || attachable.includes(saved));
  });
  const options = computed<AlertAutoResolveOption[]>(() =>
    offered.value.map((saved) => ({
      label: raw(saved.name),
      value: saved.id,
      detail: saved.goal ? raw(saved.goal) : undefined,
    })),
  );

  // An alert that opens incidents runs one AutoResolve per incident, so a new pick replaces the rest.
  const onePerIncident = (ids: string[], latest: string | undefined) =>
    alert().createsIncident && latest ? [latest] : ids;

  const added = ref<string[]>([]);
  const removed = ref<string[]>([]);
  const selected = computed<string[]>(() => {
    if (!shown.value) return [];
    const kept = [...linked.value.keys()].filter((id) => !removed.value.includes(id));
    const pending = added.value.filter((id) => !linked.value.has(id));
    return onePerIncident([...kept, ...pending], pending[pending.length - 1]);
  });

  const pick = (ids: readonly string[]) => {
    const fresh = ids.filter((id) => !selected.value.includes(id));
    const next = onePerIncident([...ids], fresh[fresh.length - 1]);
    added.value = next.filter((id) => !linked.value.has(id));
    removed.value = [...linked.value.keys()].filter((id) => !next.includes(id));
  };

  const pending = computed<AlertAutoResolvePending>(() => ({
    added: selected.value.filter((id) => !linked.value.has(id)),
    removed: [...linked.value.keys()].filter((id) => !selected.value.includes(id)),
  }));
  const changed = computed(() => pending.value.added.length + pending.value.removed.length > 0);
  const restore = (next: AlertAutoResolvePending) => {
    added.value = [...next.added];
    removed.value = [...next.removed];
  };
  const discard = () => restore({ added: [], removed: [] });

  const queryClient = useQueryClient();

  const nameOf = (id: string) =>
    raw(offered.value.find((saved) => saved.id === id)?.name ?? linked.value.get(id)?.name ?? id);
  /** The picks as one line of the form's unsaved changes, or null while nothing is pending. */
  const change = computed<AlertFieldChange | null>(() =>
    changed.value
      ? {
          path: AUTORESOLVES_PATH,
          before: [...linked.value.keys()].map(nameOf),
          after: selected.value.map(nameOf),
        }
      : null,
  );
  const refused = (title: I18nText, err: unknown) =>
    toast({ variant: "error", title, message: savedRefusal(err, t), timeout: 0 });

  // Never rejects: a refusal is toasted, and the alert save around it carries on.
  const guarded = async <T>(write: () => Promise<T>, fallback: T, title: () => I18nText) => {
    try {
      return await write();
    } catch (err) {
      console.error("AutoResolve picks were not applied", err);
      refused(title(), err);
      return fallback;
    }
  };
  const namesOf = (ids: readonly string[], alertId: string) =>
    raw(ids.map((id) => String(nameOf(id))).join(", ") || alertId);

  const observers = (org: string) => ({
    // Observers, not useMutation: the org is the save's, which can differ from the live one.
    attach: new MutationObserver(queryClient, addAutoResolveSavedTriggerMutation(org)),
    remove: new MutationObserver(queryClient, removeAutoResolveSavedTriggerMutation(org)),
  });

  /**
   * Unlinks the dropped picks; runs before the alert save, since the server refuses an incident
   * alert that still holds two. Resolves to the ids it unlinked.
   */
  const unlinkDropped = (alertId: string, org: string) => {
    const dropped = [...linked.value.keys()].filter((id) => !selected.value.includes(id));
    return guarded(
      () => writeUnlinks(alertId, org),
      [] as string[],
      () => t("alerts.autoresolve.destinations.notRemoved", { name: namesOf(dropped, alertId) }),
    );
  };

  /** Links the new picks once the alert is saved; `unlinked` is what `unlinkDropped` returned. */
  const apply = (alertId: string, org: string, unlinked: readonly string[] = []) => {
    const names = namesOf(selected.value, alertId);
    return guarded(
      () => writeLinks(alertId, org, unlinked),
      undefined,
      () => t("alerts.autoresolve.destinations.notAttached", { name: names }),
    );
  };

  const writeUnlinks = async (alertId: string, org: string) => {
    const { remove } = observers(org);
    const chosen = selected.value;
    const unlinks = [...linked.value.values()].flatMap((saved) => {
      const link = chosen.includes(saved.id) ? null : firingLink(saved, alertId);
      return link ? [{ id: saved.id, triggerId: link.id }] : [];
    });
    const unlinked: string[] = [];
    for (const unlink of unlinks) {
      try {
        await remove.mutate(unlink);
        unlinked.push(unlink.id);
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notRemoved", { name: nameOf(unlink.id) }), err);
      }
    }
    // A refused unlink stays picked for removal, so the next save tries it again.
    removed.value = removed.value.filter((id) => !unlinked.includes(id));
    return unlinked;
  };

  const writeLinks = async (alertId: string, org: string, unlinked: readonly string[]) => {
    const { attach } = observers(org);
    const links = selected.value.filter((id) => !linked.value.has(id));
    added.value = [];
    const link = async (id: string) => {
      try {
        await attach.mutate({ id, alertId, kind: "alert" });
        return true;
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notAttached", { name: nameOf(id) }), err);
        return false;
      }
    };
    let allLinked = true;
    for (const id of links) allLinked = (await link(id)) && allLinked;
    // As the section's swap does: a refused replacement puts back the one it replaced.
    if (!allLinked && alert().createsIncident) {
      for (const id of unlinked) await link(id);
    }
  };

  return reactive({
    shown,
    options,
    selected,
    pending,
    changed,
    change,
    pick,
    restore,
    discard,
    unlinkDropped,
    apply,
  });
}

export type AlertAutoResolvePicks = ReturnType<typeof useAlertAutoResolvePicks>;
