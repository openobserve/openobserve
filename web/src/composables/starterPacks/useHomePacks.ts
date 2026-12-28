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

import { computed, ref, watch } from "vue";

import { useOrgHasUserData } from "@/composables/useOrgHasUserData";
import { useOrgHasNoResources } from "@/composables/useOrgResources";

import type { FindMoreItem, FindMoreSource } from "./findMore";
import { packs as allPacks, packTitle } from "./usePackCatalog";
import type { PackItemKind, StarterPack } from "./types";
import { useBrowserMatches, type BrowserInterrupted } from "./useBrowserMatches";
import { previewMatch, useStarterPackPopup } from "./useStarterPackPopup";

const FIT_KINDS = new Set<PackItemKind>(["dashboard", "alert", "savedView"]);

export type HomePackView =
  "loading" | "interrupted" | "installed" | "error" | "forbidden" | "offer" | "empty";

/** Where the packs show: Home's own section, an offer beside a chat box, or named rows in a conversation. */
export type HomePacksSurface = "section" | "offer" | "rows";

interface HomePackReads {
  /** Whether the pack's setup record is wanted. */
  records: () => boolean;
  /** Whether the pack is worth matching to the org's data. */
  match: () => boolean;
  /** Leaves a finished setup's alerts and dashboards unread, for a surface that shows neither. */
  recordOnly: boolean;
}

/** One pack's state on Home. */
function useHomePack(
  org: string,
  pack: StarterPack,
  { records, match, recordOnly }: HomePackReads,
) {
  const title = packTitle(pack);
  const popup = useStarterPackPopup(org);
  // The popup's own pack state, so a setup started from Home shows in the header at once.
  const { flow, matcher } = popup.entryOf(pack);
  // Kubernetes keeps the original ids, so existing tests still find its elements.
  const testId = (id: string) =>
    pack.id === "kubernetes" ? id : id.replace("home-pack", `home-pack-${pack.id}`);

  let loadAsked = false;
  watch(
    records,
    (on) => {
      if (!on || loadAsked) return;
      loadAsked = true;
      void flow.load({ shared: true, recordOnly });
    },
    { immediate: true },
  );

  // Home is the busiest page, so only a user who can reach the offer pays for the check.
  const wantsMatch = computed(() => match() && flow.loaded.value && !flow.record.value);
  watch(
    wantsMatch,
    (wanted) => {
      if (wanted) void matcher.checkShared();
    },
    { immediate: true },
  );
  // A surface that offers nothing starts no preview, even when another surface's check finds the match.
  watch(
    () => match() && matcher.state.value === "matched",
    (matched) => matched && previewMatch({ flow, matcher }),
    { immediate: true },
  );

  const view = computed<HomePackView>(() => {
    if (!flow.loaded.value) return "loading";
    // A setup running in another tab is unfinished too, so it is never read as set up.
    if (flow.interrupted.value || flow.runningBy.value !== null) return "interrupted";
    if (flow.record.value && !flow.running.value) return "installed";
    // A role refused the pack's reads is often refused the match's too, and Retry cannot fix that.
    if (flow.forbidden.value || matcher.forbidden.value) return "forbidden";
    if (flow.loadFailed.value || matcher.state.value === "error") return "error";
    if (matcher.state.value === "checking") return "loading";
    if (matcher.state.value === "matched") return "offer";
    return "empty";
  });

  // Install starts only from the popup's own button, after the user has seen and chosen the items.
  const openPack = () => {
    void matcher.checkShared();
    void popup.openWhenReady({ pack, flow, matcher });
  };
  const startSetup = openPack;
  const retry = () => Promise.all([flow.load(), matcher.retry()]);
  const openDetails = openPack;

  return {
    pack,
    title,
    testId,
    flow,
    matcher,
    view,
    startSetup,
    retry,
    openDetails,
  };
}

export type HomePack = ReturnType<typeof useHomePack>;
/** What a pack row reads, so a page with its own pack state can show the same row. */
export type HomePackRowItem = Pick<
  HomePack,
  "pack" | "title" | "testId" | "flow" | "matcher" | "view" | "startSetup"
>;

const matchItems = (item: HomePack): FindMoreItem[] => {
  const { flow, pack } = item;
  const preview = flow.preview.value;
  if (preview) {
    return preview.items
      .filter(({ kind, status }) => FIT_KINDS.has(kind) && status !== "existing")
      .map(({ kind, itemId }) => ({
        kind: kind as FindMoreItem["kind"],
        id: itemId,
        name: flow.nameOf(itemId),
      }));
  }
  return [
    ...pack.dashboards.map(({ id, title }) => ({
      kind: "dashboard" as const,
      id,
      name: title,
    })),
    ...pack.alerts.map((id) => ({ kind: "alert" as const, id, name: id })),
    ...pack.savedViews.map(({ id, name }) => ({
      kind: "savedView" as const,
      id,
      name,
    })),
  ];
};

// Same shape as a pack source from groupFindMore, so the header chip reads both alike.
export const matchSource = (item: HomePack): FindMoreSource => ({
  id: item.pack.id,
  packId: item.pack.id,
  label: item.pack.id,
  streams: [...item.matcher.streams.value],
  items: matchItems(item),
});

const interruptedOf = (item: HomePack): BrowserInterrupted => ({
  packId: item.pack.id,
  label: item.title,
  done: item.flow.made.value.length,
  total: item.flow.toCreate.value.length,
});

/** Every pack Home offers; `active` false (an org past onboarding, or a closed panel) starts no reads. */
export function useHomePacks(
  org: string,
  packs: StarterPack[] = allPacks(),
  active: () => boolean = () => true,
  surface: HomePacksSurface = "section",
) {
  // Home lists the org's streams for itself, so only the offer waits to hear that the org may be empty.
  const listsStreams = ref(surface !== "offer");
  // Listed streams, not their stats: on a cluster the stats lag the data by 30+ min.
  const { hasUserStream, isUnknown } = useOrgHasUserData(() =>
    active() && listsStreams.value ? org : "",
  );
  const { noResources, mayBeEmpty } = useOrgHasNoResources(org, () =>
    surface === "offer" ? active() : hasUserStream.value === true,
  );
  if (surface === "offer") {
    watch(mayBeEmpty, (empty) => (listsStreams.value = empty), { immediate: true });
  }
  const browser = useBrowserMatches(org);

  // An unknown answer counts as not empty, so a slow or failed check never shows the offer.
  const orgEmpty = computed(() => hasUserStream.value === true && noResources.value);
  // Only an org that can be offered packs pays for the match; one whose data cannot be read still learns why.
  const matchWanted = computed(() => active() && (orgEmpty.value || isUnknown.value));
  const items = packs.map((pack) =>
    useHomePack(org, pack, {
      // An unfinished setup is said in any org, but only by a surface that has a line for it.
      records: () => (surface === "offer" ? matchWanted.value : active()),
      match: () => matchWanted.value,
      recordOnly: surface === "section",
    }),
  );
  const anySetUp = computed(() => items.some((item) => item.view.value === "installed"));
  const offered = computed(() =>
    items.filter((item) => item.view.value === "offer" || item.view.value === "forbidden"),
  );
  const setUp = computed(() => items.filter((item) => item.view.value === "installed"));
  const anyLoading = computed(() => items.some((item) => item.view.value === "loading"));
  const canCreate = computed(
    () => !offered.value.length || offered.value.some((item) => item.view.value === "offer"),
  );
  const offerable = computed(() => orgEmpty.value && !anySetUp.value);
  // Covers whatever `answered` waits for once a pack is offered, so the strip replaces it with no gap.
  const loading = computed(() => offerable.value && anyLoading.value);
  // Waits for every pack, so no card moves once the strip shows.
  const answered = computed(() => offerable.value && !anyLoading.value && offered.value.length > 0);
  const showSection = computed(() => answered.value && canCreate.value);
  // Only a data check that settled with no answer reads as refused; a known answer is not no access.
  const noAccess = computed(
    () =>
      items.length > 0 && items.every((item) => item.view.value === "forbidden") && isUnknown.value,
  );
  const askAdmin = computed(() => noAccess.value || (answered.value && !canCreate.value));
  const offerShown = computed(() => loading.value || showSection.value);
  // An unfinished setup is said in any org; the rest only belongs next to an offer.
  const notices = computed(() =>
    items.filter(
      (item) =>
        item.view.value === "interrupted" || (orgEmpty.value && item.view.value === "error"),
    ),
  );
  const labelShown = computed(() => offerShown.value || askAdmin.value || notices.value.length > 0);

  // Saved only once every pack was matched and answered, so a skipped, refused or failed check keeps the last good copy.
  const settled = computed(
    () =>
      active() &&
      orgEmpty.value &&
      !anyLoading.value &&
      items.every((item) => !item.flow.running.value && item.view.value !== "error"),
  );
  // Serialized, so a re-render that changes nothing does not rewrite the browser copy.
  const builtIn = computed(() => {
    if (!settled.value) return null;
    return JSON.stringify({
      sources: offered.value.map(matchSource),
      installed: setUp.value.map((item) => item.pack.id),
      interrupted: items.filter((item) => item.view.value === "interrupted").map(interruptedOf),
    });
  });
  watch(
    builtIn,
    (state) => {
      // Rows read only some packs, and that subset must not replace the org's saved copy.
      if (!state || surface === "rows") return;
      const { sources, installed, interrupted } = JSON.parse(state);
      browser.saveBuiltIn(sources, installed, interrupted);
    },
    { immediate: true },
  );

  return {
    items,
    offerable,
    offered,
    setUp,
    showSection,
    askAdmin,
    offerShown,
    notices,
    labelShown,
    loading,
    noAccess,
  };
}

export type HomePacks = ReturnType<typeof useHomePacks>;
