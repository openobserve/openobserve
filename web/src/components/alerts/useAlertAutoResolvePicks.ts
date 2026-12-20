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

import { computed, reactive, ref, watch } from "vue";
import { MutationObserver, useQuery, useQueryClient } from "@tanstack/vue-query";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useAlertListAutoResolve } from "@/components/alerts/useAlertListAutoResolve";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AutoResolveSaved } from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSavedQuietListQuery,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import { autoresolveKeys } from "@/services/autoresolve.querykeys";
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

export interface AlertAutoResolvePending {
  added: string[];
  removed: string[];
  /** The removed ones a one-per-incident replacement took out, not the person. */
  displaced?: string[];
}

export interface AlertAutoResolveOption {
  label: I18nText;
  value: string;
  /** The saved AutoResolve's goal, the row's second line. */
  detail?: I18nText;
}

/** What one save writes, fixed before the alert save so a pick changed meanwhile stays pending. */
export interface AlertAutoResolvePlan {
  readonly unlinks: readonly { readonly id: string; readonly triggerId: string }[];
  readonly links: readonly string[];
  readonly displaced: readonly string[];
  readonly createsIncident: boolean;
  /** The unlinks already written before the alert save. */
  readonly unlinked: readonly string[];
}

const EMPTY_PLAN: AlertAutoResolvePlan = Object.freeze({
  unlinks: [],
  links: [],
  displaced: [],
  createsIncident: false,
  unlinked: [],
});

/** The AutoResolves picked in an alert's Destinations field, as a pending diff over its links. */
export function useAlertAutoResolvePicks(alert: () => AlertAutoResolvePickTarget) {
  const { t } = useI18nTyped();
  const orgId = useOrgId();

  // The same gate as the form's AutoResolve section: AutoResolve on, and a scheduled alert.
  const autoResolve = useAlertListAutoResolve(() => false, { value: raw("") });
  const scheduled = (target: Pick<AlertAutoResolvePickTarget, "isRealTime">) =>
    String(target.isRealTime) === "false";
  const shown = computed(() => autoResolve.shown && scheduled(alert()));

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
  // The server lets an incident alert run one AutoResolve; a paused link does not count.
  const runners = () =>
    [...linked.value.values()]
      .filter((saved) => firingLink(saved, alert().id)?.enabled)
      .map((saved) => saved.id);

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

  const added = ref<string[]>([]);
  const removed = ref<string[]>([]);
  const displaced = ref<string[]>([]);
  const selected = computed<string[]>(() => {
    if (!shown.value) return [];
    const kept = [...linked.value.keys()].filter((id) => !removed.value.includes(id));
    return [...kept, ...added.value.filter((id) => !linked.value.has(id))];
  });

  const replaceRunners = (latest: string, keep: (id: string) => boolean) => {
    const out = runners().filter((id) => id !== latest && keep(id));
    added.value = linked.value.has(latest) ? [] : [latest];
    removed.value = [...removed.value, ...out];
    displaced.value = [...displaced.value, ...out];
  };

  const pick = (ids: readonly string[]) => {
    const fresh = ids.filter((id) => !selected.value.includes(id));
    const dropped = [...linked.value.keys()].filter((id) => !ids.includes(id));
    added.value = ids.filter((id) => !linked.value.has(id));
    removed.value = [
      ...removed.value.filter((id) => !ids.includes(id) && !dropped.includes(id)),
      ...dropped,
    ];
    displaced.value = displaced.value.filter((id) => removed.value.includes(id));
    const latest = fresh[fresh.length - 1];
    if (alert().createsIncident && latest) replaceRunners(latest, (id) => ids.includes(id));
  };

  watch(
    () => alert().createsIncident,
    (on) => {
      const latest = added.value.filter((id) => !linked.value.has(id)).at(-1);
      if (on && latest) replaceRunners(latest, (id) => !removed.value.includes(id));
    },
    // Before a draft restore that sets the type and its picks together, so the restore wins.
    { flush: "sync" },
  );

  const pending = computed<AlertAutoResolvePending>(() => ({
    added: [...added.value],
    removed: [...removed.value],
    displaced: [...displaced.value],
  }));
  // Until the list loads, a restored pick cannot be checked against the links, so it counts.
  const changed = computed(() => {
    if (!autoResolve.enabled || autoResolve.refused || !scheduled(alert())) return false;
    if (!autoResolve.loaded) return added.value.length + removed.value.length > 0;
    return (
      added.value.some((id) => !linked.value.has(id)) ||
      removed.value.some((id) => linked.value.has(id))
    );
  });
  const restore = (next: AlertAutoResolvePending) => {
    added.value = [...next.added];
    removed.value = [...next.removed];
    displaced.value = (next.displaced ?? []).filter((id) => next.removed.includes(id));
  };
  const discard = () => restore({ added: [], removed: [] });

  const queryClient = useQueryClient();

  const nameOf = (id: string) =>
    raw(offered.value.find((saved) => saved.id === id)?.name ?? linked.value.get(id)?.name ?? id);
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
  const namesOf = (ids: readonly string[]) => raw(ids.map((id) => String(nameOf(id))).join(", "));

  const observers = (org: string) => ({
    // Observers, not useMutation: the org is the save's, which can differ from the live one.
    attach: new MutationObserver(queryClient, addAutoResolveSavedTriggerMutation(org)),
    remove: new MutationObserver(queryClient, removeAutoResolveSavedTriggerMutation(org)),
  });

  const writeUnlinks = async (unlinks: AlertAutoResolvePlan["unlinks"], org: string) => {
    const { remove } = observers(org);
    const done: string[] = [];
    for (const unlink of unlinks) {
      try {
        await remove.mutate(unlink);
        done.push(unlink.id);
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notRemoved", { name: nameOf(unlink.id) }), err);
      }
    }
    return done;
  };

  const writeLinks = async (ids: readonly string[], alertId: string, org: string) => {
    const { attach } = observers(org);
    const done: string[] = [];
    for (const id of ids) {
      try {
        await attach.mutate({ id, alertId, kind: "alert" });
        done.push(id);
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notAttached", { name: nameOf(id) }), err);
      }
    }
    return done;
  };

  // The list is read again before the written ids leave the diff, so the two never disagree.
  const settle = async (org: string, written: { added: string[]; removed: string[] }) => {
    await queryClient.invalidateQueries({ queryKey: autoresolveKeys.all(org) });
    added.value = added.value.filter((id) => !written.added.includes(id));
    removed.value = removed.value.filter((id) => !written.removed.includes(id));
    displaced.value = displaced.value.filter((id) => removed.value.includes(id));
  };

  /** Fixes what the save writes; unlinks first only when the server would refuse the alert save. */
  const prepare = async (
    alertId: string,
    org: string,
    saving: Pick<AlertAutoResolvePickTarget, "createsIncident" | "isRealTime"> = alert(),
  ): Promise<AlertAutoResolvePlan> => {
    const asked = pending.value;
    if (!asked.added.length && !asked.removed.length) return EMPTY_PLAN;
    if (!autoResolve.enabled || !scheduled(saving)) return EMPTY_PLAN;
    // Named now: a refused read empties the list the names come from.
    const notAttached = t("alerts.autoresolve.destinations.notAttached", {
      name: namesOf(asked.added),
    });
    const notRemoved = t("alerts.autoresolve.destinations.notRemoved", {
      name: namesOf(asked.removed),
    });
    let list: AutoResolveSaved[];
    try {
      list = await queryClient.fetchQuery({ ...autoresolveSavedQuietListQuery(org), staleTime: 0 });
    } catch (err) {
      if (asked.added.length) refused(notAttached, err);
      if (asked.removed.length) refused(notRemoved, err);
      return EMPTY_PLAN;
    }
    const links = new Map(
      alertId
        ? list.flatMap((saved) => {
            const link = firingLink(saved, alertId);
            return link ? [[saved.id, link] as const] : [];
          })
        : [],
    );
    const unlinks = asked.removed.flatMap((id) => {
      const link = links.get(id);
      return link ? [{ id, triggerId: link.id }] : [];
    });
    const plan = {
      unlinks,
      links: asked.added.filter((id) => !links.has(id)),
      displaced: (asked.displaced ?? []).filter((id) => unlinks.some((unlink) => unlink.id === id)),
      createsIncident: saving.createsIncident,
      unlinked: [] as string[],
    };
    const running = [...links.values()].filter((link) => link.enabled).length;
    if (saving.createsIncident && running > 1 && unlinks.length) {
      plan.unlinked = await writeUnlinks(unlinks, org);
      await queryClient.invalidateQueries({ queryKey: autoresolveKeys.all(org) });
    }
    return Object.freeze(plan);
  };

  /** Writes the plan's remaining unlinks, then its links, once the alert is saved. */
  const apply = async (alertId: string, org: string, plan: AlertAutoResolvePlan) => {
    if (!plan.unlinks.length && !plan.links.length) return;
    const later = plan.unlinks.filter((unlink) => !plan.unlinked.includes(unlink.id));
    const unlinked = [...plan.unlinked, ...(await writeUnlinks(later, org))];
    const linkedNow = await writeLinks(plan.links, alertId, org);
    // A refused replacement puts back the runners it displaced, which stay picked for removal.
    const putBack =
      plan.createsIncident && linkedNow.length < plan.links.length
        ? await writeLinks(
            plan.displaced.filter((id) => unlinked.includes(id)),
            alertId,
            org,
          )
        : [];
    await settle(org, {
      added: linkedNow,
      removed: unlinked.filter((id) => !putBack.includes(id)),
    });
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
    prepare,
    apply,
  });
}

export type AlertAutoResolvePicks = ReturnType<typeof useAlertAutoResolvePicks>;
