<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<script setup lang="ts">
import { computed, defineAsyncComponent, h, ref, watch } from "vue";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { packs } from "@/composables/starterPacks/usePackCatalog";
import { useBrowserMatches } from "@/composables/starterPacks/useBrowserMatches";
import { usePackGate } from "@/composables/starterPacks/usePackGate";
import { useRefreshMatches } from "@/composables/starterPacks/useRefreshMatches";
import {
  previewMatch,
  useStarterPackPopup,
  type PackEntry,
  type RailPack,
} from "@/composables/starterPacks/useStarterPackPopup";
import { useI18nTyped } from "@/types/i18n";
import StarterPackAskAdmin from "./StarterPackAskAdmin.vue";
import StarterPackListPane from "./StarterPackListPane.vue";

// Async, so the header chunk does not carry the setup drawer and its code highlighter.
let drawerChunk: ReturnType<typeof importDrawer> | undefined;
const importDrawer = () => import("./StarterPackDrawer.vue");
// One request serves the prefetch and the component, and a failed one is dropped so a retry loads again.
const loadDrawer = () =>
  (drawerChunk ??= importDrawer().catch((error) => {
    drawerChunk = undefined;
    throw error;
  }));
// A failed load closes the popup, so it never stays open on an empty box; Vue skips reporting for an unmounted
// component, so the close waits until the error is reported.
const StarterPackDrawer = defineAsyncComponent({
  loader: loadDrawer,
  loadingComponent: () =>
    h("div", { class: "flex h-full items-center justify-center" }, h(OSpinner)),
  onError: (_error, _retry, fail) => {
    fail();
    setTimeout(() => {
      // The user may have left the pack by now; the list needs no drawer.
      if (!popup.open.value || popup.screen.value !== "pack") return;
      popup.close();
      toast({ variant: "error", message: t("emptyState.loadError.reloadPage") });
    });
  },
});

// The header passes its spacing class; the popup is a sibling of the chip.
defineOptions({ inheritAttrs: false });

const STALE_CHECK_MS = 5 * 60_000;
const ANNOUNCE_AFTER_MS = 100;

const { t } = useI18nTyped();
const store = useStore();

// The header remounts this per org, so every composable below binds to one org.
const org: string = store.state.selectedOrganization?.identifier ?? "";
const matches = useBrowserMatches(org);
const checker = useRefreshMatches(org);
const popup = useStarterPackPopup(org);
const { open: popupOpen, screen, packId } = popup;
// Created here, in setup, so Home, the banner and the popup share one state per pack.
const entries = packs().map((pack) => popup.entryOf(pack));

const current = computed(() => entries.find(({ pack }) => pack.id === packId.value) ?? null);
// A run without its claim has started nothing, so only one that holds it shows progress.
const running = computed(
  () => entries.find(({ flow }) => flow.running.value && flow.claimed.value) ?? null,
);
const busy = computed(() => entries.some(({ flow }) => flow.running.value));
const gate = usePackGate(
  org,
  () => !store.state.kioskMode,
  () => popupOpen.value || busy.value,
);
// A retired org stays retired, so dropping its copy keeps later page loads from asking again.
watch(
  () => gate.retired.value && !busy.value,
  (done) => {
    if (!done) return;
    matches.clear();
    // The session's answer can be out of date, and a retired org must not start a setup.
    if (screen.value === "list" || !current.value?.flow.record.value) popup.close();
  },
  { immediate: true },
);
const shown = computed(() => !store.state.kioskMode && (!!running.value || gate.visible.value));

const rail = computed<RailPack[]>(() => {
  const copy = matches.copy.value;
  const installedIds = copy?.installedPackIds ?? [];
  const stoppedIds = copy?.interrupted.map(({ packId: id }) => id) ?? [];
  return entries.flatMap((entry): RailPack[] => {
    const { pack, flow } = entry;
    const source = copy?.sources.find(({ packId: id }) => id === pack.id);
    const known = installedIds.includes(pack.id);
    // A loaded record knows better than the last check, so a fresh setup shows at once.
    const unread = !flow.loaded.value;
    const stopped = flow.interrupted.value || (unread && stoppedIds.includes(pack.id));
    const setUp = unread ? known && !stopped : flow.installed.value;
    const elsewhere = flow.runningBy.value !== null;
    if (!source && !setUp && !stopped && !elsewhere && !known) return [];
    return [{ entry, source, setUp, stopped }];
  });
});
const selected = computed(
  () => rail.value.find(({ entry }) => entry.pack.id === packId.value) ?? rail.value[0] ?? null,
);
const notSetUp = computed(() => rail.value.filter(({ setUp }) => !setUp).length);
// Nothing ranks packs, so the badge sits on the first in catalog order until one is set up.
const bestStartId = computed(() =>
  rail.value.some((row) => row.setUp) ? null : (rail.value[0]?.entry.pack.id ?? null),
);
// A failed check never reads as "no packs match", which only a finished one can say.
const phase = computed<"list" | "checking" | "refused" | "failed" | "none">(() => {
  if (rail.value.length) return "list";
  if (checker.running.value) return "checking";
  if (!checker.failed.value) return "none";
  return checker.refused.value ? "refused" : "failed";
});
const listSubtitle = computed(() => {
  if (phase.value === "checking") return t("starterPacks.popup.checkingTitle");
  if (phase.value === "refused" || phase.value === "failed") return null;
  if (!rail.value.length) return t("starterPacks.popup.subtitleNone");
  const count = notSetUp.value;
  return count
    ? t("starterPacks.popup.subtitle", { count }, count)
    : t("starterPacks.popup.subtitleAllSetUp");
});

// A screen reader stays silent on text that arrives together with its region, so the text comes later.
const statusRegion = ref<HTMLElement | null>(null);
const canAnnounce = ref(false);
watch(statusRegion, (region, _previous, onCleanup) => {
  canAnnounce.value = false;
  if (!region) return;
  const timer = setTimeout(() => (canAnnounce.value = true), ANNOUNCE_AFTER_MS);
  onCleanup(() => clearTimeout(timer));
});

// A first check, running or failed, says all there is to say in the body.
const footerShown = computed(() => phase.value === "list" || phase.value === "none");

const primaryLabel = computed(() => {
  const row = selected.value;
  if (row?.setUp) return t("starterPacks.popup.viewPack");
  if (row?.stopped) return t("starterPacks.progress.finish");
  if (row && row.entry.flow.runningBy.value !== null) return t("starterPacks.popup.viewPack");
  return t("starterPacks.popup.reviewSetUp");
});

// The saved check can be missing, or name streams deleted since. It starts before the list's own reads
// below, so those wait for it instead of holding it back.
watch(
  () => popupOpen.value && screen.value === "list" && gate.visible.value,
  (listShown) => {
    if (!listShown) return;
    const copy = matches.copy.value;
    const known = copy && [copy.sources, copy.installedPackIds, copy.interrupted];
    // With no pack known the data may have only just arrived, so the page's stream lists are read again.
    if (!known?.some((packsKnown) => packsKnown.length)) void checker.refresh(true);
    else if (Date.now() - copy!.checkedAt > STALE_CHECK_MS) void checker.refresh();
  },
  { immediate: true },
);

// The list reads each pack's record once, and the selected pack's clusters and plan, only once shown;
// an org past onboarding reads none.
const asked = new Set<string>();
const loadOnce = ({ pack, flow }: PackEntry) => {
  // Home leaves a finished setup's alerts and dashboards unread, and only the popup shows them.
  if (!flow.detailsPending.value && (asked.has(pack.id) || flow.loaded.value)) return;
  asked.add(pack.id);
  void flow.load({ shared: true });
};
const prepare = (row: RailPack) => {
  const { flow, matcher } = row.entry;
  loadOnce(row.entry);
  if (row.setUp) return;
  void matcher.checkShared();
  if (flow.previewState.value === "idle") void flow.loadPreview();
};
// A string key, so a rail recompute with the same rows and selection does not re-run it.
watch(
  () => {
    if (!popupOpen.value || !gate.visible.value || screen.value !== "list" || !selected.value) {
      return "";
    }
    const rows = rail.value.map(({ entry }) => entry.pack.id).join(",");
    return `${selected.value.entry.pack.id}:${selected.value.setUp}:${rows}`;
  },
  (key) => {
    if (!key) return;
    for (const row of rail.value) loadOnce(row.entry);
    if (selected.value) prepare(selected.value);
  },
  { immediate: true },
);

// A pack planned before its data arrived is planned again once it matches.
watch(
  () => {
    const row = popupOpen.value && gate.visible.value ? selected.value : null;
    return row && !row.setUp && row.entry.matcher.state.value === "matched" ? row.entry : null;
  },
  (entry) => entry && previewMatch(entry),
);

// A pack opened without the list still needs what Home left unread.
watch(
  () => {
    const entry = entries.find(({ pack }) => pack.id === popup.packId.value);
    const packShown = popupOpen.value && screen.value === "pack";
    return packShown && entry?.flow.detailsPending.value ? entry : null;
  },
  (entry) => entry && loadOnce(entry),
  { immediate: true },
);

// The list shows first, so the drawer chunk is usually ready by the time a pack is picked.
watch(popupOpen, (isOpen) => {
  if (isOpen) loadDrawer().catch(() => {});
});

// Reopening while a setup runs goes straight back to it.
const openFromChip = () => {
  if (running.value) popup.openPack(running.value.pack.id, [], { fromList: true });
  else popup.openList();
};
const select = (id: string) => {
  packId.value = id;
};
const openSelected = () => {
  if (selected.value) void popup.openWhenReady(selected.value.entry, { fromList: true });
};
</script>

<template>
  <OButton
    v-if="shown"
    v-bind="$attrs"
    variant="outline"
    size="xs"
    class="bg-ingest-tint-purple! text-ingest-accent-purple! border-ingest-accent-purple/40! hover:border-ingest-accent-purple! max-md:gap-1! max-md:ps-1.5! max-md:pe-1.5!"
    :aria-label="
      running
        ? t('starterPacks.headerChip.ariaLabelRunning', {
            made: running.flow.made.value.length,
            total: running.flow.toCreate.value.length,
          })
        : t('starterPacks.headerChip.label')
    "
    data-test="header-starter-packs-btn"
    @click="openFromChip"
  >
    <template #icon-left>
      <OIcon name="package-2" size="sm" />
    </template>
    <span class="max-lg:hidden">{{ t("starterPacks.headerChip.label") }}</span>
    <span
      v-if="running"
      class="flex items-center gap-1 font-bold"
      data-test="header-starter-packs-progress"
    >
      <OSpinner size="xs" />
      {{
        t("starterPacks.headerChip.progress", {
          made: running.flow.made.value.length,
          total: running.flow.toCreate.value.length,
        })
      }}
    </span>
    <OTooltip side="bottom" :content="t('starterPacks.headerChip.tooltip')" />
  </OButton>

  <ODialog
    v-model:open="popupOpen"
    size="xl"
    :show-close="false"
    :ariaTitle="t('starterPacks.popup.title')"
    data-test="starter-pack-popup"
  >
    <div class="-mx-dialog-content-px -my-dialog-content-py h-180 max-h-[calc(90vh-0.125rem)]">
      <span
        ref="statusRegion"
        role="status"
        aria-live="polite"
        class="sr-only"
        data-test="starter-pack-list-status"
        >{{ canAnnounce && screen === "list" ? listSubtitle : "" }}</span
      >
      <StarterPackDrawer
        v-if="screen === 'pack' && current"
        :key="current.pack.id"
        :flow="current.flow"
        :clusters="popup.clustersOf(current.pack.id, current.matcher.clusters.value)"
        :choices="popup.choicesOf(current.pack.id)"
        @close="popup.close()"
        :show-back="popup.fromList.value"
        @back="popup.back()"
      />
      <div
        v-else
        :class="[
          'grid h-full min-h-0',
          footerShown
            ? 'grid-rows-[3.75rem_minmax(0,1fr)_3.625rem]'
            : 'grid-rows-[3.75rem_minmax(0,1fr)]',
        ]"
        data-test="starter-pack-list"
      >
        <header class="border-border-default flex min-w-0 items-center gap-3 border-b px-4">
          <span
            class="bg-icon-chip-primary-bg text-icon-chip-primary-text rounded-default flex size-9 shrink-0 items-center justify-center"
          >
            <OIcon name="package-2" size="sm" />
          </span>
          <div class="flex min-w-0 flex-1 flex-col">
            <span class="text-text-heading truncate text-base font-semibold">{{
              t("starterPacks.popup.title")
            }}</span>
            <OText
              v-if="listSubtitle"
              variant="meta"
              class="truncate"
              data-test="starter-pack-list-subtitle"
              >{{ listSubtitle }}</OText
            >
          </div>
          <OButton
            variant="ghost-muted"
            size="icon"
            icon-left="close"
            :aria-label="t('components.dialog.closeDialog')"
            data-test="starter-pack-popup-close-btn"
            @click="popup.close()"
          />
        </header>

        <OEmptyState
          v-if="phase === 'checking'"
          size="block"
          class="min-h-0"
          :title="t('starterPacks.popup.checkingTitle')"
          :description="t('starterPacks.popup.checkingText')"
          data-test="starter-pack-list-checking"
        >
          <template #illustration><OSpinner /></template>
        </OEmptyState>

        <OEmptyState
          v-else-if="phase === 'refused' || phase === 'failed'"
          size="block"
          illustration="broken-panel"
          class="min-h-0"
          role="alert"
          :title="t('starterPacks.popup.checkFailedTitle')"
          :description="
            phase === 'refused'
              ? t('starterPacks.home.noAccessLine')
              : t('starterPacks.popup.checkFailedText')
          "
          data-test="starter-pack-list-failed"
        >
          <template #actions>
            <StarterPackAskAdmin
              v-if="phase === 'refused'"
              :org="org"
              size="sm-action"
              data-test="starter-pack-list-ask-admin"
            />
            <OButton
              v-else
              variant="primary"
              size="sm-action"
              data-test="starter-pack-list-check-again"
              @click="checker.refresh(true)"
            >
              {{ t("starterPacks.popup.checkAgain") }}
            </OButton>
          </template>
        </OEmptyState>

        <OEmptyState
          v-else-if="phase === 'none'"
          size="block"
          illustration="radar"
          class="min-h-0"
          :title="t('starterPacks.popup.emptyTitle')"
          :description="t('starterPacks.popup.emptyText')"
          data-test="starter-pack-list-empty"
        />

        <StarterPackListPane
          v-else
          :rows="rail"
          :selected-id="selected?.entry.pack.id"
          :best-start-id="bestStartId"
          @select="select"
        />

        <footer
          v-if="footerShown"
          class="border-border-default flex min-w-0 items-center gap-2 border-t px-4"
        >
          <span
            :class="[
              'flex min-w-0 flex-1 items-center gap-1.5 text-xs whitespace-nowrap',
              checker.failed.value ? 'text-status-error-text' : 'text-text-secondary',
            ]"
            data-test="starter-pack-list-checked"
          >
            <OIcon :name="checker.failed.value ? 'error' : 'schedule'" size="sm" class="shrink-0" />
            <span v-if="checker.failed.value" class="truncate">{{
              checker.refused.value
                ? t("starterPacks.popup.checkFailedTitle")
                : t("starterPacks.popup.checkFailed")
            }}</span>
            <OTooltip
              v-else-if="checker.checkedTip.value"
              side="top"
              :content="checker.checkedTip.value"
            >
              <span tabindex="0" class="truncate">{{ checker.checkedLabel.value }}</span>
            </OTooltip>
            <StarterPackAskAdmin
              v-if="checker.failed.value && checker.refused.value"
              :org="org"
              data-test="starter-pack-list-ask-admin"
            />
            <OButton
              v-else
              variant="ghost-primary"
              size="xs"
              :loading="checker.running.value"
              :disabled="checker.running.value"
              data-test="starter-pack-list-check-again"
              @click="checker.refresh(true)"
            >
              {{ t("starterPacks.popup.checkAgain") }}
            </OButton>
          </span>
          <OButton
            v-if="selected"
            variant="primary"
            size="sm-action"
            class="min-w-35"
            :loading="popup.opening.value === selected.entry.pack.id"
            :disabled="popup.opening.value === selected.entry.pack.id"
            data-test="starter-pack-list-primary-btn"
            @click="openSelected"
          >
            {{ primaryLabel }}
          </OButton>
        </footer>
      </div>
    </div>
  </ODialog>
</template>
