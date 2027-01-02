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
  OPageHeader — the standard page header used across the app (dashboards,
  pipelines, logs, …). The single header contract (the "TAS law"):

    ROW 1 (fixed h-14, never reflows): module icon tile + <h1> current-item
      title + right-aligned actions.
    ROW 2 (fixed h-5 band): EXACTLY ONE of —
      • Level 2 (list w/ peer sections): peer tabs (#tabs slot).
      • true module index: a plain tagline (`subtitle` prop / #subtitle).
    Tabs XOR tagline — never both at once.

  Sub-navigation (CRUD add/edit, drill-down editors): pass
  `:back="{ label, to|onClick }"` (or the #back slot). On a sub-page the leading
  module-icon TILE is replaced by a Back button (a ‹ chevron in the same 8×8
  footprint) — so a listing page shows the module icon and its add/edit page
  shows a Back button in the exact same spot, with the title's X position
  unchanged.

  NOTE: title/heading font sizes use `!important` because the app defines
  global, *unlayered* h1/h2 rules (styles/app.scss) that otherwise beat
  Tailwind utilities (unlayered CSS wins over layered utilities in v4).

  Props: title | titleDataTest | subtitle | icon | back | tabsBelow
  Slots: title-prefix | title | subtitle | actions | actions-overflow | tabs | back

  #actions-overflow — secondary actions. Inline on desktop; < md they collapse
  behind a single "More" button so the primary ones keep one row.
-->
<template>
  <!-- No overflow-hidden here: it clipped the focus ring of the right-most
       action button. Title overflow is handled by truncate + min-w-0 on the
       title block instead. h-14 gives the header a touch more breathing room. -->
  <!-- The header ALWAYS owns its own bottom divider (border-b, inside its own
       h-15 box so the header is exactly 60px whether it's used directly or via
       OPageLayout). Never wrap it in a bordered div and never hand-draw a
       border-b on a wrapper — that adds a second 1px line and makes the header
       61px on some pages and 60px on others. -->
  <header
    ref="headerEl"
    class="app-page-header px-page-edge border-border-default shrink-0 border-b"
    :data-drawer-anchor="ownsSidebarTrigger ? 'page-layout-sidebar' : undefined"
    :class="ownRow ? 'flex flex-col' : rowClass"
  >
    <!-- Row 1. In two-row mode this is its own flex row; otherwise it collapses
         (display:contents) so the title block + actions stay direct children of
         the header — preserving the original single-row inline-tabs layout. -->
    <div :class="ownRow ? [rowClass, contentSize && SIZE_CLASS[contentSize]] : 'contents'">
      <!-- flex-1 is basis-0, so the min-w floor is what forces the actions to wrap. -->
      <div
        class="flex h-full min-w-0 flex-1 items-center gap-3.25 max-lg:h-auto max-lg:self-stretch max-md:gap-2 @max-4xl/page:h-auto @max-4xl/page:self-stretch"
        :class="[
          trailBelow
            ? 'max-lg:flex-wrap max-lg:gap-y-1 @max-4xl/page:flex-wrap @max-4xl/page:gap-y-1'
            : '',
          trailMinWidth
            ? 'md:max-lg:min-w-96 md:@max-4xl/page:min-w-96'
            : trailBelow
              ? 'max-md:min-w-48 md:max-lg:min-w-72 md:@max-4xl/page:min-w-72'
              : 'md:max-lg:min-w-40 md:@max-4xl/page:min-w-40',
          wrapBelowXl ? 'max-xl:h-auto max-xl:basis-full max-xl:self-stretch' : '',
          trailBelow
            ? ''
            : hasBack() || locked || statusComponent
              ? 'max-md:min-w-40'
              : 'max-md:min-w-24',
          trailBelow || (hasTabs() && !tabsBelow) ? 'max-md:flex-wrap' : 'max-md:flex-nowrap',
        ]"
      >
        <FeatureLockExempt v-if="panelSidebar" as="span" class="contents">
          <OButton
            variant="ghost"
            size="icon-toolbar"
            data-test="o-page-layout-mobile-sidebar-btn"
            :aria-label="t('common.sidePanel')"
            @click="panelSidebar.open()"
          >
            <OIcon name="menu" size="sm" />
          </OButton>
        </FeatureLockExempt>
        <slot name="title-prefix" />

        <!-- Sub-page: the module-icon tile BECOMES a Back button (same 8×8
           footprint, so the title's X never shifts between list and add/edit). -->
        <template v-if="hasBack()">
          <slot name="back">
            <FeatureLockExempt as="span" class="contents">
              <button
                type="button"
                class="rounded-default bg-surface-subtle text-text-body hover:bg-button-ghost-hover-bg focus-visible:ring-focus-ring-accent inline-flex h-9.5 w-9.5 shrink-0 items-center justify-center transition-colors outline-none focus-visible:ring-4 focus-visible:ring-inset"
                :title="backLabel"
                :aria-label="backLabel"
                :data-test="props.back?.dataTest ?? 'app-page-header-back'"
                @click="onBack"
              >
                <OIcon name="chevron-left" size="md" />
              </button>
            </FeatureLockExempt>
          </slot>
        </template>

        <!-- Listing/index page: the module icon tile. -->
        <span
          v-else-if="icon"
          class="rounded-default bg-tabs-active-bg text-tabs-active-text inline-flex h-9.5 w-9.5 shrink-0 items-center justify-center max-md:hidden"
          aria-hidden="true"
        >
          <OIcon :name="icon" size="md" />
        </span>

        <!-- shrink-0 keeps a short static title from being squeezed by tabs.
             An interactive title (titleOverflow="visible") holds a real name
             that can be long, so it may instead consume the free space in the
             row and only ellipsise once genuinely out of room. -->
        <!-- The row is sized by its container, not the viewport, so the tab-less title stays shrinkable at every width. -->
        <div
          class="flex min-w-0 flex-col justify-center"
          :class="[
            trailBelow
              ? 'max-lg:flex-1 max-lg:basis-0 @max-4xl/page:flex-1 @max-4xl/page:basis-0'
              : '',
            titleOverflow === 'visible' || titleMinWidth === 'content'
              ? ''
              : hasTabs() && !tabsBelow
                ? 'shrink-0 max-md:shrink'
                : statusComponent
                  ? ''
                  : 'md:max-lg:min-w-32 md:@max-4xl/page:min-w-32',
            titleMinWidth === 'content' ? 'shrink-0' : titleMinWidth ? 'min-w-40' : '',
          ]"
        >
          <div
            class="flex min-w-0 items-center gap-1.5"
            :class="[
              trailInTitle ? 'max-lg:flex-wrap @max-4xl/page:flex-wrap' : '',
              trailInTitle && wrapBelowXl ? 'max-xl:flex-wrap' : '',
            ]"
          >
            <component
              :is="headingTag"
              v-if="titleOverflow === 'visible'"
              class="text-text-heading min-h-6 min-w-0 text-base! leading-[1.45]! font-semibold! tracking-[-0.02em]!"
              :data-test="titleDataTest"
            >
              <slot name="title">{{ title }}</slot>
            </component>
            <OTruncatedText
              v-else
              :as="headingTag"
              :lines="isMobile ? 2 : 1"
              class="text-text-heading min-h-6 min-w-0 text-base! leading-[1.45]! font-semibold! tracking-[-0.02em]! wrap-anywhere"
              :data-test="titleDataTest"
            >
              <slot name="title">{{ title }}</slot>
            </OTruncatedText>
            <!-- The module's sections open from its title, so a phone shows one menu button: the app's. -->
            <FeatureLockExempt v-if="navSidebar" as="span" class="contents">
              <OButton
                variant="ghost"
                size="icon-xs-sq"
                class="shrink-0"
                data-test="o-page-layout-mobile-nav-btn"
                :aria-label="t('common.showSections')"
                @click="navSidebar.open()"
              >
                <OIcon name="expand-more" size="sm" />
              </OButton>
            </FeatureLockExempt>
            <span
              v-if="locked"
              role="img"
              :aria-label="lockedLabel"
              class="lock-chip inline-flex shrink-0"
              data-test="app-page-header-locked"
            >
              <OIcon name="lock" size="sm" />
              <OTooltip :content="lockedLabel" />
            </span>
            <slot v-if="trailInTitle" name="title-trail" />
          </div>
          <!-- A page without a subtitle centres its title lower than one with a subtitle. -->
          <OText
            v-if="hasSubtitle()"
            variant="meta"
            as="div"
            class="flex min-w-0 items-center max-md:hidden"
            :class="trailInTitle ? 'mt-1 min-h-5' : '-mt-0.5 h-5'"
          >
            <slot name="subtitle">
              <!-- leading-normal (not the meta variant's leading-none): truncate
                 sets overflow:hidden, and a 1em line box clips descenders
                 (g/y/p). The h-5 band + items-center leaves room for it. -->
              <OTruncatedText class="leading-normal">{{ subtitle }}</OTruncatedText>
            </slot>
          </OText>
        </div>

        <!-- Inline content placed immediately after the title block (e.g. a name
           input on create pages). Renders between title text and tabs/actions. -->
        <div
          v-if="trailBelow && !trailInTitle && $slots['title-trail']"
          class="contents min-w-0 items-center gap-2 max-lg:order-1 max-lg:flex max-lg:basis-full max-lg:flex-wrap @max-4xl/page:order-1 @max-4xl/page:flex @max-4xl/page:basis-full @max-4xl/page:flex-wrap"
        >
          <slot name="title-trail" />
        </div>
        <slot v-else-if="!trailInTitle" name="title-trail" />

        <!-- A status arrives after paint; while the row wraps it takes width from the title, so the row never wraps or grows for it. One element moved by order keeps an open card open. -->
        <span v-if="statusComponent" :class="statusClass()">
          <component :is="statusComponent" :compact="rowWraps" />
        </span>

        <!-- Module tabs (Level-2 nav), inline to the right of the title.
           Two-row mode renders them as a full-width strip below instead. -->
        <div
          v-if="hasTabs() && !tabsBelow"
          class="flex h-full min-w-0 flex-1 items-center max-md:h-auto max-md:basis-full max-md:flex-wrap"
        >
          <slot name="tabs" />
        </div>
      </div>

      <!-- max-w-full + shrink let the group, and a wrapper inside it, wrap within the row instead of running off-screen; phone date pickers go icon-only to share the title row. -->
      <div
        v-if="hasActions() || hasActionsOverflow()"
        class="flex shrink-0 items-center gap-2 max-lg:ms-auto max-md:max-w-full max-md:shrink max-md:flex-wrap max-md:justify-end @max-4xl/page:ms-auto @max-4xl/page:max-w-full @max-4xl/page:shrink @max-4xl/page:flex-wrap @max-4xl/page:justify-end max-md:[&_.date-time-label]:hidden max-lg:[&>div]:max-w-full max-lg:[&>div]:flex-wrap max-lg:[&>div]:justify-end @max-4xl/page:[&>div]:max-w-full @max-4xl/page:[&>div]:flex-wrap @max-4xl/page:[&>div]:justify-end"
        :class="wrapBelowXl ? 'max-xl:ms-auto' : ''"
      >
        <slot
          v-if="hasActionsOverflow() && !foldOverflow && overflowFirst"
          name="actions-overflow"
        />
        <slot name="actions" />

        <template v-if="hasActionsOverflow()">
          <slot v-if="!foldOverflow && !overflowFirst" name="actions-overflow" />
          <ODropdown v-else-if="foldOverflow" side="bottom" align="end">
            <template #trigger>
              <OButton
                variant="outline"
                size="icon-toolbar"
                data-test="app-page-header-more-btn"
                :aria-label="t('common.more')"
              >
                <OIcon name="more-vert" size="sm" />
              </OButton>
            </template>
            <div class="flex max-w-56 flex-wrap gap-2 p-1.5">
              <slot name="actions-overflow" />
            </div>
          </ODropdown>
        </template>
      </div>
    </div>

    <!-- Row 2: full-width section-tab strip (prototype's two-row header). The
         header draws its own bottom divider (see the border-b on <header> above)
         whenever it has tabs, and OTabs draws its active underline flush at its
         bottom edge — so the underline lands exactly on that divider with no
         margin hacks and no consumer-drawn border. The -mt-2 pulls the tab row up
         into the title row's slack so the overall header height stays compact. -->
    <div v-if="hasTabs() && tabsBelow" class="-mt-2 max-lg:-mt-1 @max-4xl/page:-mt-1">
      <slot name="tabs" />
    </div>
  </header>
</template>

<script setup lang="ts">
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  Comment,
  Text,
  computed,
  inject,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  useSlots,
} from "vue";
import { useRouter } from "vue-router";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useFeatureLock, useFeatureNames } from "@/composables/useFeatureLock";
import {
  PAGE_LAYOUT_SIDEBAR_KEY,
  type PageLayoutSidebarContext,
} from "@/lib/core/PageLayout/pageLayoutSidebar";
import { PAGE_HEADING_OWNED_KEY } from "@/lib/core/PageHeader/pageHeading";
import { usePageHeaderStatusHost } from "@/lib/core/PageHeader/pageHeaderStatus";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";

interface BackTarget {
  /** Optional; button falls back to plain "Back" aria-label when omitted. */
  label?: I18nText;
  to?: import("vue-router").RouteLocationRaw;
  onClick?: () => void;
  dataTest?: string;
}

const props = withDefaults(
  defineProps<{
    title?: I18nText;
    /** Optional data-test attribute rendered on the <h1>, so consumers can
     *  drop the #title slot (whose only purpose was attaching a test hook). */
    titleDataTest?: string;
    subtitle?: I18nText;
    icon?: IconName;
    /** Overlay/dialog back-pill ("‹ {label}") shown leading, before the icon. */
    back?: BackTarget;
    /** Render the #tabs slot as a full-width strip below row 1 (prototype's
     *  two-row header) instead of inline beside the title. */
    tabsBelow?: boolean;
    /**
     * The <h1> clips its content by default (truncate → overflow:hidden), which
     * is right for text but wrong when the #title slot hosts an interactive
     * control: it would swallow that control's focus ring and any message it
     * floats below itself. Pass "visible" in that case — the slot content then
     * owns its own overflow (an inline-edited page name does exactly this).
     */
    titleOverflow?: "truncate" | "visible";
    /** Render #actions-overflow BEFORE #actions on desktop, so a trailing primary CTA stays last. */
    overflowFirst?: boolean;
    /** Keep the title at least 10rem wide at every width, for a #title-trail that competes for the row; "content" keeps a short fixed title whole so the trail shrinks instead. */
    titleMinWidth?: boolean | "content";
    /** In a wrapping row, give the title and its #title-trail 24rem, so the actions wrap below instead of squeezing the trail. */
    trailMinWidth?: boolean;
    /** Put #title-trail on the title's own line, above the subtitle, instead of beside both. */
    trailInTitle?: boolean;
    /** In a wrapping row the #title-trail takes its own line under the title, for a trail of several chips. */
    trailBelow?: boolean;
    /** Fold #actions-overflow into the ⋮ menu on every narrow page, not only phones. */
    foldNarrow?: boolean;
    /** Put the actions on their own line below the xl viewport, for a subtitle too dense to share the row. */
    wrapBelowXl?: boolean;
    /** Ends the title row at this reading-column width (ConstrainedPage's scale); the border still spans the header. */
    contentSize?: "sm" | "md" | "lg" | "xl";
    /** Set by OPageLayout for its own header; otherwise a header inside another page's body is an h2. */
    headingTag?: "h1" | "h2";
  }>(),
  {
    title: raw(""),
    subtitle: raw(""),
    titleOverflow: "truncate",
    overflowFirst: false,
    titleMinWidth: false,
    trailMinWidth: false,
    trailInTitle: false,
    trailBelow: false,
    foldNarrow: false,
    wrapBelowXl: false,
  },
);

// The same widths as ConstrainedPage and OSaveBar, so the actions end where the form column ends.
const SIZE_CLASS = {
  sm: "max-w-2xl",
  md: "max-w-3xl",
  lg: "max-w-5xl",
  xl: "max-w-7xl",
} as const;
const ownRow = computed(() => props.tabsBelow || !!props.contentSize);
// Fixed h-15 so h-full slot content (inline tabs, dividers) spans the row; < lg it may wrap.
// The @page half repeats the max-lg half against the page container: a wide viewport whose content column is narrow collapses the same way.
const ROW_CLASS =
  "flex items-center justify-between gap-4 max-md:gap-x-2 max-lg:h-auto max-lg:min-h-15 max-lg:flex-wrap max-lg:gap-y-1 max-lg:py-1.5 @max-4xl/page:h-auto @max-4xl/page:min-h-15 @max-4xl/page:flex-wrap @max-4xl/page:gap-y-1 @max-4xl/page:py-1.5";
const rowClass = computed(() => [
  // A subtitle under a title with its own trail can wrap, so that row grows instead of overlapping.
  props.trailInTitle ? "min-h-15 py-1.25" : "h-15",
  ROW_CLASS,
  props.wrapBelowXl
    ? "max-xl:h-auto max-xl:min-h-15 max-xl:flex-wrap max-xl:gap-y-1 max-xl:py-1.5"
    : "",
]);
// Tailwind's `4xl` container width, the `@max-4xl/page` threshold above.
const PAGE_WRAP_REM = 56;

const router = useRouter();
const slots = useSlots();
const { t } = useI18nTyped();
const { featureName } = useFeatureNames();
const { isMobile, lgUp } = useBreakpoint();
const { locked, feature: lockedFeature } = useFeatureLock();
const lockedLabel = computed(() =>
  t("featureLock.headerLocked", {
    feature: raw(
      lockedFeature.value ? (featureName(lockedFeature.value) ?? lockedFeature.value) : "",
    ),
  }),
);

const headingOwned = inject(PAGE_HEADING_OWNED_KEY, null);
const headingTag = computed(() => props.headingTag ?? (headingOwned?.value ? "h2" : "h1"));

// The first header inside sidebar layouts carries their phone triggers, saving each layout a row.
const layoutSidebar = inject(PAGE_LAYOUT_SIDEBAR_KEY, null);
const sidebarChain: PageLayoutSidebarContext[] = [];
for (let c = layoutSidebar; c; c = c.parent) sidebarChain.push(c);
const sidebarClaim = Symbol("page-header");
const claimSidebarTrigger = () => {
  for (const c of sidebarChain) if (c.owner.value === null) c.owner.value = sidebarClaim;
};
const releaseSidebarTrigger = () => {
  for (const c of sidebarChain) if (c.owner.value === sidebarClaim) c.owner.value = null;
};
onMounted(claimSidebarTrigger);
onActivated(claimSidebarTrigger);
onBeforeUnmount(releaseSidebarTrigger);
onDeactivated(releaseSidebarTrigger);
const ownedSidebars = computed(() =>
  isMobile.value ? sidebarChain.filter((c) => c.owner.value === sidebarClaim) : [],
);
const ownsSidebarTrigger = computed(() => ownedSidebars.value.length > 0);
const navSidebar = computed(() => ownedSidebars.value.find((c) => c.nav) ?? null);
const panelSidebar = computed(() => ownedSidebars.value.find((c) => !c.nav) ?? null);

const headerEl = ref<HTMLElement | null>(null);
const statusComponent = usePageHeaderStatusHost(headerEl);

// The status follows the row's own wrap condition (viewport or page container), so it never wraps onto a line of its own.
const pageNarrow = ref(false);
let pageObserver: ResizeObserver | null = null;
onMounted(() => {
  const page = headerEl.value?.closest<HTMLElement>('[class~="@container/page"]');
  if (!page || typeof ResizeObserver === "undefined") return;
  const measure = () => {
    // A hidden or not yet laid out page measures 0, which says nothing about its width.
    if (!page.clientWidth) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    pageNarrow.value = page.clientWidth < PAGE_WRAP_REM * rem;
  };
  measure();
  pageObserver = new ResizeObserver(measure);
  pageObserver.observe(page);
});
onBeforeUnmount(() => pageObserver?.disconnect());
const rowWraps = computed(() => !lgUp.value || pageNarrow.value);
const foldOverflow = computed(() => isMobile.value || (props.foldNarrow && rowWraps.value));

// A slot passed with an always-present <template> but a falsy inner v-if still
// yields a comment placeholder node — so checking `$slots.x` is truthy even
// when there's nothing to show. Detect *real* content instead, so we never
// render an empty subtitle band / tabs strip / actions group.
const slotHasContent = (name: string): boolean => {
  const fn = slots[name];
  if (!fn) return false;
  return fn().some((node) => {
    if (node.type === Comment) return false;
    if (node.type === Text) return typeof node.children === "string" && node.children.trim() !== "";
    return true;
  });
};

// Plain functions, not computed: a slot's content can start absent and
// arrive later (e.g. a subtitle gated on data that is still loading), but
// `useSlots()` is not a tracked reactive dependency, so a `computed` here
// would cache that first, empty answer and never re-run once the real
// content shows up. Calling these from the template re-checks on every
// render instead, which is exactly when the answer can have changed.
const hasSubtitle = (): boolean => Boolean(props.subtitle) || slotHasContent("subtitle");
const hasTabs = (): boolean => slotHasContent("tabs");
const hasActions = (): boolean => slotHasContent("actions");
const hasActionsOverflow = (): boolean => slotHasContent("actions-overflow");
const hasBack = (): boolean => Boolean(props.back) || slotHasContent("back");
// On one row the status sits last in the title block, at the actions' own gap from them.
const statusClass = (): string[] => [
  "flex shrink-0 items-center",
  rowWraps.value ? "" : "order-last ms-auto",
  !rowWraps.value && (hasActions() || hasActionsOverflow()) ? "-me-2" : "",
];
const backLabel = computed(() =>
  props.back?.label ? t("common.backTo", { label: props.back.label }) : t("common.back"),
);

const onBack = () => {
  if (props.back?.onClick) props.back.onClick();
  else if (props.back?.to) router.push(props.back.to);
};
</script>
