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
import { useMutation, useQuery } from "@tanstack/vue-query";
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

/** The alert the Destinations field picks AutoResolves for, as the form holds it now. */
export interface AlertAutoResolvePickTarget {
  /** Empty for an alert that is not saved yet. */
  id: string;
  createsIncident: boolean;
  /** The form's alert type; only "false" is a scheduled alert. */
  isRealTime: string | boolean;
}

/** One AutoResolve the Destinations field offers. */
export interface AlertAutoResolveOption {
  label: I18nText;
  value: string;
}

/**
 * The AutoResolves picked in an alert's Destinations field: a pending diff over the links the
 * saved list holds, written by `apply` once the alert itself is saved.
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
    offered.value.map((saved) => ({ label: raw(saved.name), value: saved.id })),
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

  const attach = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));
  const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));

  const nameOf = (id: string) =>
    raw(offered.value.find((saved) => saved.id === id)?.name ?? linked.value.get(id)?.name ?? id);
  const refused = (title: I18nText, err: unknown) =>
    toast({ variant: "error", title, message: savedRefusal(err, t), timeout: 0 });

  /** Writes the picks for the saved alert; each refusal is told in its own toast. */
  const apply = async (alertId: string) => {
    const chosen = selected.value;
    const unlinks = [...linked.value.values()].flatMap((saved) => {
      const link = chosen.includes(saved.id) ? null : firingLink(saved, alertId);
      return link ? [{ id: saved.id, triggerId: link.id }] : [];
    });
    const links = chosen.filter((id) => !linked.value.has(id));
    added.value = [];
    removed.value = [];
    const link = async (id: string) => {
      try {
        await attach.mutateAsync({ id, alertId, kind: "alert" });
        return true;
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notAttached", { name: nameOf(id) }), err);
        return false;
      }
    };
    // Removals first, so a replaced AutoResolve frees the alert's one incident run.
    const unlinked: string[] = [];
    for (const unlink of unlinks) {
      try {
        await remove.mutateAsync(unlink);
        unlinked.push(unlink.id);
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notRemoved", { name: nameOf(unlink.id) }), err);
      }
    }
    let allLinked = true;
    for (const id of links) allLinked = (await link(id)) && allLinked;
    // As the section's swap does: a refused replacement puts back the one it replaced.
    if (!allLinked && alert().createsIncident) {
      for (const id of unlinked) await link(id);
    }
  };

  return reactive({ shown, options, selected, pick, apply });
}

export type AlertAutoResolvePicks = ReturnType<typeof useAlertAutoResolvePicks>;
