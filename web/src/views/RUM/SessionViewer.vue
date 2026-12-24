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

<template>
  <OPageLayout
    class="qp-2"
    :back="{
      label: t('rum.sessionReplay'),
      onClick: () => router.back(),
      dataTest: 'session-viewer-back-btn',
    }"
    bleed
  >
    <template #title>
      <span class="inline-flex max-w-full min-w-0 items-center gap-2">
        <OTruncatedText>{{
          sessionDetails.id ? raw(sessionDetails.id) : t("rum.sessionReplay")
        }}</OTruncatedText>
        <OBadge
          v-if="isLive && loadState !== 'error'"
          variant="success"
          size="sm"
          dot
          class="shrink-0"
          data-test="session-viewer-live-badge"
          >{{ t("rum.sessionReplayLiveBadge") }}</OBadge
        >
      </span>
    </template>
    <template v-if="!sessionNotFound" #subtitle>
      <div
        class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
        data-test="session-viewer-subtitle"
      >
        <div class="flex min-w-0 items-center gap-1.5 text-xs">
          <OIcon name="language" size="sm" />
          <OTruncatedText>{{ sessionDetails.ip }}</OTruncatedText>
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-xs">
          <OIcon name="calendar-month" size="sm" />
          <OTruncatedText>{{ sessionDetails.date }}</OTruncatedText>
        </div>
        <div
          v-if="sessionDetails.duration"
          class="flex min-w-0 items-center gap-1.5 text-xs"
          data-test="session-viewer-duration"
        >
          <OIcon name="access-time" size="sm" />
          <OTruncatedText>{{ sessionDetails.duration }}</OTruncatedText>
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-xs">
          <OIcon name="person" size="sm" />
          <OTruncatedText>{{
            sessionDetails.user_label || t("common.unknownUser")
          }}</OTruncatedText>
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-xs">
          <OIcon name="location-on" size="sm" />
          <OTruncatedText>{{ sessionDetails.city }}, {{ sessionDetails.country }}</OTruncatedText>
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-xs">
          <OIcon name="settings" size="sm" />
          <OTruncatedText data-test="session-viewer-browser-os">{{ browserOs }}</OTruncatedText>
        </div>
        <div
          v-if="frustrationCount > 0"
          class="flex items-center truncate text-xs"
          :title="
            t('rum.frustrationSignalsDetected', { count: frustrationCount }, frustrationCount)
          "
          data-test="session-viewer-frustration-summary"
        >
          <OIcon
            name="sentiment-very-dissatisfied"
            size="sm"
            class="text-severity-warning-color pe-1"
            data-test="frustration-summary-icon"
          />
          <span
            class="text-severity-warning-color font-semibold"
            data-test="frustration-summary-text"
            >{{ t("rum.frustration", { count: frustrationCount }, frustrationCount) }}</span
          >
        </div>
      </div>
    </template>
    <template v-if="!sessionNotFound" #actions>
      <SessionCrossLinks
        field-name="session_id"
        :field-value="sessionId"
        :range="sessionLinkRange"
      />
      <OButton
        variant="outline"
        size="sm"
        icon-left="grid-on"
        :disabled="heatmapOpening"
        data-test="session-viewer-view-heatmap-btn"
        @click="openSessionHeatmap(String(getSessionId), viewerStartUs)"
      >
        {{ t("rum.heatmap.viewHeatmap") }}
        <OTooltip :content="t('rum.heatmap.viewHeatmapTip')" side="bottom" />
      </OButton>
      <ShareButton
        data-test="session-viewer-share-link-btn"
        :url="shareUrl"
        variant="outline"
        size="icon-toolbar"
      />
    </template>
    <OBanner
      v-if="analyticsContext && !sessionNotFound"
      variant="info"
      dense
      class="mx-page-edge my-1"
      :content="
        analyticsContext.step
          ? t('rum.analytics.viewer.droppedAfter', {
              step: analyticsContext.step,
              label: raw(analyticsContext.label),
            })
          : t('rum.analytics.viewer.fromAnalytics', { label: raw(analyticsContext.label) })
      "
      data-test="session-viewer-analytics-context"
    >
      <template #actions>
        <OButton
          variant="ghost"
          size="sm"
          icon-left="arrow-back"
          data-test="session-viewer-analytics-back-btn"
          @click="router.back()"
          >{{ t("rum.analytics.viewer.back") }}</OButton
        >
      </template>
    </OBanner>
    <OEmptyState
      v-if="sessionNotFound"
      size="hero"
      illustration="no-results"
      :title="t('rum.noReplayRecordedTitle')"
      :description="t('rum.noReplayRecordedMessage', { id: sessionId })"
      data-test="session-viewer-no-replay"
    />
    <div
      v-else-if="eventsOnly"
      class="bg-card-glass-bg flex min-h-0 w-full flex-1 flex-col overflow-hidden"
      data-test="session-viewer-events-only"
    >
      <OBanner
        variant="warning"
        dense
        class="mx-page-edge my-1"
        :content="t('rum.analytics.viewer.eventsOnly')"
      />
      <PlayerEventsSidebar
        :events="segmentEvents"
        :sessionDetails="sessionDetails"
        :session-id="sessionId"
        :current-time="currentTime"
        :start-time="sessionState.data.selectedSession?.start_time || 0"
        :end-time="sessionState.data.selectedSession?.end_time || 0"
        :rum-window-us="rumWindowUs"
        :marked-timestamps="markedTimestamps"
        :loading="eventsLoading"
        @event-emitted="handleSidebarEvent"
        class="min-h-0 flex-1"
      />
    </div>
    <div
      v-else
      class="bg-card-glass-bg flex h-[calc(100%-3.125)]! min-h-0 w-full flex-1 overflow-hidden"
    >
      <OSplitter
        v-model="splitterSize"
        :limits="SPLITTER_LIMITS"
        unit="px"
        class="h-full w-full"
        separatorClass="bg-card-glass-border w-px! hover:bg-theme-accent"
      >
        <template #before>
          <div class="flex h-full min-h-0 flex-col">
            <div
              v-if="segmentNotice"
              class="bg-card-glass-bg text-text-secondary border-card-glass-border border-b px-3 py-1 text-xs"
              data-test="session-viewer-segment-notice"
            >
              {{ segmentNotice }}
            </div>
            <div
              v-if="lateRows"
              class="bg-card-glass-bg text-text-secondary border-card-glass-border flex items-center gap-2 border-b px-3 py-1 text-xs"
              data-test="session-viewer-late-rows-notice"
            >
              <span class="min-w-0 flex-1">{{ t("rum.sessionReplayLateRows") }}</span>
              <OButton
                variant="outline"
                size="xs"
                data-test="session-viewer-late-rows-reload"
                @click="reloadPage"
                >{{ t("rum.sessionReplayReload") }}</OButton
              >
            </div>
            <div
              v-if="tabNotice"
              class="bg-card-glass-bg text-text-secondary border-card-glass-border border-b px-3 py-1 text-xs"
              data-test="session-viewer-tab-notice"
            >
              {{ tabNotice }}
            </div>
            <!-- Mobile SDKs record wireframes (not a DOM); play them with the wireframe
                 player. Browser sessions use the rrweb-based VideoPlayer. -->
            <MobileSessionPlayer
              v-if="isMobileReplay"
              ref="mobilePlayerRef"
              v-bind="playerBindings"
              v-model:speed="replaySpeed"
              v-model:skip-inactivity="replaySkipInactivity"
              v-model:intent="replayIntent"
              :timeline="mobileTimeline"
              :events="segmentEvents"
              :is-loading="segmentsLoading"
              :image-resources="imageResources"
              class="min-h-0 flex-1"
              @ready="handlePlayerReady"
              @seek-request="requestSeek"
              @retry="handleRetry"
              @playback-state="playerPlaybackState = $event"
            />
            <VideoPlayer
              v-else
              ref="videoPlayerRef"
              v-bind="playerBindings"
              v-model:speed="replaySpeed"
              v-model:skip-inactivity="replaySkipInactivity"
              v-model:intent="replayIntent"
              :events="segmentEvents"
              :segments="segments"
              :is-loading="segmentsLoading"
              :single-snapshot="singleSnapshot"
              :watermark="replayWatermark"
              :anchor-moved-for-tabs="anchorMovedForTabs"
              :view-ends="replayViewEnds"
              class="min-h-0 flex-1"
              @ready="handlePlayerReady"
              @seek-request="requestSeek"
              @retry="handleRetry"
              @playback-state="playerPlaybackState = $event"
              @loaded-end-change="playerLoadedEndMs = $event"
              @segments-taken="playerTakenCount = $event"
              @tab-notice="tabNotice = $event"
            />
          </div>
        </template>
        <template #after>
          <PlayerEventsSidebar
            :events="segmentEvents"
            :sessionDetails="sessionDetails"
            :session-id="sessionId"
            :current-time="currentTime"
            :start-time="sessionState.data.selectedSession?.start_time || 0"
            :end-time="sessionState.data.selectedSession?.end_time || 0"
            :rum-window-us="rumWindowUs"
            :marked-timestamps="markedTimestamps"
            :loading="eventsLoading"
            @event-emitted="handleSidebarEvent"
            class="h-full"
          />
        </template>
      </OSplitter>
    </div>

    <!-- Event Detail Drawer -->
    <EventDetailDrawer
      v-model="showEventDetailDrawer"
      :event="selectedEvent"
      :raw-event="selectedRawEvent"
      :session-id="sessionId"
      :session-details="sessionDetails"
    />
  </OPageLayout>
</template>

<script lang="ts" setup>
import PlayerEventsSidebar from "@/components/rum/PlayerEventsSidebar.vue";
import VideoPlayer from "@/components/rum/VideoPlayer.vue";
import MobileSessionPlayer from "@/components/rum/MobileSessionPlayer.vue";
import {
  buildMobileTimeline,
  imageResourceIds,
  isMobileReplaySource,
  type MobileTimeline,
} from "@/composables/rum/useMobileSessionReplay";
import EventDetailDrawer from "@/components/rum/EventDetailDrawer.vue";
import { cloneDeep } from "lodash-es";
import { computed, onBeforeMount, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useRouter } from "vue-router";
import { watchDebounced } from "@vueuse/core";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import searchService from "@/services/search";
import useQuery from "@/composables/useQuery";
import useSessionsReplay, {
  createEmptySessionReplaySelection,
} from "@/composables/useSessionReplay";
import usePerformance from "@/composables/rum/usePerformance";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import useStreams from "@/composables/useStreams";
import { browserOsLabel } from "@/utils/rum/browserOs";
import { sessionEventsProbeSql, type StepKind } from "@/utils/rum/productAnalyticsQueries";
import { MAX_KEY_LENGTH } from "@/utils/rum/productAnalyticsModel";
import ShareButton from "@/components/common/ShareButton.vue";
import SessionCrossLinks from "@/components/rum/SessionCrossLinks.vue";
import useRum from "@/composables/rum/useRum";
import useSessionHeatmap from "@/composables/rum/useSessionHeatmap";
import analytics from "@/services/product_analytics";

import { formatDate } from "@/utils/date";
import {
  b64EncodeUnicode,
  durationFormatter,
  generateTraceContext,
  getUUID,
} from "@/utils/zincutils";
import { sqlEquals, sqlIn } from "@/utils/query/sqlFilterBuilder";
import {
  firstRumEventIdentity,
  resolveRumSessionUserLabel,
  type RumSessionUserIdentity,
} from "@/utils/rum/sessionUserIdentity";
import { collapseViewDocuments } from "@/utils/rum/viewDocuments";
import { RUM_CORRELATION_TRACES_STREAM, normalizeTraceId, rumField } from "@/utils/rum/fields";
import useCorrelatedTracesStream, {
  type TraceLocation,
  type TraceLocationsOutcome,
} from "@/composables/rum/useCorrelatedTracesStream";
import {
  batchWindowUs,
  entryLookup,
  isCompleteResponse,
  isSkewed,
  newestArrivalMs,
  nextServerColumns,
  recordFailure,
  recordSpans,
  serverAskDue,
  serverColumnSets,
  serverColumnsKey,
  serverSpansSql,
  widenWindowUs,
  type FailedRequestTimes,
  type ServerLookupView,
  type ServerStatusEntry,
} from "@/utils/rum/serverStatus";
import useHttpStreaming from "@/composables/useStreamingSearch";
import {
  dedupManifest,
  lastEndByView,
  trimBeforeReplayStart,
  segmentId,
  replayWatermark as watermarkFor,
  selectInitialWindow,
  snapshotStarts,
  summarizeManifest,
  type ManifestEntry,
  type ManifestSummary,
} from "@/utils/rum/sessionReplayManifest";
import {
  isBeforeRun,
  isCoveredBrowser,
  isCoveredMobile,
  type RunCoverage,
} from "@/utils/rum/sessionReplaySeekPlan";
import { createActivityTimer } from "@/utils/activityTimer";
import {
  appendableIndexes,
  createLoaderState,
  createQueryError,
  extendLoaderState,
  failBatch,
  FIRST_BYTE_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  isFetchable,
  isSettled,
  markInFlight,
  markSkipped,
  markStored,
  networkSkippedIndexes,
  requeueNetworkSkips,
  settleBatch,
  withRetries,
  type LoaderState,
  type RetryOptions,
} from "@/utils/rum/sessionReplayLoader";
import { SESSION_REPLAY_RESOURCES_STREAM } from "@/utils/internalStreams";
import { MAX_IN_FLIGHT, nextBatches } from "@/utils/rum/sessionReplayLoadPlan";
import {
  LIVE_OVERLAP_US,
  LIVE_POLL_MS,
  errorLogKey,
  eventKey,
  isSessionLive,
  mergeManifestTail,
  raiseUpperTs,
  shouldStopLive,
} from "@/utils/rum/sessionReplayLive";
import {
  expectsMoreData,
  type LoadState,
  type LoadedRange,
  type PlaybackState,
  type ReplayIntent,
  type SkipMarker,
} from "@/utils/rum/sessionReplayTimeline";

interface ReplayRun {
  runId: number;
  anchorIndex: number;
  appendedThroughIndex: number;
}

interface QueryWindow {
  start: number;
  end: number;
}

// The page cap only exists to stop a bad response looping forever.
const SEGMENT_PAGE_SIZE = 1000;
const MAX_SEGMENT_PAGES = 50;
const DAY_US = 86_400_000_000;
const SECOND_US = 1_000_000;
// Events flush in independent 30 s batches plus retry backoff, so their window runs a minute either side of the replay rows.
const EVENTS_TAIL_US = 60_000_000;
const DEFAULT_LOOKUP_US = 30 * DAY_US;
// The SDK skips re-sending an image for 30 days, so a later session's image can sit that far back.
const IMAGE_LOOKBACK_US = 31 * DAY_US;
// Image rows are stamped at receive time, so late uploads land shortly after the session's last row.
const IMAGE_END_GRACE_US = 5 * 60 * SECOND_US;
const IMAGE_ID_CHUNK = 100;
// An image can be searchable only after the segment that references it, so unresolved ids are asked again.
const IMAGE_RETRY_DELAYS_MS = [2000, 5000, 15000];
const IMAGE_MAX_LOOKUPS = IMAGE_RETRY_DELAYS_MS.length + 1;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const WATCHDOG_MS = 2000;
const EVENTS_PAGE_SIZE = 150;
const RUM_EVENT_TYPES = ["action", "view", "error", "resource"];
const MAX_EVENT_PAGES = 50;
// The server status lookup for failed requests; its pure part is in utils/rum/serverStatus.
const SERVER_STATUS_BATCH = 200;
const SERVER_SPAN_PAGE_SIZE = 1000;
const MAX_SERVER_SPAN_PAGES = 5;
const SEARCH_STREAM_NOT_FOUND = 20002;
const EMPTY_TIMELINE: MobileTimeline = Object.freeze({
  records: [],
  startTime: 0,
  endTime: 0,
  duration: 0,
});

const defaultEvent = {
  id: "",
  event_id: "",
  type: "",
  name: "",
  timestamp: 0,
  relativeTime: 0,
  displayTime: "",
  loading_time: "",
  loading_type: "",
  user: {} as Record<string, any>,
  frustration_type: null as string | null,
  frustration_types: [] as string[],
};

const sessionId = ref("1");
const currentTime = ref(0);
const router = useRouter();
const store = useStore();
const { t } = useI18nTyped();
const { shareUrl } = useRum();
const isLoading = ref<boolean[]>([]);
const { buildQueryPayload } = useQuery();
const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
// shallowRef: these hold whole replay segments, and deep reactivity over them is the load cost.
const segments = shallowRef<any[]>([]);
const segmentEvents = shallowRef<any[]>([]);
// Dedicated to the replay-segment fetch, initialised true so the mobile player shows a
// loading state from first paint. The shared isLoading counter can't be used here: it
// dips back to 0 in the gap between getSession() resolving and getSessionSegments()
// starting, which is exactly the moment the mobile player mounts — that dip is what let
// the "No session replay available" empty state flash before the segments arrived.
const segmentsLoading = ref(true);
const eventsLoading = ref(true);
const manifest = shallowRef<ManifestEntry[]>([]);
const manifestSummary = ref<ManifestSummary | null>(null);
const run = shallowRef<ReplayRun>({ runId: 0, anchorIndex: 0, appendedThroughIndex: -1 });
const loadState = ref<LoadState>("loading");
const retryAttempt = ref(0);
const storedRecords = ref(0);
// Loader state lives outside Vue for speed; this counter is what tells the band and chip it moved.
const loaderVersion = ref(0);
const pendingSeekMs = ref<number | null>(null);
const playerReady = ref(false);
const playerLoadedEndMs = ref<number | null>(null);
// The browser player converts appended segments asynchronously, so the run record runs ahead of what it can show.
const playerTakenCount = ref(0);
const playerPlaybackState = ref<PlaybackState>("loading");
const replayIntent = ref<ReplayIntent>("pause");
const replaySpeed = ref<number | undefined>(undefined);
const replaySkipInactivity = ref<boolean | undefined>(undefined);
// A target before the window can never be reached, because the background loader only moves forward.
const unreachableSeek = ref(false);
const sessionNotFound = ref(false);
const sessionLoadFailed = ref(false);
// Background batches outlive a route change; without this they keep pushing into a dead tree.
let cancelled = false;
let loader: LoaderState = createLoaderState(0);
let segmentIds: string[] = [];
let indexById = new Map<string, number>();
const bodyStore = new Map<string, any>();
// Segments the player stepped past as skip markers stay gaps in this run even if a retry fetches them later.
const skipAppended = new Set<number>();
const liveTraceIds = new Set<string>();
let inFlightBatches = 0;
// Keyed by a batch's first index, so the overlay shows the worst retry among the batches in flight.
const batchAttempts = new Map<number, number>();
let watchdog: ReturnType<typeof setInterval> | null = null;
// Server-time upper bound for body queries; it only moves forward, and never from the viewer's clock.
let upperTs = 0;
const isLive = ref(false);
const lateRows = ref(false);
let liveTimer: ReturnType<typeof setTimeout> | null = null;
let livePolling = false;
let lastNewIdAtMs = 0;
let lastEventsTs = 0;
let lastLogsTs = 0;
let rumLogLookup: Promise<StreamLookup> | null = null;
let rumLogListRefreshed = false;
// Formatted events by stream key, so a poll overlapping the last one adds nothing twice.
const rumEvents = new Map<string, any>();
const logEvents = new Map<string, any>();
const rumEventArrivals = new Map<string, number>();
// The raw failed-request rows by event key, so a finished lookup can re-format them.
const failedRequestRows = new Map<string, any>();

// Keyed by canonical trace id; an id without an entry has no answer yet.
const serverStatusByTrace = new Map<string, ServerStatusEntry>();
// When this viewer first saw each trace id; it caps a trace's age against a staff clock that runs fast.
const serverFirstSeen = new Map<string, number>();
const eventsOnly = ref(false);
// The Traces tab searches _rumdata by arrival time: a batch uploaded after the last device-clock event is still found.
const rumWindowUs = ref<QueryWindow | null>(null);

// Mobile sessions carry wireframe records (source: react-native/ios/android) → the
// wireframe player; browser sessions use the rrweb VideoPlayer.
const isMobileReplay = computed(() =>
  isMobileReplaySource(sessionState.data.selectedSession?.source),
);
const { sessionState } = useSessionsReplay();
const videoPlayerRef = ref<any>(null);
const mobilePlayerRef = ref<any>(null);
const SPLITTER_STORAGE_KEY = "o2.rum.sessionReplay.splitterWidth";
const SPLITTER_LIMITS: [number, number] = [200, 1400];
const SPLITTER_DEFAULT = 600;

// Storage can throw (private mode); the default width is a fine fallback.
function readSplitterWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(SPLITTER_STORAGE_KEY) ?? NaN);
    if (!Number.isFinite(stored)) return SPLITTER_DEFAULT;
    return Math.min(Math.max(stored, SPLITTER_LIMITS[0]), SPLITTER_LIMITS[1]);
  } catch {
    return SPLITTER_DEFAULT;
  }
}

const splitterSize = ref(readSplitterWidth());

// OSplitter emits on every drag frame and has no drag-end event, so writes are debounced.
watchDebounced(
  splitterSize,
  (value) => {
    try {
      window.localStorage.setItem(SPLITTER_STORAGE_KEY, String(Math.round(value)));
    } catch {
      // Unavailable storage keeps the width for this visit only.
    }
  },
  { debounce: 300 },
);
const { performanceState } = usePerformance();
const { getStream, getStreams } = useStreams(t);
const { resolveTraceLocationsBulk, cancel: cancelCorrelatedTracesStream } =
  useCorrelatedTracesStream(t);

const analyticsContext = computed<{ step: number | null; label: string; kind: StepKind } | null>(
  () => {
    const q = router.currentRoute.value.query;
    if (q.from !== "analytics") return null;
    const label = typeof q.af_label === "string" ? q.af_label : "";
    const kind = q.af_kind;
    if (!label || label.length > MAX_KEY_LENGTH || (kind !== "p" && kind !== "c" && kind !== "e"))
      return null;
    const step = Number(q.af_step);
    return { step: Number.isInteger(step) && step > 0 ? step : null, label, kind };
  },
);

const markedTimestamps = computed<number[]>(() => {
  const at = Number(router.currentRoute.value.query.event_time);
  return analyticsContext.value && Number.isFinite(at) && at > 0 ? [at] : [];
});

const getSessionId = computed(() => router.currentRoute.value.params.id);
const { openSessionHeatmap, opening: heatmapOpening } = useSessionHeatmap();

// Read event_time query parameter
const eventTime = computed(() => {
  return router.currentRoute.value.query.event_time as string | undefined;
});

// Calculate relative time from session start
const forwardToEventTime = computed(() => {
  if (!eventTime.value || !sessionState.data.selectedSession?.start_time) {
    return null;
  }

  // event_time is in milliseconds, session start_time is also in milliseconds
  const eventTimestamp = Number(eventTime.value);
  const sessionStartTime = Number(sessionState.data.selectedSession.start_time);

  // Relative time in milliseconds from session start
  const relativeTime = formatTimeDifference(eventTimestamp, sessionStartTime);

  // Only return valid positive relative times
  return relativeTime;
});

const sessionMetadata = ref({
  date: "",
  duration: "",
  browser: "",
  os: "",
  ip: "",
  city: "",
  country: "",
  id: "",
});
const eventIdentity = shallowRef<RumSessionUserIdentity>({});
const organizationIdentifier = computed(() => store.state.selectedOrganization.identifier);
const selectedSessionInScope = () => {
  const selected = sessionState.data.selectedSession;
  if (
    selected?.session_id === sessionId.value &&
    selected.identity_org === organizationIdentifier.value
  ) {
    return selected;
  }
  return undefined;
};
const sessionDetails = computed(() => {
  const identity = sessionMetadata.value.id ? selectedSessionInScope() : undefined;
  return {
    ...sessionMetadata.value,
    user_label: identity
      ? (resolveRumSessionUserLabel(identity) ?? resolveRumSessionUserLabel(eventIdentity.value))
      : null,
  };
});

const browserOs = computed(() =>
  browserOsLabel(sessionDetails.value.browser, sessionDetails.value.os, t("common.unknown")),
);

// The metadata bounds come first; the manifest's first start and last end stand in when they are missing.
const sessionStartMs = computed(
  () =>
    Number(sessionState.data.selectedSession?.start_time) || Number(manifest.value[0]?.start) || 0,
);
const viewerStartUs = computed(
  () => Number(router.currentRoute.value.query.start_time) || sessionStartMs.value * 1000,
);

// Session ms of the first full snapshot; nothing before it can be drawn, so seeks there land on it.
const replayStartOffsetMs = computed(() => {
  const replayStart = Number(sessionState.data.selectedSession?.replay_start);
  return replayStart > 0 ? Math.max(0, replayStart - sessionStartMs.value) : 0;
});

const sessionEndMs = computed(
  () =>
    Number(sessionState.data.selectedSession?.end_time) ||
    Number(manifest.value[manifest.value.length - 1]?.end) ||
    0,
);

// Absolute start of the run's anchor segment, which is the player's own time origin.
const windowStart = computed(() => Number(manifest.value[run.value.anchorIndex]?.start) || 0);

const replayWatermark = computed(() =>
  watermarkFor(manifest.value, run.value.appendedThroughIndex, isLive.value),
);

// A live view's newest row is not its end yet, so implicit view ends wait for the session to finish.
const replayViewEnds = computed(() =>
  isLive.value ? new Map<string, number>() : lastEndByView(manifest.value),
);

const anchorMovedForTabs = ref(false);

const tabNotice = ref("");

const singleSnapshot = computed(() => snapshotStarts(manifest.value).length <= 1);

const loadPercent = computed(() => {
  const total = manifestSummary.value?.recordCount ?? 0;
  return total > 0 ? Math.min(100, (storedRecords.value / total) * 100) : 0;
});

const loadedRanges = computed<LoadedRange[]>(() => {
  void loaderVersion.value;
  const rows = manifest.value;
  const start = sessionStartMs.value;
  const { anchorIndex, appendedThroughIndex } = run.value;
  const out: LoadedRange[] = [];
  if (rows.length && appendedThroughIndex >= anchorIndex) {
    const reachedEnd = appendedThroughIndex >= rows.length - 1;
    const edge = rows[appendedThroughIndex].end;
    const end = reachedEnd ? Math.max(edge, sessionEndMs.value) : edge;
    out.push({ start: rows[anchorIndex].start - start, end: end - start, state: "inPlayer" });
  }
  rows.forEach((row, i) => {
    const inRun = i >= anchorIndex && i <= appendedThroughIndex;
    const range = { start: row.start - start, end: row.end - start };
    if (loader.status[i] === "skipped" || skipAppended.has(i)) {
      out.push({ ...range, state: "skipped" });
    } else if (loader.status[i] === "stored" && !inRun) {
      out.push({ ...range, state: "fetched" });
    }
  });
  if (manifestSummary.value?.truncated && rows.length) {
    const tail = rows[rows.length - 1].end - start;
    out.push({
      start: tail,
      end: Math.max(tail, sessionEndMs.value - start),
      state: "unavailable",
    });
  }
  return out;
});

const failedFromMs = computed(() => {
  void loaderVersion.value;
  const failed = networkSkippedIndexes(loader);
  return failed.length ? manifest.value[failed[0]].start - sessionStartMs.value : null;
});

const mobileTimeline = computed(() =>
  isMobileReplay.value ? buildMobileTimeline(segments.value) : EMPTY_TIMELINE,
);

const mobileRecords = computed(() => mobileTimeline.value.records);

// Replaced as a whole, so the player's prop changes each time more images arrive.
const imageResources = shallowRef<Map<string, string>>(new Map());
interface ImageLookup {
  count: number;
  dueAt: number;
}
const imageLookups = new Map<string, ImageLookup>();
let imageLoading = false;
let imageReloadQueued = false;
let imageRetryTimer: ReturnType<typeof setTimeout> | null = null;

const activePlayer = computed(() =>
  isMobileReplay.value ? mobilePlayerRef.value : videoPlayerRef.value,
);

// Holes before the anchor may still load, but nothing after the run's edge will reach this player.
const runComplete = computed(
  () => manifest.value.length > 0 && run.value.appendedThroughIndex >= manifest.value.length - 1,
);

const playerBindings = computed(() => ({
  runComplete: runComplete.value,
  sessionStartMs: sessionStartMs.value,
  sessionEndMs: sessionEndMs.value,
  loadedRanges: loadedRanges.value,
  loadState: loadState.value,
  loadPercent: loadPercent.value,
  failedFromMs: failedFromMs.value,
  pendingSeekMs: pendingSeekMs.value,
  retryAttempt: retryAttempt.value,
}));

// One line over the player: a seek before the loaded window, else a manifest cut short.
const segmentNotice = computed(() => {
  if (unreachableSeek.value) return t("rum.sessionReplaySeekBehindWindow");
  if (manifestSummary.value?.truncated)
    return t("rum.sessionReplayTruncated", { count: manifestSummary.value.segmentCount });
  return "";
});

const frustrationCount = computed(() => {
  return segmentEvents.value.filter(
    (event: any) => event.frustration_types && event.frustration_types.length > 0,
  ).length;
});

// Event detail drawer state
const showEventDetailDrawer = ref(false);
const selectedEvent = ref<any>({});
const selectedRawEvent = ref<any>({});
const rawEventsMap = ref<Map<string, any>>(new Map());

const viewAbort = new AbortController();

onBeforeUnmount(() => {
  cancelled = true;
  viewAbort.abort();
  if (serverRetryTimer) clearTimeout(serverRetryTimer);
  serverRetryTimer = null;
  if (imageRetryTimer) clearTimeout(imageRetryTimer);
  imageRetryTimer = null;
  document.removeEventListener("visibilitychange", handleServerRetryVisibility);
  cancelCorrelatedTracesStream();
  stopWatchdog();
  stopLivePolling();
  // Leaving the page must stop the streams too, not only the loop that would start new ones.
  for (const traceId of liveTraceIds) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: traceId,
      org_id: store.state.selectedOrganization.identifier,
    });
  }
  liveTraceIds.clear();
});

type StreamLookup = "present" | "missing" | "failed";

const searchErrorCode = (e: unknown) =>
  (e as { response?: { data?: { code?: number } } })?.response?.data?.code;

// Only a stream the org confirms it lacks means "no replay"; any other failure must surface with Retry.
async function readStreamSchema(name: string): Promise<StreamLookup> {
  try {
    const stream = await getStream(name, "logs", true);
    const schema: Record<string, unknown> = {};
    (stream?.schema ?? []).forEach((field: { name: string }) => {
      schema[field.name] = field;
    });
    performanceState.data.streams[name] = { name, schema };
    return "present";
  } catch (e) {
    const missing = t("logStream.streamNotFoundForType", { stream: name, type: "logs" });
    return (e as Error)?.message === missing ? "missing" : "failed";
  }
}

// The replay schema is loaded by the RUM shell, which a deep link can outrun.
async function ensureReplaySchema(): Promise<StreamLookup> {
  if (performanceState.data.streams?._sessionreplay?.schema) return "present";
  return readStreamSchema("_sessionreplay");
}

let viewerColumns: Promise<Record<string, boolean>> | undefined;

function rumColumns(): Promise<Record<string, boolean>> {
  viewerColumns ??= getStream("_rumdata", "logs", true)
    .then((stream) =>
      Object.fromEntries((stream?.schema ?? []).map(({ name }: { name: string }) => [name, true])),
    )
    .catch(() => {
      viewerColumns = undefined;
      return {};
    });
  return viewerColumns;
}

const readUserIdentity = (hit: RumSessionUserIdentity) => ({
  user_name: hit.user_name ?? null,
  user_email: hit.user_email ?? null,
  user_id: hit.user_id ?? null,
});

async function loadEventsOnlySession(): Promise<"found" | "missing" | "failed"> {
  const org = organizationIdentifier.value;
  const schema = await rumColumns();
  if (cancelled || organizationIdentifier.value !== org) return "missing";
  const range = routeRangeUs();
  isLoading.value.push(true);
  try {
    const res = await searchService.search(
      {
        org_identifier: org,
        query: {
          query: {
            sql: sessionEventsProbeSql(String(getSessionId.value), schema),
            start_time: range.start,
            end_time: range.end,
            from: 0,
            size: 1,
          },
        },
        page_type: "logs",
        signal: viewAbort.signal,
      },
      "RUM",
    );
    if (cancelled || organizationIdentifier.value !== org) return "missing";
    const hit = res?.data?.hits?.[0];
    if (!hit || hit.start_time === null || hit.start_time === undefined) return "missing";
    const stored = selectedSessionInScope();
    const existingSpent = Number(stored?.time_spent) || 0;
    sessionState.data.selectedSession = {
      ...(stored ?? createEmptySessionReplaySelection()),
      session_id: sessionId.value,
      identity_org: org,
      start_time: Number(hit.start_time),
      end_time: Number(hit.end_time),
      time_spent: existingSpent > 0 ? existingSpent : Number(hit.end_time) - Number(hit.start_time),
      ...(stored && resolveRumSessionUserLabel(stored) ? {} : readUserIdentity(hit)),
      source: hit.source,
      browser: hit.browser,
      os: hit.os,
      ip: hit.ip,
      city: hit.city,
      country: hit.country,
      replay_start: null,
    };
    getSessionDetails();
    return "found";
  } catch (e) {
    return searchErrorCode(e) === SEARCH_STREAM_NOT_FOUND ? "missing" : "failed";
  } finally {
    isLoading.value.pop();
  }
}

const failSessionLoad = () => {
  sessionNotFound.value = false;
  sessionLoadFailed.value = true;
  segmentsLoading.value = false;
  eventsLoading.value = false;
  loadState.value = "error";
};

async function openSession(): Promise<void> {
  const org = organizationIdentifier.value;
  const isCurrent = () => !cancelled && organizationIdentifier.value === org;
  const replay = await ensureReplaySchema();
  if (!isCurrent()) return;
  if (replay === "failed") return failSessionLoad();
  if (replay === "present") await getSession();
  if (!isCurrent() || sessionLoadFailed.value) return;
  if (replay === "missing" || sessionNotFound.value) {
    const found = await loadEventsOnlySession();
    if (!isCurrent()) return;
    if (found === "failed") return failSessionLoad();
    segmentsLoading.value = false;
    if (found === "missing") {
      sessionNotFound.value = true;
      return;
    }
    sessionNotFound.value = false;
    rumWindowUs.value = routeRangeUs();
    eventsOnly.value = true;
    getSessionEvents();
    return;
  }
  // The events' window, so the Traces tab lists the calls the breadcrumbs show.
  rumWindowUs.value = eventsWindowUs(EVENTS_TAIL_US, EVENTS_TAIL_US);
  openEventSeek();
  getSessionSegments();
  getSessionEvents();
}

onBeforeMount(async () => {
  sessionId.value = router.currentRoute.value.params.id as string;
  await openSession();
});

const getSessionDetails = () => {
  sessionMetadata.value = {
    date: getFormattedDate(sessionState.data.selectedSession?.start_time),
    duration: formatSessionDuration(Number(sessionState.data.selectedSession?.time_spent)),
    browser: sessionState.data.selectedSession?.browser,
    os: sessionState.data.selectedSession?.os,
    ip: sessionState.data.selectedSession?.ip,
    city: sessionState.data.selectedSession?.city || t("common.unknown"),
    country: sessionState.data.selectedSession?.country || t("common.unknown"),
    id: sessionState.data.selectedSession?.session_id,
  };
};

// A deep link without start_time/end_time still gets a bounded lookup instead of NaN.
const routeRangeUs = () => {
  const start = Number(router.currentRoute.value.query.start_time);
  const end = Number(router.currentRoute.value.query.end_time);
  if (start > 0 && end > 0) return { start: start - DAY_US, end: end + DAY_US };
  const now = Date.now() * 1000;
  return { start: now - DEFAULT_LOOKUP_US, end: now };
};

// Rows are stamped with server receive time, so later queries use the arrival bounds getSession found, not the device clock.
const serverWindowUs = (headUs: number, tailUs: number) => {
  const minTs = Number(sessionState.data.selectedSession?.min_ts);
  if (minTs > 0 && upperTs > 0) return { start: minTs - headUs, end: upperTs + tailUs };
  return routeRangeUs();
};

// A replay that reached the server late leaves its events before the arrival bounds; the reach is capped so a wrong device clock cannot widen the scan.
const EVENTS_REACH_US = DEFAULT_LOOKUP_US;
const eventsWindowUs = (headUs: number, tailUs: number) => {
  const arrival = serverWindowUs(headUs, tailUs);
  const session = sessionState.data.selectedSession;
  const startUs = Number(session?.start_time) * 1000;
  const endUs = Number(session?.end_time) * 1000;
  if (!(startUs > 0 && endUs > 0) || !(Number(session?.min_ts) > 0 && upperTs > 0)) return arrival;
  return {
    start: Math.max(arrival.start - EVENTS_REACH_US, Math.min(arrival.start, startUs - headUs)),
    end: Math.min(arrival.end + EVENTS_REACH_US, Math.max(arrival.end, endUs + tailUs)),
  };
};

// Never ends before the latest event or log the player has loaded (0 until one is) plus the tail.
const sessionLinkRange = () => {
  const { start, end } = isLive.value
    ? liveWindowUs(0, EVENTS_TAIL_US, eventsWindowUs)
    : eventsWindowUs(EVENTS_TAIL_US, EVENTS_TAIL_US);
  return { start, end: Math.max(end, lastEventsTs + EVENTS_TAIL_US, lastLogsTs + EVENTS_TAIL_US) };
};

const retryOptions = () => ({
  isCancelled: () => cancelled,
  onRetry: (attempt: number) => {
    retryAttempt.value = attempt;
  },
});

const searchWithRetry = (req: any, options: RetryOptions = { isCancelled: () => cancelled }) =>
  withRetries(
    () =>
      searchService.search(
        {
          org_identifier: store.state.selectedOrganization.identifier,
          query: req,
          page_type: "logs",
          signal: viewAbort.signal,
        },
        "RUM",
      ),
    options,
  );

const getSession = async () => {
  let geoFields = "";
  const org = organizationIdentifier.value;

  if (performanceState.data.streams["_sessionreplay"]["schema"]["geo_info_city"]) {
    geoFields += "min(geo_info_city) as city,";
  }

  if (performanceState.data.streams["_sessionreplay"]["schema"]["geo_info_country"]) {
    geoFields += "min(geo_info_country) as country,";
  }

  // Older streams (and mobile schemas) have no has_full_snapshot column, so ask for replay_start only when it exists.
  const replayStartField = performanceState.data.streams["_sessionreplay"]["schema"][
    "has_full_snapshot"
  ]
    ? "min(case when has_full_snapshot then start end) as replay_start,"
    : "";

  // Only newer streams carry the application_id column.
  const appField = performanceState.data.streams["_sessionreplay"]["schema"]["application_id"]
    ? "min(application_id) as application_id,"
    : "";

  const timestampColumn = store.state.zoConfig.timestamp_column;
  const range = routeRangeUs();
  const req = {
    query: {
      sql: `select min(${timestampColumn}) as zo_sql_timestamp, max(${timestampColumn}) as max_ts, min(start) as start_time, max(end) as end_time, ${replayStartField} ${appField} min(user_agent_user_agent_family) as browser, min(user_agent_os_family) as os, min(ip) as ip, min(source) as source, ${geoFields} min(session_id) as session_id from "_sessionreplay" where ${sqlEquals("session_id", getSessionId.value)} order by zo_sql_timestamp`,
      start_time: range.start,
      end_time: range.end,
      from: 0,
      size: 10,
    },
  };

  isLoading.value.push(true);
  try {
    const res: any = await searchWithRetry(req, retryOptions());
    if (cancelled || organizationIdentifier.value !== org) return;
    sessionLoadFailed.value = false;
    if (res.data.hits.length === 0) {
      sessionNotFound.value = true;
      segmentsLoading.value = false;
      loadState.value = "empty";
      return;
    }

    const hit = res.data.hits[0];
    const stored = selectedSessionInScope();
    sessionState.data.selectedSession = {
      ...(stored ?? createEmptySessionReplaySelection()),
      ...hit,
      identity_org: org,
      type: hit.source,
      time_spent: hit.end_time - hit.start_time,
      timestamp: hit.zo_sql_timestamp,
      min_ts: hit.zo_sql_timestamp,
      max_ts: hit.max_ts,
    };
    upperTs = Math.max(upperTs, Number(hit.max_ts) || 0);
    isLive.value = isSessionLive(hit.end_time, Date.now());

    getSessionDetails();
  } catch (error) {
    console.error("Failed to fetch session:", error);
    sessionLoadFailed.value = true;
    segmentsLoading.value = false;
    eventsLoading.value = false;
    loadState.value = "error";
  } finally {
    isLoading.value.pop();
    retryAttempt.value = 0;
  }
};

// Rows can repeat per id (retried uploads), hence the group by.
const imageResourcesSql = (applicationId: string, ids: string[]) =>
  `select resource_id, min(mime) as mime, min(image) as image from "${SESSION_REPLAY_RESOURCES_STREAM}" where ${sqlEquals("application_id", applicationId)} and ${sqlIn("resource_id", ids)} group by resource_id`;

const queryImages = async (applicationId: string, ids: string[], window: QueryWindow) => {
  const { hits } = await runStreamQuery(
    buildSegmentRequest(imageResourcesSql(applicationId, ids), 0, ids.length, window),
    "logs",
  );
  const found = new Map<string, string>();
  for (const hit of hits) {
    if (!IMAGE_MIME_TYPES.has(hit.mime) || typeof hit.image !== "string") continue;
    found.set(hit.resource_id, `data:${hit.mime};base64,${hit.image}`);
  }
  return found;
};

const addImages = (found: Map<string, string>) => {
  if (found.size > 0) imageResources.value = new Map([...imageResources.value, ...found]);
};

const loadImageChunk = async (applicationId: string, ids: string[]) => {
  const window = serverWindowUs(IMAGE_LOOKBACK_US, IMAGE_END_GRACE_US);
  addImages(await queryImages(applicationId, ids, window));
};

const imagePending = (id: string) =>
  !imageResources.value.has(id) && (imageLookups.get(id)?.count ?? 0) < IMAGE_MAX_LOOKUPS;

// Failed and empty lookups wait out the same backoff, so a new record batch cannot spend the budget at once.
const imageDue = (id: string) => {
  const lookup = imageLookups.get(id);
  return !lookup || lookup.dueAt <= Date.now();
};

const noteImageLookup = (ids: string[]) => {
  const now = Date.now();
  for (const id of ids) {
    const count = (imageLookups.get(id)?.count ?? 0) + 1;
    const delay = IMAGE_RETRY_DELAYS_MS[Math.min(count, IMAGE_RETRY_DELAYS_MS.length) - 1];
    imageLookups.set(id, { count, dueAt: now + delay });
  }
};

const scheduleImageRetry = () => {
  if (imageRetryTimer) clearTimeout(imageRetryTimer);
  imageRetryTimer = null;
  const pending = imageResourceIds(mobileRecords.value).filter(imagePending);
  if (cancelled || pending.length === 0) return;
  const dueAt = Math.min(...pending.map((id) => imageLookups.get(id)?.dueAt ?? 0));
  imageRetryTimer = setTimeout(
    () => {
      imageRetryTimer = null;
      void loadImageResources();
    },
    Math.max(dueAt - Date.now(), 0),
  );
};

const loadImageResources = async () => {
  const applicationId = sessionState.data.selectedSession?.application_id;
  if (cancelled || !isMobileReplay.value || !applicationId) return;
  if (imageLoading) {
    imageReloadQueued = true;
    return;
  }
  imageLoading = true;
  const ids = imageResourceIds(mobileRecords.value).filter(
    (id) => imagePending(id) && imageDue(id),
  );
  try {
    for (let i = 0; i < ids.length; i += IMAGE_ID_CHUNK) {
      const chunk = ids.slice(i, i + IMAGE_ID_CHUNK);
      try {
        await loadImageChunk(applicationId, chunk);
      } catch (error) {
        if (cancelled) return;
        console.error("Failed to load session replay images:", error);
      }
      noteImageLookup(chunk);
      if (cancelled) return;
    }
  } finally {
    imageLoading = false;
  }
  if (imageReloadQueued) {
    imageReloadQueued = false;
    void loadImageResources();
    return;
  }
  scheduleImageRetry();
};

watch(mobileRecords, () => void loadImageResources());

// buildQueryPayload encodes its own template SQL, so SQL assigned after it must be re-encoded in base64 mode.
const setRequestSql = (req: any, sql: string) => {
  req.query.sql = req.encoding === "base64" ? b64EncodeUnicode(sql) : sql;
};

const buildSegmentRequest = (sql: string, from: number, size: number, window: QueryWindow) => {
  const req = buildQueryPayload(
    {
      from,
      size,
      timestamp_column: store.state.zoConfig.timestamp_column,
      timestamps: {
        startTime: window.start,
        endTime: window.end,
      },
      sqlMode: false,
      currentPage: 0,
      parsedQuery: null,
    } as any,
    t,
  );
  setRequestSql(req, sql);
  req.query.from = from;
  req.query.size = size;
  delete req.aggs;
  return req;
};

// A stream error keeps its status or code so the retry policy can tell a lost connection from a bad query.
// The message is the server's own text (it may name a missing column), as the one-shot search error carried it.
const queryErrorFrom = (response: any) => {
  const content = response?.content ?? {};
  const code = Number(content.code);
  const status =
    typeof content.status === "number"
      ? content.status
      : code >= 100 && code < 600
        ? code
        : undefined;
  const errorCode =
    content.code === undefined || content.code === null ? undefined : String(content.code);
  const parts = [content.message, content.error, content.error_detail].filter(
    (part) => typeof part === "string" && part,
  );
  const message = [...new Set(parts)].join(" ");
  return createQueryError(message || "session replay query failed", status, errorCode);
};

// One streamed search page. `complete` is false when any event of the stream reported a partial result or a function
// error (they ride on the `results` of the metadata events), or when no metadata arrived: the server sends it first,
// even for no hits, and a cancelled or cut stream still ends as a normal finish. Every request is tracked in liveTraceIds,
// so unmount cancels it.
const runStreamQuery = (
  queryReq: any,
  pageType: "logs" | "traces",
): Promise<{ hits: any[]; complete: boolean }> =>
  new Promise((resolve, reject) => {
    const hits: any[] = [];
    let complete = true;
    let sawMetadata = false;
    const traceId = generateTraceContext()?.traceId || getUUID();
    const orgId = store.state.selectedOrganization.identifier;
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      timer.clear();
      liveTraceIds.delete(traceId);
      done();
    };
    // A cancelled stream fires no callback, so the timeout has to settle the promise itself.
    const timer = createActivityTimer(
      () => {
        cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId });
        settle(() =>
          reject(createQueryError("session replay query timed out", undefined, "timeout")),
        );
      },
      FIRST_BYTE_TIMEOUT_MS,
      IDLE_TIMEOUT_MS,
    );
    liveTraceIds.add(traceId);

    void fetchQueryDataWithHttpStream(
      {
        queryReq,
        type: "search",
        traceId,
        org_id: orgId,
        pageType,
        searchType: "RUM",
      },
      {
        data: (_req: any, response: any) => {
          const results = response?.content?.results;
          if (response?.type === "search_response_hits") hits.push(...(results?.hits ?? []));
          if (response?.type === "search_response_metadata") sawMetadata = true;
          if (
            (response?.type === "search_response_hits" ||
              response?.type === "search_response_metadata") &&
            !isCompleteResponse(results)
          ) {
            complete = false;
          }
        },
        error: (_req: any, response: any) => settle(() => reject(queryErrorFrom(response))),
        complete: () => settle(() => resolve({ hits, complete: complete && sawMetadata })),
        onActivity: () => timer.touch(),
      },
    );
  });

const runSegmentQuery = async (
  sql: string,
  from: number,
  size: number,
  window: QueryWindow,
): Promise<any[]> =>
  (await runStreamQuery(buildSegmentRequest(sql, from, size, window), "logs")).hits;

// A manifest truncated by the per-request size cap corrupts the snapshot-anchor search, so page past it.
const fetchAllPages = async (
  sql: string,
  window: QueryWindow = serverWindowUs(SECOND_US, SECOND_US),
): Promise<{ hits: any[]; complete: boolean }> => {
  const hits: any[] = [];
  for (let page = 0; page < MAX_SEGMENT_PAGES; page++) {
    const batch = await runSegmentQuery(sql, page * SEGMENT_PAGE_SIZE, SEGMENT_PAGE_SIZE, window);
    hits.push(...batch);
    if (batch.length < SEGMENT_PAGE_SIZE) return { hits, complete: true };
    if (cancelled) break;
  }
  return { hits, complete: false };
};

// Older streams lack the view columns; the key and the sort then fall back to the time span.
const hasViewColumns = () => {
  const schema = performanceState.data.streams["_sessionreplay"]?.["schema"] ?? {};
  return !!schema["view_id"] && !!schema["index_in_view"];
};

// view_id gives no time order, but as the last key it makes the order repeatable across pages.
const segmentOrder = () =>
  hasViewColumns()
    ? `order by start asc, "end" asc, index_in_view asc, view_id asc`
    : `order by start asc, "end" asc`;

const timestampField = () => store.state.zoConfig.timestamp_column || "_timestamp";

// The arrival time is selected for the live upper bound only; it is not sorted on and not part of the segment id.
const manifestSql = () =>
  `select start, "end", has_full_snapshot, records_count${hasViewColumns() ? ", view_id, index_in_view" : ""}, ${timestampField()} from "_sessionreplay" where ${sqlEquals("session_id", sessionId.value)} ${segmentOrder()}`;

// Inclusive bounds: a tie fetched by two batches is matched by segment id and stored once.
const bodiesSql = (lo: number, hi: number) =>
  `select start, "end", segment, records_count${hasViewColumns() ? ", view_id, index_in_view" : ""} from "_sessionreplay" where ${sqlEquals("session_id", sessionId.value)} and start >= ${lo} and start <= ${hi} ${segmentOrder()}`;

const fetchBodies = async (indexes: number[]) => {
  const rows = manifest.value;
  const { hits } = await fetchAllPages(
    bodiesSql(rows[indexes[0]].start, rows[indexes[indexes.length - 1]].start),
  );
  return hits;
};

const bumpLoader = () => {
  loaderVersion.value++;
};

const resetLoader = () => {
  manifest.value = [];
  manifestSummary.value = null;
  loader = createLoaderState(0);
  segmentIds = [];
  indexById = new Map();
  bodyStore.clear();
  skipAppended.clear();
  storedRecords.value = 0;
  segments.value = [];
  run.value = { runId: run.value.runId + 1, anchorIndex: 0, appendedThroughIndex: -1 };
  playerLoadedEndMs.value = null;
  playerTakenCount.value = 0;
  unreachableSeek.value = false;
  anchorMovedForTabs.value = false;
  tabNotice.value = "";
  bumpLoader();
};

const adoptManifest = (rows: ManifestEntry[], complete: boolean) => {
  upperTs = raiseUpperTs(upperTs, rows, timestampField());
  manifest.value = rows;
  manifestSummary.value = summarizeManifest(rows, complete);
  loader = createLoaderState(rows.length);
  segmentIds = rows.map(segmentId);
  indexById = new Map(segmentIds.map((id, i) => [id, i]));
  bumpLoader();
};

// A live poll only appends, so every index the loader and the run already hold stays valid.
const extendManifest = (rows: ManifestEntry[]) => {
  const first = manifest.value.length;
  manifest.value = [...manifest.value, ...rows];
  manifestSummary.value = summarizeManifest(manifest.value, !manifestSummary.value?.truncated);
  extendLoaderState(loader, rows.length);
  rows.forEach((row, i) => {
    const id = segmentId(row);
    segmentIds.push(id);
    indexById.set(id, first + i);
  });
  extendSessionEnd(Math.max(...rows.map((row) => Number(row.end) || 0)));
  bumpLoader();
};

const extendSessionEnd = (endMs: number) => {
  const session = sessionState.data.selectedSession;
  if (!session || !(endMs > (Number(session.end_time) || 0))) return;
  session.end_time = endMs;
  session.time_spent = endMs - Number(session.start_time);
  sessionMetadata.value.duration = formatSessionDuration(Number(session.time_spent));
};

// A body is kept only if its id is in the manifest and not stored yet, so ties and duplicate rows are dropped.
const storeBodies = (hits: any[]) => {
  for (const hit of hits) {
    const id = segmentId(hit);
    const index = indexById.get(id);
    if (index === undefined || bodyStore.has(id) || loader.skipReason[index] === "parse") continue;
    let body: any;
    try {
      body = JSON.parse(hit.segment);
    } catch (error) {
      console.error("Failed to parse a session replay segment:", error);
      markSkipped(loader, index, "parse");
      continue;
    }
    bodyStore.set(id, body);
    markStored(loader, index);
    storedRecords.value += Number(manifest.value[index].records_count) || 0;
  }
  bumpLoader();
};

const skipMarkerFor = (index: number): SkipMarker => ({
  skipped: true,
  segmentId: segmentIds[index],
  start: manifest.value[index].start,
  end: manifest.value[index].end,
  viewId:
    typeof manifest.value[index].view_id === "string"
      ? (manifest.value[index].view_id as string)
      : undefined,
});

// The player can only be fed forward, so segment k goes in only once every earlier one in the run is stored or skipped.
const appendInOrder = () => {
  const current = run.value;
  const next = appendableIndexes(loader, current.appendedThroughIndex);
  if (!next.length) return;
  const items = next.map((i) => {
    if (loader.status[i] === "stored") return bodyStore.get(segmentIds[i]);
    skipAppended.add(i);
    return skipMarkerFor(i);
  });
  segments.value = [...segments.value, ...items];
  run.value = { ...current, appendedThroughIndex: next[next.length - 1] };
};

// Complete only once nothing is in flight and every segment is stored or skipped; a live session stays live instead.
const settleLoadState = () => {
  if (inFlightBatches > 0 || !isSettled(loader)) return;
  const failed = networkSkippedIndexes(loader).length > 0;
  loadState.value = failed ? "failed" : isLive.value ? "live" : "complete";
  // A wait that can no longer be satisfied must end, or the overlay spins forever.
  if (failed) pendingSeekMs.value = null;
};

const activeLoadState = (): LoadState => (isLive.value ? "live" : "loading");

const setBatchAttempt = (key: number, attempt: number) => {
  if (attempt > 0) batchAttempts.set(key, attempt);
  else batchAttempts.delete(key);
  retryAttempt.value = Math.max(0, ...batchAttempts.values());
};

// The loader state is captured, so a batch that outlives a reset settles against the state it was started on.
const fetchBatch = async (batch: number[], runId: number) => {
  const state = loader;
  markInFlight(state, batch);
  bumpLoader();
  try {
    const hits = await withRetries(() => fetchBodies(batch), {
      isCancelled: () => cancelled,
      onRetry: (attempt: number) => setBatchAttempt(batch[0], attempt),
    });
    if (cancelled) return;
    storeBodies(hits);
    settleBatch(state, batch);
  } catch (error) {
    if (cancelled) return;
    console.error("Failed to fetch session replay segments:", error);
    failBatch(state, batch);
  } finally {
    setBatchAttempt(batch[0], 0);
  }
  bumpLoader();
  if (runId === run.value.runId) appendInOrder();
};

const launchBatch = async (batch: number[], runId: number) => {
  inFlightBatches++;
  try {
    await fetchBatch(batch, runId);
  } finally {
    inFlightBatches--;
  }
  pumpLoader();
};

// Up to three batches in flight; bodies may land in any order, and appendInOrder is the reorder buffer.
const pumpLoader = () => {
  if (cancelled) return;
  const batches = nextBatches(manifest.value, loader, run.value, {
    maxInFlight: MAX_IN_FLIGHT,
    inFlight: inFlightBatches,
  });
  const runId = run.value.runId;
  for (const batch of batches) void launchBatch(batch, runId);
  settleLoadState();
};

// Absolute time the player must reach first; mobile always starts at the session start so nothing before the event is lost.
const initialTarget = () => {
  const sessionStart = Number(sessionState.data.selectedSession?.start_time) || 0;
  if (isMobileReplay.value) return sessionStart;
  const relative = eventRelativeMs();
  return relative > 0 ? sessionStart + relative : sessionStart;
};

// E0: the manifest and the first window each get the retry policy; if either still fails, nothing can play.
const getSessionSegments = async () => {
  if (!sessionState.data.selectedSession) {
    // No session to fetch a replay for — resolve the loading state so the player can fall
    // through to its empty message instead of spinning forever.
    segmentsLoading.value = false;
    return;
  }

  isLoading.value.push(true);
  segmentsLoading.value = true;
  resetLoader();
  loadState.value = activeLoadState();
  try {
    const { hits, complete } = await withRetries(
      () => fetchAllPages(manifestSql()),
      retryOptions(),
    );
    if (cancelled) return;
    retryAttempt.value = 0;
    const rows = trimBeforeReplayStart(
      dedupManifest(hits as ManifestEntry[]),
      sessionState.data.selectedSession?.replay_start,
    );
    adoptManifest(rows, complete);
    if (!rows.length) {
      // Nothing is followed without a manifest, so the badge must not claim otherwise.
      isLive.value = false;
      loadState.value = "empty";
      return;
    }

    // Only the window from the nearest full snapshot to the target, so the first frame does not wait on the whole session.
    const firstWindow = selectInitialWindow(rows, initialTarget())!;
    anchorMovedForTabs.value = !isMobileReplay.value && firstWindow.movedForViews;
    // Rows tied on the session start could put a later snapshot ahead of segment 0, and mobile must never skip it.
    const anchorIndex = isMobileReplay.value ? 0 : firstWindow.anchorIndex;
    run.value = {
      runId: run.value.runId,
      anchorIndex,
      appendedThroughIndex: anchorIndex - 1,
    };
    const indexes: number[] = [];
    for (let i = anchorIndex; i <= firstWindow.targetIndex; i++) indexes.push(i);
    markInFlight(loader, indexes);
    const bodyHits = await withRetries(() => fetchBodies(indexes), retryOptions());
    if (cancelled) return;
    storeBodies(bodyHits);
    settleBatch(loader, indexes);
    appendInOrder();
    bumpLoader();
    pumpLoader();
    startLivePolling();
  } catch (error) {
    if (cancelled) return;
    console.error("Failed to fetch session replay segments:", error);
    loadState.value = "error";
    pendingSeekMs.value = null;
  } finally {
    isLoading.value.pop();
    retryAttempt.value = 0;
    // Segment fetch settled: the mobile player can now decide between the replay and the
    // empty state without a premature "No session replay available" flash.
    segmentsLoading.value = false;
  }
};

// E1: only segments lost to the network go back on the queue; the player keeps the gaps it already stepped past.
const retryFailedSegments = () => {
  if (!requeueNetworkSkips(loader).length) return;
  loadState.value = activeLoadState();
  bumpLoader();
  pumpLoader();
};

const handleRetry = async () => {
  if (loadState.value === "failed") {
    retryFailedSegments();
    return;
  }
  if (loadState.value !== "error") return;
  if (sessionLoadFailed.value) {
    loadState.value = activeLoadState();
    segmentsLoading.value = true;
    sessionLoadFailed.value = false;
    pendingSeekMs.value = null;
    await openSession();
    return;
  }
  pendingSeekMs.value = null;
  openEventSeek();
  void getSessionSegments();
};

// Restarts a loader that stopped while the player still waits on a segment it can fetch; skipped, capped and in-flight ones never qualify.
const checkWatchdog = () => {
  if (cancelled || !expectsMoreData(loadState.value)) return;
  const next = run.value.appendedThroughIndex + 1;
  if (next < loader.status.length && isFetchable(loader, next)) pumpLoader();
};

const stopWatchdog = () => {
  if (watchdog !== null) clearInterval(watchdog);
  watchdog = null;
};

// Once per opened session: play/pause toggles and buffering must not re-count it.
const stopPlayedWatch = watch(playerPlaybackState, (state) => {
  if (state !== "playing") return;
  analytics.track("session_replay_played", {
    platform: isMobileReplay.value ? "mobile" : "browser",
  });
  stopPlayedWatch();
});

watch(playerPlaybackState, (state) => {
  const waiting = state === "buffering" || state === "waiting";
  if (waiting && watchdog === null) watchdog = setInterval(checkWatchdog, WATCHDOG_MS);
  if (!waiting) stopWatchdog();
});

const clearLiveTimer = () => {
  if (liveTimer !== null) clearTimeout(liveTimer);
  liveTimer = null;
};

const scheduleLivePoll = () => {
  clearLiveTimer();
  if (!isLive.value || cancelled || document.visibilityState === "hidden") return;
  liveTimer = setTimeout(() => void runLivePoll(), LIVE_POLL_MS);
};

// A hidden tab polls nothing; showing it again starts a fresh wait.
const handleVisibilityChange = () => {
  if (document.visibilityState === "hidden") clearLiveTimer();
  else if (!livePolling) scheduleLivePoll();
};

const startLivePolling = () => {
  if (!isLive.value || cancelled) return;
  lastNewIdAtMs = Date.now();
  document.addEventListener("visibilitychange", handleVisibilityChange);
  if (!livePolling) scheduleLivePoll();
};

const stopLivePolling = () => {
  clearLiveTimer();
  document.removeEventListener("visibilitychange", handleVisibilityChange);
};

// The badge goes and the chip settles; batches still in flight keep the chip on loading until they land.
const endLive = () => {
  stopLivePolling();
  isLive.value = false;
  if (loadState.value !== "live") return;
  loadState.value = "loading";
  settleLoadState();
};

const runLivePoll = async () => {
  liveTimer = null;
  if (!isLive.value || cancelled || document.visibilityState === "hidden") return;
  livePolling = true;
  try {
    await Promise.allSettled([pollManifest(), pollEvents()]);
  } finally {
    livePolling = false;
  }
  if (cancelled || !isLive.value) return;
  if (shouldStopLive(lastNewIdAtMs, sessionStartMs.value, Date.now())) endLive();
  else scheduleLivePoll();
};

// Polls look a minute behind the bound so a row that arrived late is still found; the dedup drops what was already seen.
const liveWindowUs = (
  cursorUs: number,
  headUs: number,
  openingWindow = serverWindowUs,
): QueryWindow => {
  const nowUs = Date.now() * 1000;
  const from = cursorUs > 0 ? cursorUs - LIVE_OVERLAP_US : openingWindow(headUs, 0).start;
  return { start: from, end: Math.max(nowUs, upperTs) + LIVE_OVERLAP_US };
};

// Selected by arrival time only, so a late row with an earlier start is seen; it raises the notice and is never inserted.
const pollManifest = async () => {
  if (!manifest.value.length || manifestSummary.value?.truncated) return;
  const { hits } = await fetchAllPages(manifestSql(), liveWindowUs(upperTs, SECOND_US));
  if (cancelled || !isLive.value) return;
  upperTs = raiseUpperTs(upperTs, hits, timestampField());
  // The open dropped rows before the first full snapshot, so a poll that returns them again must drop them too.
  const rows = trimBeforeReplayStart(
    hits as ManifestEntry[],
    sessionState.data.selectedSession?.replay_start,
  );
  const { appended, late } = mergeManifestTail(manifest.value, rows, indexById);
  if (late) lateRows.value = true;
  if (!appended.length) return;
  lastNewIdAtMs = Date.now();
  extendManifest(appended);
  pumpLoader();
};

const pollEvents = async () => {
  const hits = await fetchEventPages(
    rumEventsSql(),
    liveWindowUs(lastEventsTs, EVENTS_TAIL_US, eventsWindowUs),
  );
  if (cancelled) return;
  const failed = await fetchFailedRequests(
    liveWindowUs(lastEventsTs, EVENTS_TAIL_US, eventsWindowUs),
  );
  if (cancelled) return;
  const logs = await fetchErrorLogPages(liveWindowUs(lastLogsTs, EVENTS_TAIL_US, eventsWindowUs));
  if (cancelled) return;
  const changed = addRumEvents([...hits, ...failed]);
  if (addErrorLogs(logs) || changed) publishEvents();
  void refreshServerStatuses();
};

const eventsRequest = (sql: string, window: QueryWindow, from: number) => {
  const req = buildQueryPayload(
    {
      from,
      size: EVENTS_PAGE_SIZE,
      timestamp_column: store.state.zoConfig.timestamp_column,
      timestamps: {
        startTime: window.start,
        endTime: window.end,
      },
      sqlMode: false,
      currentPage: 0,
      parsedQuery: null,
    } as any,
    t,
  );
  setRequestSql(req, sql);
  req.query.from = from;
  req.query.size = EVENTS_PAGE_SIZE;
  delete req.aggs;
  return req;
};

const rumEventsSql = () =>
  `select * from "_rumdata" where ${sqlEquals("session_id", sessionId.value)} and (type='error' or type='action' or type='view') order by date asc`;

// Status 0 is a request that got no response: blocked by CORS, aborted or offline.
const failedRequestsSql = () =>
  `select * from "_rumdata" where ${sqlEquals("session_id", sessionId.value)} and type='resource' and resource_type in ('fetch','xhr') and (resource_status_code >= 400 or resource_status_code = 0) order by date asc`;

const errorLogsSql = () =>
  `select * from "_rumlog" where ${sqlEquals("session_id", sessionId.value)} and status='error' order by date asc`;

// Polls page past the query size, since a busy half minute can hold more than one page of events.
const fetchEventPages = async (sql: string, window: QueryWindow) => {
  const hits: any[] = [];
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const res: any = await searchWithRetry(eventsRequest(sql, window, page * EVENTS_PAGE_SIZE));
    const rows = res?.data?.hits ?? [];
    hits.push(...rows);
    if (rows.length < EVENTS_PAGE_SIZE || cancelled) break;
  }
  return hits;
};

// Mobile streams, and streams with no resources yet, lack these columns; that must not cost the other events.
const fetchFailedRequests = async (window: QueryWindow) => {
  try {
    const columns = await rumColumns();
    if (!columns.resource_status_code || !columns.resource_type) return [];
    return await fetchEventPages(failedRequestsSql(), window);
  } catch (error) {
    console.error("Failed to fetch failed requests:", error);
    return [];
  }
};

const failedTraceId = (row: any): string => normalizeTraceId(rumField(row, "trace_id"));

const serverLookupFor = (row: any): ServerLookupView => {
  const traceId = failedTraceId(row);
  if (!traceId) return { lookup: "no_trace" };
  return entryLookup(serverStatusByTrace.get(traceId));
};

// The failed requests of each trace, with the device's date and the server's arrival time (µs).
const failedTraceTimes = (): Map<string, FailedRequestTimes[]> => {
  const byTrace = new Map<string, FailedRequestTimes[]>();
  const field = timestampField();
  for (const row of failedRequestRows.values()) {
    const traceId = failedTraceId(row);
    if (!traceId) continue;
    const times = { dateUs: (Number(row.date) || 0) * 1000, arrivalUs: Number(row[field]) || 0 };
    const rows = byTrace.get(traceId);
    if (rows) rows.push(times);
    else byTrace.set(traceId, [times]);
  }
  return byTrace;
};

// The traces to ask now, oldest arrival first so a batch covers a tight stretch of time, and when the next one comes due.
const planServerAsks = (nowMs: number) => {
  const times = failedTraceTimes();
  const newest = new Map<string, number>();
  const skewed = new Set<string>();
  const due: string[] = [];
  let nextDueAt = Infinity;
  for (const [traceId, rows] of times) {
    if (!serverFirstSeen.has(traceId)) serverFirstSeen.set(traceId, nowMs);
    const arrival = newestArrivalMs(rows);
    newest.set(traceId, arrival);
    if (rows.some(isSkewed)) skewed.add(traceId);
    const { ask, dueAt } = serverAskDue(serverStatusByTrace.get(traceId), nowMs);
    if (ask) due.push(traceId);
    else if (dueAt !== undefined) nextDueAt = Math.min(nextDueAt, dueAt);
  }
  due.sort((a, b) => (newest.get(a) ?? 0) - (newest.get(b) ?? 0));
  return { times, newest, skewed, due, nextDueAt };
};

type ServerPassTiming = { newest: Map<string, number>; skewed: Set<string> };

const recordFailures = (traceIds: string[]) =>
  recordFailure(serverStatusByTrace, traceIds, Date.now());

// Runs one unit of a pass (a batch, or a stream within it). A throw counts as one failed ask for the unit's ids
// that are not recorded yet (their attempts did not move), and the pass goes on with the next unit.
const guardServerUnit = async (
  traceIds: string[],
  run: () => Promise<boolean>,
): Promise<boolean> => {
  const attemptsOf = (traceId: string) => serverStatusByTrace.get(traceId)?.attempts ?? 0;
  const before = traceIds.map(attemptsOf);
  try {
    return await run();
  } catch (error) {
    console.warn("Server status lookup failed:", error);
    if (cancelled) return false;
    recordFailures(traceIds.filter((traceId, i) => attemptsOf(traceId) === before[i]));
    // Part of the unit may have been recorded before the throw, so the rows are compared again.
    return true;
  }
};

// A stream whose schema cannot be read still gets asked, see serverColumnSets and nextServerColumns.
const serverStatusColumns = async (stream: string): Promise<string[]> => {
  let names: string[] | null = null;
  try {
    const schema: { name?: string }[] = (await getStream(stream, "traces", true))?.schema ?? [];
    names = schema.map((field) => String(field?.name));
  } catch {
    // no schema: the widest column set is tried first
  }
  return serverColumnSets(names)[0];
};

// Pages until a short one. `complete` is false when a page was partial, had a function error, or the page cap cut the answer off.
const fetchServerSpans = async (
  stream: string,
  columns: string[],
  traceIds: string[],
  window: QueryWindow,
): Promise<{ rows: any[]; complete: boolean }> => {
  const rows: any[] = [];
  let complete = true;
  for (let page = 0; page < MAX_SERVER_SPAN_PAGES; page++) {
    if (cancelled) return { rows, complete: false };
    const res = await withRetries(
      () =>
        runStreamQuery(
          {
            query: {
              sql: serverSpansSql(stream, columns, traceIds),
              start_time: window.start,
              end_time: window.end,
              from: page * SERVER_SPAN_PAGE_SIZE,
              size: SERVER_SPAN_PAGE_SIZE,
            },
          },
          "traces",
        ),
      { isCancelled: () => cancelled },
    );
    const hits = res.hits;
    rows.push(...hits);
    if (!res.complete) complete = false;
    if (hits.length < SERVER_SPAN_PAGE_SIZE) return { rows, complete };
  }
  return { rows, complete: false };
};

// Asks one stream for a batch. The columns narrow only on a missing-column error (the missing one is dropped,
// each column at most once); any other error is a failed ask.
const lookupServerBatch = async (
  stream: string,
  columnsByStream: Map<string, string[]>,
  traceIds: string[],
  window: QueryWindow,
  timing: ServerPassTiming,
): Promise<boolean> => {
  let columns = columnsByStream.get(stream) ?? (await serverStatusColumns(stream));
  const tried = new Set<string>();
  while (!cancelled) {
    tried.add(serverColumnsKey(columns));
    try {
      const { rows, complete } = await fetchServerSpans(stream, columns, traceIds, window);
      if (cancelled) return false;
      columnsByStream.set(stream, columns);
      return recordSpans(serverStatusByTrace, traceIds, rows, complete, timing.newest, Date.now(), {
        firstSeen: serverFirstSeen,
        skewed: timing.skewed,
      });
    } catch (error) {
      if (cancelled) return false;
      console.warn("Server status lookup failed:", error);
      const next = nextServerColumns(columns, tried, error);
      if (!next) break;
      columns = next;
    }
  }
  return cancelled ? false : recordFailures(traceIds);
};

// Finds where each trace of a batch lives. A trace indexed nowhere is asked of the default stream only when the org has it;
// a failed resolve is never turned into a guess, so it cannot become a "no server span found".
const lookupServerBatchTraces = async (
  traceIds: string[],
  window: QueryWindow,
  columnsByStream: Map<string, string[]>,
  timing: ServerPassTiming,
): Promise<boolean> => {
  const outcome: TraceLocationsOutcome = { failed: false, streams: [] };
  let locations: Record<string, TraceLocation> = {};
  try {
    locations = await resolveTraceLocationsBulk(traceIds, window.start, window.end, outcome);
  } catch {
    outcome.failed = true;
  }
  if (cancelled) return false;
  // The resolver's ranges are server-derived: the span window grows to cover them.
  const spanWindow = widenWindowUs(
    window,
    traceIds.map((traceId) => locations[traceId]?.range),
  );
  const defaultListed = !outcome.failed && outcome.streams.includes(RUM_CORRELATION_TRACES_STREAM);
  const idsByStream = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const traceId of traceIds) {
    const stream =
      locations[traceId]?.stream ?? (defaultListed ? RUM_CORRELATION_TRACES_STREAM : "");
    if (!stream) unresolved.push(traceId);
    else {
      const ids = idsByStream.get(stream);
      if (ids) ids.push(traceId);
      else idsByStream.set(stream, [traceId]);
    }
  }
  let changed = unresolved.length ? recordFailures(unresolved) : false;
  for (const [stream, ids] of idsByStream) {
    changed =
      (await guardServerUnit(ids, () =>
        lookupServerBatch(stream, columnsByStream, ids, spanWindow, timing),
      )) || changed;
  }
  return changed;
};

// Asks about the traces that are due, in batches of their own window; returns whether any answer changed what a row shows.
const resolveServerStatuses = async (): Promise<boolean> => {
  const { times, newest, skewed, due } = planServerAsks(Date.now());
  const columnsByStream = new Map<string, string[]>();
  let changed = false;
  for (let i = 0; i < due.length; i += SERVER_STATUS_BATCH) {
    if (cancelled) break;
    const traceIds = due.slice(i, i + SERVER_STATUS_BATCH);
    changed =
      (await guardServerUnit(traceIds, () => {
        const window = batchWindowUs(traceIds.flatMap((traceId) => times.get(traceId) ?? []));
        return lookupServerBatchTraces(traceIds, window ?? routeRangeUs(), columnsByStream, {
          newest,
          skewed,
        });
      })) || changed;
  }
  return changed;
};

// The rows are plain objects, so a changed answer re-formats them and publishes the list again.
const applyServerStatuses = () => {
  let changed = false;
  for (const [key, row] of failedRequestRows) {
    const previous = rumEvents.get(key);
    const next = previous && formatEvent(row);
    if (
      !next ||
      (next.name === previous.name &&
        next.server_lookup === previous.server_lookup &&
        next.server_status === previous.server_status &&
        next.server_service === previous.server_service)
    ) {
      continue;
    }
    rumEvents.set(key, next);
    if (selectedEvent.value?.event_id === next.event_id) {
      Object.assign(selectedEvent.value, {
        name: next.name,
        server_status: next.server_status,
        server_service: next.server_service,
        server_lookup: next.server_lookup,
      });
    }
    changed = true;
  }
  if (changed) publishEvents();
};

let serverLookupRunning: Promise<void> | null = null;
let serverLookupAgain = false;
let serverRetryTimer: ReturnType<typeof setTimeout> | null = null;

// A session that is not live has no poll to ask again, so the next due time is a timer. A trace already due
// (it came due during a pass) is asked at once; every ask counts as an attempt, so that cannot loop.
// A hidden tab asks nothing: showing it again schedules afresh.
const scheduleServerRetry = () => {
  if (serverRetryTimer) clearTimeout(serverRetryTimer);
  serverRetryTimer = null;
  if (cancelled || document.visibilityState === "hidden") return;
  const nowMs = Date.now();
  let at: number;
  try {
    const { due, nextDueAt } = planServerAsks(nowMs);
    at = due.length ? nowMs : nextDueAt;
  } catch (error) {
    console.warn("Failed to plan the next server status lookup:", error);
    return;
  }
  if (!Number.isFinite(at)) return;
  serverRetryTimer = setTimeout(
    () => {
      serverRetryTimer = null;
      void refreshServerStatuses();
    },
    Math.max(0, at - nowMs),
  );
};

const handleServerRetryVisibility = () => {
  if (document.visibilityState === "hidden") {
    if (serverRetryTimer) clearTimeout(serverRetryTimer);
    serverRetryTimer = null;
  } else if (!serverLookupRunning) {
    scheduleServerRetry();
  }
};
// Registered when the page mounts, not during setup, and removed on unmount.
onBeforeMount(() => document.addEventListener("visibilitychange", handleServerRetryVisibility));

// Best effort and single-flight: a failure leaves the rows as they are, and a call during a run asks for one more pass
// when anything is new or due (a pass asks only what is due, and every ask bumps attempts, so the passes end).
const refreshServerStatuses = (): Promise<void> => {
  if (serverLookupRunning) {
    if (planServerAsks(Date.now()).due.length) serverLookupAgain = true;
    return serverLookupRunning;
  }
  serverLookupRunning = (async () => {
    try {
      do {
        serverLookupAgain = false;
        const changed = await resolveServerStatuses();
        if (!cancelled && changed) applyServerStatuses();
      } while (serverLookupAgain && !cancelled);
    } catch (error) {
      // Each batch and stream records its own failures (guardServerUnit); this only logs.
      console.warn("Failed to look up server statuses:", error);
    } finally {
      serverLookupRunning = null;
    }
    scheduleServerRetry();
  })();
  return serverLookupRunning;
};

// The stream list is cached and can predate the app's first browser log, so the first miss is checked against the server.
const lookUpRumLogStream = async (): Promise<StreamLookup> => {
  const lookup = await readStreamSchema("_rumlog");
  if (lookup !== "missing" || rumLogListRefreshed) return lookup;
  rumLogListRefreshed = true;
  await getStreams("logs", false, false, true).catch(() => undefined);
  return readStreamSchema("_rumlog");
};

// Only a found stream is kept, so its schema is read once while a missing one is re-checked in the self-refreshing cached list.
const rumLogStreamMissing = async () => {
  const pending = (rumLogLookup ??= lookUpRumLogStream());
  const lookup = await pending;
  if (lookup !== "present" && rumLogLookup === pending) rumLogLookup = null;
  return lookup === "missing";
};

// Apps that send no browser logs have no _rumlog stream, and searching it answers 400.
const fetchErrorLogPages = async (window: QueryWindow) => {
  if (await rumLogStreamMissing()) return [];
  return fetchEventPages(errorLogsSql(), window);
};

// Re-sends of a view share its date, so the document version marks the newer one, and a later arrival when there is none.
const isNewerRumEvent = (key: string, hit: any, field: string) => {
  if (!rumEvents.has(key)) return true;
  if (hit.type !== "view") return false;
  const version = Number(rumField(hit, "document_version"));
  const storedVersion = Number(rumField(rawEventsMap.value.get(hit.view_id), "document_version"));
  if (Number.isFinite(version) && Number.isFinite(storedVersion) && version !== storedVersion) {
    return version > storedVersion;
  }
  return (Number(hit[field]) || 0) > (rumEventArrivals.get(key) ?? 0);
};

// A re-sent view merges into the stored one (latest document, earliest date), because a view is updated under the same view_id; other rows are kept once.
const addRumEvents = (hits: any[]) => {
  const selected = selectedSessionInScope();
  if (!cancelled && selected && !resolveRumSessionUserLabel(selected)) {
    eventIdentity.value = firstRumEventIdentity(hits, eventIdentity.value);
  }
  const start = Number(sessionState.data.selectedSession?.start_time);
  const field = timestampField();
  let changed = false;
  for (const hit of hits) {
    lastEventsTs = Math.max(lastEventsTs, Number(hit[field]) || 0);
    if (!RUM_EVENT_TYPES.includes(hit.type) || !(hit.date >= start)) continue;
    const key = eventKey(hit) ?? `unkeyed|${hit.type}|${hit[field]}|${hit.date}`;
    if (!isNewerRumEvent(key, hit, field)) continue;
    const eventId = hit[`${hit.type}_id`];
    const previous = rumEvents.has(key) && eventId ? rawEventsMap.value.get(eventId) : undefined;
    const row = previous ? collapseViewDocuments([previous, hit])[0] : hit;
    if (eventId) rawEventsMap.value.set(eventId, row);
    rumEvents.set(key, formatEvent(row));
    if (hit.type === "resource") failedRequestRows.set(key, row);
    rumEventArrivals.set(key, Number(hit[field]) || 0);
    changed = true;
  }
  return changed;
};

const addErrorLogs = (hits: any[]) => {
  const start = Number(sessionState.data.selectedSession?.start_time);
  const field = timestampField();
  let changed = false;
  for (const hit of hits) {
    lastLogsTs = Math.max(lastLogsTs, Number(hit[field]) || 0);
    const key = errorLogKey(hit, field);
    if (!(hit.date >= start) || logEvents.has(key)) continue;
    hit.type = "error";
    hit.error_id = getUUID();
    hit.error_message = hit.message;
    rawEventsMap.value.set(hit.error_id, hit);
    logEvents.set(key, formatEvent(hit));
    changed = true;
  }
  return changed;
};

// One assignment: a shallowRef does not react to a push.
const publishEvents = () => {
  segmentEvents.value = [...rumEvents.values(), ...logEvents.values()]
    .filter(Boolean)
    .sort((a, b) => a.timestamp - b.timestamp);
  videoPlayerRef.value?.updatePlayerState?.();
};

// Paged in full, because the live cursor is the largest arrival time seen and a cut-off first page would skip the rest.
const getSessionEvents = () => {
  isLoading.value.push(true);
  eventsLoading.value = true;
  Promise.all([
    fetchEventPages(rumEventsSql(), eventsWindowUs(EVENTS_TAIL_US, EVENTS_TAIL_US)),
    fetchFailedRequests(eventsWindowUs(EVENTS_TAIL_US, EVENTS_TAIL_US)),
  ])
    .then(([hits, failed]: [any[], any[]]) => {
      addRumEvents([...hits, ...failed]);
      publishEvents();
      void refreshServerStatuses();
      getSessionErrorLogs();
    })
    .catch((error) => {
      console.error("Failed to fetch session events:", error);
    })
    .finally(() => {
      isLoading.value.pop();
      eventsLoading.value = false;
    });
};

const getSessionErrorLogs = () => {
  isLoading.value.push(true);
  fetchErrorLogPages(eventsWindowUs(EVENTS_TAIL_US, EVENTS_TAIL_US))
    .then((hits: any[]) => {
      addErrorLogs(hits);
      publishEvents();
    })
    .catch((error) => {
      if (searchErrorCode(error) === SEARCH_STREAM_NOT_FOUND) return;
      console.error("Failed to fetch session error logs:", error);
    })
    .finally(() => isLoading.value.pop());
};

const getDefaultEvent = (event: any) => {
  const _event = cloneDeep(defaultEvent);
  _event.id = event[`${event.type}_id`];
  _event.event_id = event[`${event.type}_id`];
  _event.type = event.type;
  _event.timestamp = event.date;
  const relativeTime = formatTimeDifference(
    _event.timestamp,
    Number(sessionState.data.selectedSession.start_time),
  );
  _event.relativeTime = relativeTime[0] as number;
  _event.displayTime = relativeTime[1] as string;
  return _event;
};

const handleErrorEvent = (event: any) => {
  const _event = getDefaultEvent(event);
  _event.name = event?.error_message || "--";
  return _event;
};

const handleActionEvent = (event: any) => {
  const _event = getDefaultEvent(event);
  _event.name =
    t("rum.actionOnTarget", {
      action: event?.action_type,
      target: event?.action_target_name,
    }) || "--";

  // Add frustration information if present
  if (event?.action_frustration_type) {
    _event.frustration_type = event.action_frustration_type;
    try {
      const frustrationTypes = JSON.parse(event.action_frustration_type);
      if (Array.isArray(frustrationTypes)) {
        _event.frustration_types = frustrationTypes;
      } else {
        _event.frustration_types = [frustrationTypes];
      }
    } catch (error) {
      console.warn(
        "Failed to parse frustration type as JSON:",
        event.action_frustration_type,
        error,
      );
      _event.frustration_types = [event.action_frustration_type];
    }
  }

  return _event;
};

const handleResourceEvent = (event: any) => {
  const _event = getDefaultEvent(event);
  _event.type = "failed_request";
  const { lookup, status: serverStatus, service } = serverLookupFor(event);
  Object.assign(_event, {
    server_status: serverStatus ?? "",
    server_service: service ?? "",
    server_lookup: lookup,
  });
  const status =
    Number(event?.resource_status_code) === 0
      ? [t("rum.playerEvents.noResponse"), serverStatus].filter(Boolean).join(" \u00b7 ")
      : event?.resource_status_code;
  _event.name =
    [status, (event?.resource_method || "GET").toUpperCase(), event?.resource_url]
      .filter((part) => part !== undefined && part !== null && part !== "")
      .join(" ") || "--";
  return _event;
};

const handleViewEvent = (event: any) => {
  const _event = getDefaultEvent(event);
  // if (event.event.custom.error) {
  //   _event.name =
  //     event.event.custom.error["source"] +
  //     " error " +
  //     event.event.custom.error.stack;
  // }
  // Browser view events carry `view_loading_type` (initial_load / route_change)
  // and show as "type : url". Mobile SDK views have no loading_type, so fall back
  // to the human view name (e.g. "ProductDetail") and only then the url — avoids
  // the "undefined : <url>" label for mobile sessions.
  _event.name = event?.view_loading_type
    ? event.view_loading_type + " : " + event?.view_url
    : event?.view_name || event?.view_url || "--";
  return _event;
};

const formatEvent = (event: any) => {
  try {
    const eventTypes: { [key: string]: (event: any) => void } = {
      error: handleErrorEvent,
      action: handleActionEvent,
      view: handleViewEvent,
      resource: handleResourceEvent,
    };

    return eventTypes[event.type](event);
  } catch (err) {
    console.log(err);
    return null;
  }
};

function formatTimeDifference(start_time: number, end_time: number) {
  const milliSeconds = Math.abs(start_time - end_time);
  // Calculate hours, minutes, and seconds
  let hours: string | number = Math.floor(milliSeconds / (1000 * 60 * 60));
  let minutes: string | number = Math.floor((milliSeconds % (1000 * 60 * 60)) / (1000 * 60));
  let seconds: string | number = Math.floor((milliSeconds % (1000 * 60)) / 1000);

  // Add leading zeros if needed
  hours = hours < 10 ? "0" + hours : hours;
  minutes = minutes < 10 ? "0" + minutes : minutes;
  seconds = seconds < 10 ? "0" + seconds : seconds;

  if (hours === "00") {
    return [milliSeconds, `${minutes}:${seconds}`];
  }

  if (hours === "00" && minutes === "00") {
    return [milliSeconds, `${seconds}`];
  }

  return [milliSeconds, `${hours}:${minutes}:${seconds}`];
}

const getFormattedDate = (timestamp: number) =>
  formatDate(Math.floor(timestamp), "MMM DD, YYYY HH:mm:ss Z");

const formatSessionDuration = (ms: number) => {
  if (!(ms > 0)) return "";
  if (ms < 1000) return raw("<1s");
  return durationFormatter(Math.round(ms / 1000));
};

// forwardToEventTime is unsigned, so an event_time before the session start must not become a target.
const eventRelativeMs = () => {
  const start = Number(sessionState.data.selectedSession?.start_time) || 0;
  if (!(Number(eventTime.value) > start)) return 0;
  return Number(forwardToEventTime.value?.[0]) || 0;
};

// The error-link auto-seek is a one-time pending seek at open; a later run never re-triggers it.
const openEventSeek = () => {
  const relative = eventRelativeMs();
  if (relative > 0) pendingSeekMs.value = relative;
};

const runCoverage = (): RunCoverage => ({
  anchorIndex: run.value.anchorIndex,
  appendedThroughIndex: Math.min(
    run.value.appendedThroughIndex,
    run.value.anchorIndex + playerTakenCount.value - 1,
  ),
  lastIndex: manifest.value.length - 1,
  anchorStartMs: windowStart.value - sessionStartMs.value,
  playerEndMs: playerLoadedEndMs.value,
});

// Once nothing more can load, a mobile target outside the records would wait forever, so the player clamps it instead.
const isCoveredMobileTarget = (sessionMs: number) => {
  const records = mobileRecords.value;
  const settled =
    loadState.value === "complete" ||
    loadState.value === "failed" ||
    (loadState.value === "live" && runComplete.value);
  if (records.length && settled) return true;
  const firstMs = records.length ? records[0].timestamp : 0;
  return isCoveredMobile(Math.max(sessionStartMs.value + sessionMs, firstMs), records);
};

const isCovered = (sessionMs: number) =>
  isMobileReplay.value
    ? isCoveredMobileTarget(sessionMs)
    : isCoveredBrowser(sessionMs, runCoverage());

// The forward-only loader never reaches a target before the browser window, so it lands on the window start and says why.
const isBehindBrowserWindow = (sessionMs: number) =>
  !isMobileReplay.value && manifest.value.length > 0 && isBeforeRun(sessionMs, runCoverage());

// Bar clicks, ±10 s and sidebar clicks all end here: seek now if the live player holds the target, else wait for it.
const requestSeek = (sessionMs: number, play: boolean = replayIntent.value === "play") => {
  if (loadState.value === "error" || loadState.value === "empty") return;
  const target = Math.max(replayStartOffsetMs.value, sessionMs);
  unreachableSeek.value = isBehindBrowserWindow(target);
  if (unreachableSeek.value) {
    pendingSeekMs.value = null;
    if (playerReady.value) activePlayer.value?.seekTo(runCoverage().anchorStartMs, play);
    return;
  }
  if (playerReady.value && isCovered(target)) {
    pendingSeekMs.value = null;
    activePlayer.value?.seekTo(target, play);
    return;
  }
  pendingSeekMs.value = target;
  checkWatchdog();
};

// Cleared and seeked in the same tick, so the player never sees the target without the seek that satisfies it.
const resolvePendingSeek = () => {
  const target = pendingSeekMs.value;
  if (target === null || !playerReady.value) return;
  if (isBehindBrowserWindow(target)) {
    requestSeek(target);
    return;
  }
  if (!isCovered(target)) return;
  pendingSeekMs.value = null;
  activePlayer.value?.seekTo(target, replayIntent.value === "play");
};

const handlePlayerReady = () => {
  playerReady.value = true;
  resolvePendingSeek();
};

// Post flush, so a player's props already hold the segments this check counted.
watch([run, playerLoadedEndMs, playerTakenCount, mobileRecords, loadState], resolvePendingSeek, {
  flush: "post",
});

// The late rows sort before segments the player already holds, so only a fresh load can place them.
const reloadPage = () => {
  window.location.reload();
};

const handleSidebarEvent = (event: string, payload: any) => {
  if (event === "event-click") {
    // Open event detail drawer
    selectedEvent.value = payload;
    selectedRawEvent.value = rawEventsMap.value.get(payload.event_id) || {};
    showEventDetailDrawer.value = true;
    analytics.track("rum_session_event_opened", { type: payload.type });
  }

  // Always seek to the event time in the player, through the same path as a bar click.
  requestSeek(Number(payload.relativeTime) || 0);
};
</script>
