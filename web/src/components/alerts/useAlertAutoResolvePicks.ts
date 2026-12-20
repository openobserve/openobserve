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
import { useAutoResolveSavedList } from "@/components/alerts/useAutoResolveSavedList";
import { useOrgId } from "@/composables/query/useOrgId";
import autoresolve, {
  type AutoResolveSaved,
  type AutoResolveSavedTrigger,
} from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import { autoresolveKeys } from "@/services/autoresolve.querykeys";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { firingLink, mayChangeThroughAll } from "@/utils/autoresolve/alertAutoResolve";
import { andList, savedRefusal } from "@/utils/autoresolve/autoresolveText";
import { AUTORESOLVES_PATH, type AlertFieldChange } from "@/utils/alerts/alertFormDiff";

export interface AlertAutoResolvePickTarget {
  /** Empty for an alert that is not saved yet. */
  id: string;
  createsIncident: boolean;
  /** The form's alert type; only "false" is a scheduled alert. */
  isRealTime: string | boolean;
}

/** One firing link, by the trigger id the person saw, so a link made since is never unlinked. */
export interface AlertAutoResolveLinkRef {
  id: string;
  triggerId: string;
}

export interface AlertAutoResolvePending {
  /** `displaces`: the running links this add replaces on an alert that opens incidents. */
  adds: { id: string; displaces: AlertAutoResolveLinkRef[] }[];
  removes: AlertAutoResolveLinkRef[];
}

export interface AlertAutoResolveOption {
  label: I18nText;
  value: string;
  detail?: I18nText;
}

/** What one save writes, fixed before the alert save. */
export interface AlertAutoResolvePlan {
  readonly unlinks: readonly AlertAutoResolveLinkRef[];
  /** `putBack`: what a refused replacement links again, if this save unlinked it. */
  readonly links: readonly { readonly id: string; readonly putBack: readonly string[] }[];
  /** The unlinks already written before the alert save. */
  readonly unlinked: readonly AlertAutoResolveLinkRef[];
}

const EMPTY_PLAN: AlertAutoResolvePlan = Object.freeze({ unlinks: [], links: [], unlinked: [] });

/** The AutoResolves picked in an alert's Destinations field, as a pending diff over its links. */
export function useAlertAutoResolvePicks(alert: () => AlertAutoResolvePickTarget) {
  const { t } = useI18nTyped();
  const orgId = useOrgId();
  const queryClient = useQueryClient();

  // The same gate as the form's AutoResolve section: AutoResolve on, and a scheduled alert.
  const list = useAutoResolveSavedList();
  const scheduled = (target: Pick<AlertAutoResolvePickTarget, "isRealTime">) =>
    String(target.isRealTime) === "false";
  const shown = computed(() => list.shown.value && scheduled(alert()));

  const summary = useQuery(() =>
    Object.assign(autoresolveSummaryQuery(orgId.value), {
      enabled: shown.value && !!orgId.value,
    }),
  );

  const firingLinks = (saved: readonly AutoResolveSaved[], alertId: string) => {
    const out = new Map<string, AutoResolveSavedTrigger>();
    if (!alertId) return out;
    for (const one of saved) {
      const link = firingLink(one, alertId);
      if (link) out.set(one.id, link);
    }
    return out;
  };
  const linked = computed(() =>
    shown.value
      ? firingLinks(list.listed.value, alert().id)
      : new Map<string, AutoResolveSavedTrigger>(),
  );
  const holds = (entry: AlertAutoResolveLinkRef) =>
    linked.value.get(entry.id)?.id === entry.triggerId;

  // A suggestion-only link does not start it on firing, so it stays a pick.
  const offered = computed<readonly AutoResolveSaved[]>(() =>
    shown.value
      ? list.listed.value.filter(
          (saved) => linked.value.has(saved.id) || mayChangeThroughAll(saved, summary.data.value),
        )
      : [],
  );
  const options = computed<AlertAutoResolveOption[]>(() =>
    offered.value.map((saved) => ({
      label: raw(saved.name),
      value: saved.id,
      detail: saved.goal ? raw(saved.goal) : undefined,
    })),
  );

  const adds = ref<AlertAutoResolvePending["adds"]>([]);
  const removes = ref<AlertAutoResolveLinkRef[]>([]);
  const saving = ref(false);

  const displaced = computed(() =>
    alert().createsIncident ? adds.value.flatMap((add) => add.displaces).filter(holds) : [],
  );
  const hidden = computed(
    () => new Set([...removes.value.filter(holds), ...displaced.value].map((entry) => entry.id)),
  );
  const selected = computed<string[]>(() => {
    if (!shown.value) return [];
    const kept = [...linked.value.keys()].filter((id) => !hidden.value.has(id));
    return [...kept, ...adds.value.map((add) => add.id).filter((id) => !linked.value.has(id))];
  });
  // What runs when the alert fires: a paused link stays picked but reaches nobody.
  const reaching = computed<string[]>(() => {
    if (!shown.value) return [];
    const running = [...linked.value]
      .filter(([id, link]) => link.enabled && !hidden.value.has(id))
      .map(([id]) => id);
    return [...running, ...adds.value.map((add) => add.id).filter((id) => !linked.value.has(id))];
  });
  // The server lets an incident alert run one AutoResolve; a paused link does not count.
  const runners = (): AlertAutoResolveLinkRef[] =>
    [...linked.value]
      .filter(([id, link]) => link.enabled && !hidden.value.has(id))
      .map(([id, link]) => ({ id, triggerId: link.id }));
  const replaceWith = (id: string) => {
    adds.value = [];
    adds.value = [{ id, displaces: runners() }];
  };

  const pick = (ids: readonly string[]) => {
    if (saving.value) return;
    const wanted = new Set(ids);
    const wasDisplaced = displaced.value.map((entry) => entry.id);
    const fresh = ids.filter(
      (id) => !linked.value.has(id) && !adds.value.some((add) => add.id === id),
    );
    removes.value = [
      ...removes.value.filter((entry) => !linked.value.has(entry.id) && !wanted.has(entry.id)),
      ...[...linked.value]
        .filter(([id]) => !wanted.has(id) && !wasDisplaced.includes(id))
        .map(([id, link]) => ({ id, triggerId: link.id })),
    ];
    // One runner per incident: re-picking a displaced running link cancels the add that took it.
    const repicked = wasDisplaced.filter((id) => wanted.has(id) && linked.value.get(id)?.enabled);
    adds.value = adds.value.filter(
      (add) => wanted.has(add.id) && !add.displaces.some((entry) => repicked.includes(entry.id)),
    );
    const latest = fresh.at(-1);
    if (!latest) return;
    if (alert().createsIncident) replaceWith(latest);
    else adds.value = [...adds.value, ...fresh.map((id) => ({ id, displaces: [] }))];
  };

  watch(
    () => alert().createsIncident,
    (on) => {
      const latest = adds.value.at(-1);
      if (on && latest) replaceWith(latest.id);
    },
    // Before a draft restore that sets the type and its picks together, so the restore wins.
    { flush: "sync" },
  );

  // Until the list loads, a restored pick cannot be checked against the links, so it counts.
  const pending = computed<AlertAutoResolvePending>(() => {
    const loaded = list.loaded.value;
    return {
      adds: adds.value
        .filter((add) => !loaded || !linked.value.has(add.id))
        .map((add) => ({ id: add.id, displaces: add.displaces.map((entry) => ({ ...entry })) })),
      removes: removes.value
        .filter((entry) => !loaded || holds(entry))
        .map((entry) => ({ ...entry })),
    };
  });
  const changed = computed(() => {
    if (!list.enabled.value || list.refused.value || !scheduled(alert())) return false;
    return pending.value.adds.length + pending.value.removes.length > 0;
  });
  const restore = (next: AlertAutoResolvePending) => {
    adds.value = next.adds.map((add) => ({ id: add.id, displaces: [...add.displaces] }));
    removes.value = [...next.removes];
  };
  const discard = () => restore({ adds: [], removes: [] });

  const nameOf = (id: string) =>
    raw(list.listed.value.find((saved) => saved.id === id)?.name ?? id);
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
  const namesOf = (ids: readonly string[]) =>
    andList(
      ids.map((id) => String(nameOf(id))),
      t,
    );

  // The save invalidates the list once itself, not after each write.
  const quietly = <T extends { meta?: unknown }>(options: T): T => ({
    ...options,
    meta: { silentError: true },
  });

  // Observers, not useMutation: the org is the save's, which can differ from the live one.
  const writeUnlinks = async (unlinks: readonly AlertAutoResolveLinkRef[], org: string) => {
    const remove = new MutationObserver(
      queryClient,
      quietly(removeAutoResolveSavedTriggerMutation(org)),
    );
    const done: AlertAutoResolveLinkRef[] = [];
    for (const unlink of unlinks) {
      try {
        await remove.mutate(unlink);
        done.push(unlink);
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notRemoved", { name: nameOf(unlink.id) }), err);
      }
    }
    return done;
  };

  const writeLinks = async (ids: readonly string[], alertId: string, org: string) => {
    const attach = new MutationObserver(
      queryClient,
      quietly(addAutoResolveSavedTriggerMutation(org)),
    );
    const done = new Map<string, AutoResolveSavedTrigger | null>();
    for (const id of ids) {
      try {
        done.set(id, firingLink(await attach.mutate({ id, alertId, kind: "alert" }), alertId));
      } catch (err) {
        refused(t("alerts.autoresolve.destinations.notAttached", { name: nameOf(id) }), err);
      }
    }
    return done;
  };

  // From the writes themselves, so a failed refetch never shows a deleted link as selected.
  const patchList = (
    org: string,
    unlinked: readonly AlertAutoResolveLinkRef[],
    linkedNow: ReadonlyMap<string, AutoResolveSavedTrigger | null>,
  ) =>
    queryClient.setQueryData<AutoResolveSaved[]>(autoresolveKeys.saved(org), (cached) =>
      cached?.map((saved) => {
        const gone = unlinked
          .filter((entry) => entry.id === saved.id)
          .map((entry) => entry.triggerId);
        const made = linkedNow.get(saved.id);
        const triggers = saved.triggers.filter((link) => !gone.includes(link.id));
        return gone.length || made
          ? { ...saved, triggers: made ? [...triggers, made] : triggers }
          : saved;
      }),
    );
  const forgetRemoves = (done: readonly AlertAutoResolveLinkRef[]) => {
    removes.value = removes.value.filter(
      (entry) => !done.some((one) => one.id === entry.id && one.triggerId === entry.triggerId),
    );
  };

  // A read that cannot join an older list fetch in flight, which may predate someone's change.
  const readFresh = async (org: string, alertId: string) => {
    const fresh = (await autoresolve.listSaved(org, { alertId }, true)).data?.autoresolve ?? [];
    await queryClient.cancelQueries({ queryKey: autoresolveKeys.saved(org), exact: true });
    return fresh;
  };

  const dropReattached = (
    asked: readonly AlertAutoResolveLinkRef[],
    firing: Map<string, AutoResolveSavedTrigger>,
  ) => {
    const reattached = asked.filter(
      (entry) => firing.has(entry.id) && firing.get(entry.id)?.id !== entry.triggerId,
    );
    if (!reattached.length) return;
    toast({
      variant: "warning",
      message: t("alerts.autoresolve.destinations.attachedAgain", {
        name: namesOf(reattached.map((entry) => entry.id)),
      }),
    });
    forgetRemoves(reattached);
  };

  /**
   * Fixes what the save writes. A failed alert save leaves only the early unlinks of an incident
   * alert with several running links written; a refused read or write is toasted and stays pending.
   */
  const prepare = async (
    alertId: string,
    org: string,
    target: Pick<AlertAutoResolvePickTarget, "createsIncident" | "isRealTime"> = alert(),
  ): Promise<AlertAutoResolvePlan> => {
    saving.value = true;
    const asked = { adds: [...adds.value], removes: [...removes.value] };
    if (!asked.adds.length && !asked.removes.length) return EMPTY_PLAN;
    if (!list.enabled.value || !scheduled(target)) return EMPTY_PLAN;
    let firing: Map<string, AutoResolveSavedTrigger>;
    try {
      firing = alertId ? firingLinks(await readFresh(org, alertId), alertId) : new Map();
    } catch (err) {
      const addIds = asked.adds.map((add) => add.id);
      const removeIds = asked.removes.map((entry) => entry.id);
      if (addIds.length) {
        refused(t("alerts.autoresolve.destinations.notAttached", { name: namesOf(addIds) }), err);
      }
      if (removeIds.length) {
        refused(t("alerts.autoresolve.destinations.notRemoved", { name: namesOf(removeIds) }), err);
      }
      return EMPTY_PLAN;
    }
    dropReattached(asked.removes, firing);
    forgetRemoves(asked.removes.filter((entry) => !firing.has(entry.id)));
    const current = (entry: AlertAutoResolveLinkRef) =>
      firing.get(entry.id)?.id === entry.triggerId;
    const removed = asked.removes.filter(current);
    const displacedNow = target.createsIncident
      ? asked.adds.flatMap((add) => add.displaces).filter(current)
      : [];
    const unlinks = [
      ...removed,
      ...displacedNow.filter((entry) => !removed.some((one) => one.id === entry.id)),
    ];
    const links = asked.adds
      .filter((add) => !firing.has(add.id))
      .map((add) => ({
        id: add.id,
        putBack: target.createsIncident
          ? add.displaces
              .filter((entry) => current(entry) && !removed.some((one) => one.id === entry.id))
              .map((entry) => entry.id)
          : [],
      }));
    const running = [...firing.values()].filter((link) => link.enabled).length;
    if (!target.createsIncident || running <= 1 || !unlinks.length) {
      return Object.freeze({ unlinks, links, unlinked: [] });
    }
    const unlinked = await writeUnlinks(unlinks, org);
    patchList(org, unlinked, new Map());
    forgetRemoves(unlinked);
    if (unlinked.length)
      await queryClient.invalidateQueries({ queryKey: autoresolveKeys.all(org) });
    return Object.freeze({ unlinks, links, unlinked });
  };

  /**
   * Writes the rest of the plan once the alert is saved, unlinks first; call `abort` instead when
   * the alert save fails. A refused write is toasted and stays pending.
   */
  const apply = async (alertId: string, org: string, plan: AlertAutoResolvePlan) => {
    try {
      if (!alertId || (!plan.unlinks.length && !plan.links.length)) return;
      const later = plan.unlinks.filter((entry) => !plan.unlinked.includes(entry));
      const unlinked = [...plan.unlinked, ...(await writeUnlinks(later, org))];
      const linkedNow = await writeLinks(
        plan.links.map((link) => link.id),
        alertId,
        org,
      );
      const putBack = await writeLinks(
        plan.links
          .filter((link) => !linkedNow.has(link.id))
          .flatMap((link) =>
            link.putBack.filter((id) => unlinked.some((entry) => entry.id === id)),
          ),
        alertId,
        org,
      );
      patchList(org, unlinked, new Map([...linkedNow, ...putBack]));
      forgetRemoves(unlinked);
      // A put-back runner has a new trigger id, which the still pending add displaces again.
      adds.value = adds.value
        .filter((add) => !linkedNow.has(add.id))
        .map((add) => ({
          id: add.id,
          displaces: add.displaces.map((entry) => {
            const link = putBack.get(entry.id);
            return link ? { id: entry.id, triggerId: link.id } : entry;
          }),
        }));
      await queryClient.invalidateQueries({ queryKey: autoresolveKeys.all(org) });
    } finally {
      saving.value = false;
    }
  };

  const abort = () => {
    saving.value = false;
  };

  return reactive({
    shown,
    options,
    selected,
    reaching,
    pending,
    changed,
    change,
    saving,
    pick,
    restore,
    discard,
    prepare,
    apply,
    abort,
  });
}

export type AlertAutoResolvePicks = ReturnType<typeof useAlertAutoResolvePicks>;
