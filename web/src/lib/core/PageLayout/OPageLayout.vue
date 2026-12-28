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

<!--
  OPageLayout — THE single page-structure component. Every routed view is an
  OPageLayout: it owns the full-height column, the header, an optional left rail,
  an optional sub-nav strip, and the body's inset. You plug in data (title,
  actions, tabs, sidebar, body); there is no place to hand-roll a padded <div>,
  so no screen can drift off the grid.

  Header — from props (the normal case):
    :title :subtitle :icon :back :titleDataTest
    #actions      — right-aligned header actions (O2 buttons)
    #actions-overflow — secondary actions; inline on desktop, behind "More" < md
    #header-tabs  — inline module tabs in the header row (Level-2 nav)
    #title        — custom title node (when a string title isn't enough)
    #header       — ESCAPE HATCH: a fully custom header the props can't express.
                    Prefer the props; reach for this only when you must.

  Sub-nav — a full-width tab/toolbar strip under the header:
    #subnav       — put an <OTabs> or a filter bar here. It self-aligns to the
                    page-edge grid and gets a full-bleed bottom divider.

  Left rail — optional:
    #sidebar      — FolderList / SectionRail. `sidebarWidth` (px) for a fixed
                    rail, or `resizable` for a drag-resizable OSplitter.

  Body — the default slot. Inset to the ONE `--spacing-page-edge` grid line by
  default (so it lines up with the header, tabs and rails). Escape hatches:
    bleed         — full-bleed body: a table/chart/canvas/router-view that owns
                    its own edge inset (an OTable self-insets its first column).
    constrained   — center the body in a max-width reading column (forms/settings);
                    `contentSize` = 'sm'|'md'|'lg'|'xl'.
    padY          — also apply the standard vertical inset.
    scroll        — the WHOLE body scrolls (overflow-auto). Default OFF: the body
                    is a fixed `flex flex-col` column so inner content (a table,
                    a dashboard) scrolls internally at full height. Turn on only
                    for a page whose entire body should scroll (a long form).

  v-model:sidebarWidth — bidirectional bind for the rail width (resizable mode).
-->
<template>
  <!-- Named container so the header collapses on ITS width, not the viewport: the AI panel narrows the page without changing the viewport.
       Clipped so the body's entry slide never overflows MainLayout's scroll box and flashes its scrollbar. -->
  <div class="@container/page flex h-full flex-col overflow-y-clip">
    <!-- ── Header (props → OPageHeader, or #header escape hatch) ── -->
    <!-- Just a shrink-0 slot: OPageHeader draws its OWN border-b (so the header
         is a consistent 60px). Don't add a border here — it would double the
         divider and add 1px. -->
    <div v-if="hasHeader" :class="headerClass ?? 'shrink-0'">
      <slot name="header">
        <OPageHeader
          :title="title"
          :subtitle="subtitle"
          :icon="icon"
          :back="back"
          :title-data-test="titleDataTest"
          :tabs-below="tabsBelow"
          :title-overflow="titleOverflow"
          :overflow-first="overflowFirst"
          :title-min-width="titleMinWidth"
          :trail-min-width="trailMinWidth"
          :trail-in-title="trailInTitle"
          :wrap-below-xl="wrapBelowXl"
          :trail-below="trailBelow"
          :fold-narrow="foldNarrow"
          :heading-tag="ownHeadingTag"
        >
          <template v-if="!!slots.title" #title><slot name="title" /></template>
          <template v-if="!!slots['title-prefix']" #title-prefix
            ><slot name="title-prefix"
          /></template>
          <template v-if="!!slots['title-trail']" #title-trail
            ><slot name="title-trail"
          /></template>
          <template v-if="!!slots.subtitle" #subtitle><slot name="subtitle" /></template>
          <template v-if="!!slots.actions" #actions><slot name="actions" /></template>
          <template v-if="!!slots['actions-overflow']" #actions-overflow
            ><slot name="actions-overflow"
          /></template>
          <template v-if="!!slots['header-tabs']" #tabs><slot name="header-tabs" /></template>
        </OPageHeader>
      </slot>
    </div>

    <!-- ── Sub-nav strip (tab/toolbar) under the header ──────────── -->
    <div v-if="!!slots.subnav" class="border-border-default shrink-0 border-b">
      <slot name="subnav" />
    </div>

    <FeatureLockExempt
      v-if="isMobile && !!slots.sidebar && !sidebarTriggerOwner"
      class="border-border-default px-page-edge flex shrink-0 items-center border-b py-1"
      data-drawer-anchor="page-layout-sidebar"
    >
      <OButton
        variant="ghost"
        size="sm"
        data-test="o-page-layout-mobile-sidebar-btn"
        @click="mobileSidebarOpen = true"
      >
        <template #icon-left><OIcon name="menu" size="sm" /></template>
        {{ t("common.sidePanel") }}
      </OButton>
    </FeatureLockExempt>

    <!-- ── Body: resizable sidebar + main (OSplitter) ───────────── -->
    <!-- One branch per kind at every width, so turning a phone or resizing the window keeps the page's open dialogs and typed text. -->
    <OSplitter
      v-if="resizable"
      v-model="internalWidth"
      unit="px"
      :limits="splitterLimits"
      :horizontal="false"
      :separator="showsRail()"
      :before-class="showsRail() ? '' : 'hidden'"
      :class="[bodyEnter, 'min-h-0 flex-1 overflow-hidden']"
    >
      <template #before>
        <div
          v-if="showsRail() && sidebarVisible"
          class="border-border-default flex h-full w-full flex-col overflow-hidden border-e"
        >
          <slot name="sidebar" />
        </div>
      </template>
      <template #separator>
        <slot name="separator">
          <div
            class="hover:bg-splitter-hover h-full w-1 bg-transparent transition-colors duration-300"
          ></div>
        </slot>
      </template>
      <template #after>
        <OContent :bleed="bleed" :y="padY" class="flex h-full w-full flex-col overflow-hidden">
          <OPageLockedBody :replace="showsOwnBody"><slot /></OPageLockedBody>
        </OContent>
      </template>
    </OSplitter>

    <!-- ── Body: fixed-width sidebar + main ─────────────────────── -->
    <div v-else-if="!!slots.sidebar" :class="[bodyEnter, 'flex min-h-0 flex-1']">
      <aside
        v-if="showsRail()"
        class="border-border-default flex h-full shrink-0 flex-col overflow-hidden border-e"
        :style="{ width: sidebarWidth + 'px' }"
      >
        <slot name="sidebar" />
      </aside>
      <OContent
        as="section"
        :bleed="bleed"
        :y="padY"
        class="flex h-full min-w-0 flex-1 flex-col overflow-hidden"
      >
        <OPageLockedBody :replace="showsOwnBody"><slot /></OPageLockedBody>
      </OContent>
    </div>

    <!-- ── Body: constrained reading column (no sidebar) ────────── -->
    <ConstrainedPage
      v-else-if="constrained"
      :size="contentSize"
      :align="contentAlign === 'start' ? 'left' : 'center'"
      :class="[bodyEnter, 'min-h-0 flex-1']"
    >
      <OPageLockedBody :replace="showsOwnBody"><slot /></OPageLockedBody>
    </ConstrainedPage>

    <!-- ── Body: main only (no sidebar) ─────────────────────────── -->
    <OContent
      v-else
      :bleed="bleed"
      :y="padY"
      :class="[
        bodyEnter,
        scroll ? 'min-h-0 flex-1 overflow-auto' : 'flex min-h-0 flex-1 flex-col overflow-hidden',
      ]"
    >
      <OPageLockedBody :replace="showsOwnBody"><slot /></OPageLockedBody>
    </OContent>

    <ODrawer
      v-if="isMobile && !!slots.sidebar"
      v-model:open="mobileSidebarOpen"
      side="left"
      size="sm"
      bleed
      seamless
      anchor='[data-drawer-anchor="page-layout-sidebar"]'
      :anchor-edge="sidebarTriggerOwner ? 'bottom' : 'top'"
      data-test="o-page-layout-mobile-sidebar-drawer"
    >
      <div class="flex h-full flex-col overflow-hidden">
        <slot name="sidebar" />
      </div>
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { ref, computed, watch, useSlots, provide, inject, onActivated } from "vue";
import { useRouter } from "vue-router";
// The route view already fades the whole page in, so the body takes only the slide and the header stays still.
import { ENTER_SLIDE as BODY_ENTER } from "@/lib/styles/motion";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import ConstrainedPage from "@/components/common/ConstrainedPage.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OPageLockedBody from "./OPageLockedBody.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useFeatureLock } from "@/composables/useFeatureLock";
import { PAGE_LAYOUT_SIDEBAR_KEY } from "./pageLayoutSidebar";
import { PAGE_HEADING_OWNED_KEY } from "@/lib/core/PageHeader/pageHeading";
import { PAGE_ENTRANCE_KEY } from "./pageEntrance";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";

interface BackTarget {
  /** Optional, as on OPageHeader: without it the button reads plain "Back". */
  label?: I18nText;
  to?: import("vue-router").RouteLocationRaw;
  onClick?: () => void;
  dataTest?: string;
}

const RAIL_WIDTH = 230;

const props = withDefaults(
  defineProps<{
    // Header (from props)
    title?: I18nText;
    subtitle?: I18nText;
    icon?: IconName;
    back?: BackTarget;
    titleDataTest?: string;
    /** Render #header-tabs on a second row below the title (Level-2 module nav). */
    tabsBelow?: boolean;
    /**
     * Forwarded to OPageHeader. Pass "visible" when #title hosts an interactive
     * control (an inline-edited page name) so the <h1> stops clipping it.
     */
    titleOverflow?: "truncate" | "visible";
    /** Forwarded to OPageHeader: desktop renders #actions-overflow before #actions. */
    overflowFirst?: boolean;
    /** Forwarded to OPageHeader: the title keeps a 10rem floor at every width, or its whole text with "content". */
    titleMinWidth?: boolean | "content";
    /** Forwarded to OPageHeader: in a wrapping row the title and its trail keep 24rem. */
    trailMinWidth?: boolean;
    /** Forwarded to OPageHeader: #title-trail sits on the title's own line, above the subtitle. */
    trailInTitle?: boolean;
    /** Forwarded to OPageHeader: the actions take their own line below the xl viewport. */
    wrapBelowXl?: boolean;
    /** Forwarded to OPageHeader: in a wrapping row the trail takes its own line under the title. */
    trailBelow?: boolean;
    /** Forwarded to OPageHeader: folds #actions-overflow on every narrow page. */
    foldNarrow?: boolean;
    // Body
    bleed?: boolean;
    padY?: boolean;
    /** Whole-body scroll (overflow-auto). Default off → fixed flex column so
     *  inner content (table/dashboard) scrolls internally at full height. */
    scroll?: boolean;
    // Sidebar
    sidebarWidth?: number;
    /** The sidebar is the module's section navigation: on phones the page title opens it. */
    sidebarNav?: boolean;
    resizable?: boolean;
    splitterLimits?: [number, number];
    // Reading-column mode
    constrained?: boolean;
    contentSize?: "sm" | "md" | "lg" | "xl";
    contentAlign?: "center" | "start";
    // Header wrapper override (rare)
    headerClass?: string;
  }>(),
  {
    tabsBelow: false,
    overflowFirst: false,
    titleMinWidth: false,
    trailMinWidth: false,
    trailInTitle: false,
    wrapBelowXl: false,
    trailBelow: false,
    foldNarrow: false,
    bleed: false,
    padY: false,
    scroll: false,
    sidebarWidth: RAIL_WIDTH,
    sidebarNav: false,
    resizable: false,
    splitterLimits: () => [0, 400] as [number, number],
    constrained: false,
    contentSize: "lg",
    contentAlign: "center",
    headerClass: undefined,
  },
);

const emit = defineEmits<{
  "update:sidebarWidth": [value: number];
}>();

const slots = useSlots();
const { t } = useI18nTyped();

const pageEntering = inject(PAGE_ENTRANCE_KEY, () => true);
const bodyEnterClass = () => (pageEntering() ? BODY_ENTER : "");
const enterClass = ref(bodyEnterClass());
// A kept-alive return re-inserts the body, which would replay the slide unless the class is dropped first.
onActivated(() => (enterClass.value = bodyEnterClass()));

const { isMobile } = useBreakpoint();
// Not a computed: slots are not reactive, so it is read again on each render.
const showsRail = () => !!slots.sidebar && !isMobile.value;
const mobileSidebarOpen = ref(false);
// Picking a destination from the phone sidebar is the end of that interaction.
const router = useRouter();
watch(
  () => router?.currentRoute?.value?.fullPath,
  () => (mobileSidebarOpen.value = false),
);
// A custom #header may not hold a page title, so only a built-in header claims the h1 for this subtree.
const parentHeadingOwned = inject(PAGE_HEADING_OWNED_KEY, null);
const ownHeadingTag = computed(() => (parentHeadingOwned?.value ? "h2" : "h1"));
provide(
  PAGE_HEADING_OWNED_KEY,
  computed(() => !!parentHeadingOwned?.value || (hasHeader.value && !slots.header)),
);

// Only a sidebar host provides, so a nested sidebar-less layout doesn't shadow its parent's trigger.
const sidebarTriggerOwner = ref<symbol | null>(null);
if (slots.sidebar) {
  provide(PAGE_LAYOUT_SIDEBAR_KEY, {
    owner: sidebarTriggerOwner,
    open: () => (mobileSidebarOpen.value = true),
    nav: props.sidebarNav,
    parent: inject(PAGE_LAYOUT_SIDEBAR_KEY, null),
  });
}

const hasHeader = computed(
  () =>
    !!props.title ||
    !!props.subtitle ||
    !!props.icon ||
    !!props.back ||
    !!slots.header ||
    !!slots.title ||
    !!slots.subtitle ||
    !!slots.actions ||
    !!slots["header-tabs"],
);

// A layout that is only a sidebar shell has its routed child's header inside the body, so that child shows the lock.
const showsOwnBody = computed(() => hasHeader.value || !slots.sidebar);
// A locked page, and the shell around it, shows its license message without the slide so nothing moves while it appears.
const { locked: pageLocked } = useFeatureLock();
const bodyEnter = computed(() => (pageLocked.value ? "" : enterClass.value));

const internalWidth = ref(props.sidebarWidth);

const sidebarVisible = computed(() => internalWidth.value > 0);

// Sync from parent when using v-model:sidebarWidth
watch(
  () => props.sidebarWidth,
  (val) => {
    if (val !== undefined && val !== internalWidth.value) {
      internalWidth.value = val;
    }
  },
);

// Emit to parent on every width change (enables v-model:sidebarWidth)
watch(internalWidth, (val) => {
  emit("update:sidebarWidth", val);
});
</script>
