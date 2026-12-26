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
  <OTable
    ref="oTableRef"
    v-model:selected-ids="localSelectedIds"
    :columns="columns"
    :data="data"
    :loading="loading"
    :forbidden="forbidden"
    :error="error"
    pagination="client"
    :page-size="pageSize"
    :page-size-options="[10, 20, 25, 50]"
    :current-page="currentPage"
    :sort-by="sortBy"
    :sort-order="sortOrder"
    row-key="id"
    selection="multiple"
    :show-global-filter="false"
    :persist-columns="true"
    table-id="synthetic-monitoring-table"
    :enable-column-resize="true"
    :empty-message="resolvedEmptyMessage"
    :data-test="dataTest"
    :horizontal-scroll="true"
    :row-class="monitorRowClass"
    :get-row-style="monitorRowStyle"
    show-index
    @row-click="(row: any) => emit('row-click', row)"
    @update:current-page="emit('update:currentPage', $event)"
    @update:page-size="emit('update:pageSize', $event)"
    @update:sort-by="emit('update:sortBy', $event)"
    @update:sort-order="emit('update:sortOrder', $event)"
    @retry="emit('retry')"
  >
    <!-- Summary strip supplied by the parent (it owns the status facet). -->
    <template v-if="$slots.subheader" #subheader>
      <slot name="subheader" />
    </template>

    <!-- Toolbar slots (passthrough to parent) -->
    <template #toolbar>
      <slot name="toolbar" />
    </template>
    <template #toolbar-trailing>
      <slot name="toolbar-trailing" />
    </template>

    <!-- Status badge -->
    <template #cell-status="{ row }">
      <OBadge
        :variant="resolveBadge('serviceStatus', (row as any).status).variant"
        :dot="true"
        size="sm"
      >
        {{ statusLabel(row as any) }}
      </OBadge>
    </template>

    <!-- Monitor name -->
    <template #cell-name="{ row }">
      <div class="flex min-w-0 items-center gap-1.5">
        <template v-if="(row as any).name">
          <OTruncatedText
            as="span"
            class="cursor-pointer"
            :data-test="`${dataTest}-name-${(row as any).id}`"
            >{{ (row as any).name }}</OTruncatedText
          >
          <MutedChip
            v-if="(row as any).active_downtime"
            :downtime="(row as any).active_downtime"
            :data-test="`${dataTest}-${(row as any).id}-muted`"
          />
        </template>
        <span v-else class="truncate">—</span>
        <EditorDraftDot
          v-if="draftSavedAt[String((row as any).id)]"
          :saved-at="draftSavedAt[String((row as any).id)]"
          :data-test="`${dataTest}-${(row as any).id}-draft-dot`"
        />
      </div>
    </template>

    <!-- URL / Endpoint -->
    <template #cell-url="{ row }">
      <OTooltip
        v-if="(row as any).url"
        :content="(row as any).url"
        content-class="max-w-[25rem] whitespace-normal break-words text-xs"
      >
        <span class="cursor-pointer truncate">{{ (row as any).url }}</span>
      </OTooltip>
      <span v-else class="truncate">—</span>
    </template>

    <!-- HTTP Method badge (API mode) -->
    <template #cell-method="{ row }">
      <OBadge :variant="resolveBadge('httpMethod', (row as any).method).variant" size="sm">
        {{ String((row as any).method).toUpperCase() }}
      </OBadge>
    </template>

    <!-- Null means the journey could not be read, which is not zero steps. -->
    <template #cell-steps="{ row }">
      <span class="flex min-w-0 items-center gap-2">
        <span class="truncate" :data-test="`${dataTest}-cell-steps`">{{
          (row as any).steps != null
            ? t("synthetics.table.stepsCount", { count: (row as any).steps })
            : "—"
        }}</span>
        <OBadge
          v-if="brokenReferenceLabel((row as any).referenceState)"
          variant="warning-soft"
          size="sm"
          :data-test="`${dataTest}-reference-state`"
        >
          {{ brokenReferenceLabel((row as any).referenceState) }}
        </OBadge>
      </span>
    </template>

    <!-- Zero reads as a dash: most checks are referenced by nothing. -->
    <template #cell-referencedBy="{ row }">
      <span class="truncate" :data-test="`${dataTest}-cell-referencedBy`">{{
        (row as any).referencedBy
          ? t(
              "synthetics.table.usedByCount",
              { count: (row as any).referencedBy },
              (row as any).referencedBy,
            )
          : "—"
      }}</span>
    </template>

    <!-- Assertions count (API mode) -->
    <template #cell-assertions="{ row }">
      <span class="truncate">{{
        (row as any).assertions
          ? t("synthetics.table.checksCount", { count: (row as any).assertions })
          : "—"
      }}</span>
    </template>

    <!-- Folder name (cross-folder search mode) — click navigates sidebar to that folder -->
    <template #cell-folder_name="{ row }">
      <div
        role="button"
        tabindex="0"
        class="rounded-default focus-visible:ring-accent cursor-pointer focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
        @click.stop="emit('navigate-to-folder', (row as any).folderId)"
        @keydown.enter.prevent.stop="emit('navigate-to-folder', (row as any).folderId)"
        @keydown.space.prevent.stop="emit('navigate-to-folder', (row as any).folderId)"
      >
        {{ (row as any).folder_name || "—" }}
      </div>
    </template>

    <!-- Type badge (monitors mode) -->
    <template #cell-type="{ row }">
      <OBadge :variant="resolveBadge('syntheticType', (row as any).type).variant" size="sm">
        {{ resolveBadgeLabel("syntheticType", (row as any).type) }}
      </OBadge>
    </template>

    <!-- History sparkbars -->
    <template #cell-history="{ row }">
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- one Tab stop for the whole strip; Left and Right step through its ticks -->
      <div
        class="rounded-default focus-visible:ring-accent flex h-5 items-end gap-px focus-visible:ring-2 focus-visible:outline-none"
        role="group"
        tabindex="0"
        :aria-label="t('synthetics.table.history')"
        data-test="monitor-table-history"
        @focus="focusSparkTicks($event, (row as any).history)"
        @blur="hideSparkTip"
        @keydown.left.prevent.stop="stepSparkTick($event, (row as any).history, -1)"
        @keydown.right.prevent.stop="stepSparkTick($event, (row as any).history, 1)"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/mouse-events-have-key-events -- the strip around the ticks takes focus and shows the same tip with Left and Right -->
        <span
          v-for="(tick, i) in (row as any).history"
          :key="i"
          class="rounded-default h-full w-1 shrink-0 cursor-pointer"
          :class="
            tick.status === 'up'
              ? 'bg-success-500'
              : tick.status === 'down'
                ? 'bg-error-500'
                : 'bg-warning-500'
          "
          @mouseenter="showSparkTip($event.currentTarget as HTMLElement, tick)"
          @mouseleave="hideSparkTip"
        />
      </div>
    </template>

    <!-- Response time -->
    <template #cell-responseTime="{ row }">
      <span
        v-if="(row as any).responseTime != null"
        class="font-mono text-sm font-semibold"
        :class="responseTimeClass(row)"
        >{{ formatMs((row as any).responseTime) }}</span
      >
      <span v-else class="text-sm">—</span>
    </template>

    <!-- Uptime with progress bar -->
    <template #cell-uptime="{ row }">
      <template v-if="(row as any).uptime !== null">
        <div class="flex items-center justify-end gap-2">
          <OProgressBar
            :value="(row as any).uptime / 100"
            :variant="
              (row as any).uptime >= 99
                ? 'default'
                : (row as any).uptime >= 95
                  ? 'warning'
                  : 'danger'
            "
            size="xs"
            class="flex-1"
          />
          <span
            :class="
              'min-w-11 text-right font-mono text-sm text-xs font-semibold ' +
              ((row as any).uptime >= 99
                ? 'text-status-success-text'
                : (row as any).uptime >= 95
                  ? 'text-status-warning-text'
                  : 'text-status-error-text')
            "
            >{{ (row as any).uptime }}%</span
          >
        </div>
      </template>
      <span v-else class="text-text-secondary text-xs">—</span>
    </template>

    <!-- Locations with tooltip (monitors mode) -->
    <template #cell-locations="{ row }">
      <OTooltip
        v-if="(row as any).locations?.length"
        :content="raw(formatLocationsList((row as any).locations))"
        content-class="max-w-[20rem] whitespace-pre-wrap text-xs"
        :delay="0"
      >
        <FitItems :items="(row as any).locations" class="cursor-pointer">
          <template #default="{ item }">
            <span class="block truncate text-xs">{{ locationLabel(item as string) }}</span>
          </template>
          <template #more="{ count }">
            <span
              class="rounded-default bg-surface-subtle px-1 py-0.5 text-xs font-bold whitespace-nowrap"
              >+{{ count }}</span
            >
          </template>
        </FitItems>
      </OTooltip>
      <span v-else class="text-xs">—</span>
    </template>

    <!-- Interval (monitors mode) -->
    <template #cell-interval="{ row }">
      <span class="truncate">{{ (row as any).interval || "—" }}</span>
    </template>

    <!-- Last check -->
    <!-- Relative age from the RAW microsecond timestamp — the same renderer every
         other table uses, so "3m ago" reads identically across the app. -->
    <template #cell-lastCheck="{ row }">
      <OTimeCell :value="(row as any).lastCheckAt" unit="us" mode="relative" :timezone="timezone" />
    </template>

    <!-- Row actions -->
    <template #cell-actions="{ row }">
      <div class="flex items-center gap-0.5" @click.stop>
        <!-- Enable/Pause toggle with per-row spinner -->
        <div
          v-if="props.toggleLoadingMap[(row as any).id]"
          class="flex h-8 w-7 items-center justify-center max-md:hidden"
          :data-test="`${dataTest}-toggle-spinner`"
        >
          <OSpinner size="xs" />
          <OTooltip
            side="bottom"
            :content="
              (row as any).enabled ? t('synthetics.table.pausing') : t('synthetics.table.enabling')
            "
          />
        </div>
        <OButton
          v-else
          :variant="(row as any).enabled ? 'ghost-destructive' : 'ghost'"
          size="icon-xs-sq"
          :icon-left="(row as any).enabled ? 'pause' : 'play-arrow'"
          class="max-md:hidden"
          :data-test="`${dataTest}-${(row as any).enabled ? 'pause' : 'enable'}-btn`"
          @click.stop="emit('toggle-enabled', row)"
        >
          <OTooltip
            side="bottom"
            :content="
              (row as any).enabled ? t('synthetics.table.pause') : t('synthetics.table.enable')
            "
          />
        </OButton>

        <!-- Edit -->
        <OButton
          variant="ghost"
          size="icon-xs-sq"
          icon-left="edit"
          class="max-md:hidden"
          :data-test="`${dataTest}-edit-btn`"
          @click.stop="emit('edit', row)"
        >
          <OTooltip side="bottom" :content="t('synthetics.table.edit')" />
        </OButton>

        <!-- Duplicate -->
        <OButton
          variant="ghost"
          size="icon-xs-sq"
          icon-left="content-copy"
          class="max-md:hidden"
          :data-test="`${dataTest}-duplicate-btn`"
          @click.stop="emit('duplicate', row)"
        >
          <OTooltip side="bottom" :content="t('synthetics.table.duplicate')" />
        </OButton>

        <OButton
          variant="ghost"
          size="icon-xs-sq"
          icon-left="drive-file-move"
          class="max-md:hidden"
          :data-test="`${dataTest}-move-btn`"
          @click.stop="emit('move', row)"
        >
          <OTooltip side="bottom" :content="t('synthetics.table.move')" />
        </OButton>

        <!-- More menu: Trigger + Delete -->
        <ODropdown>
          <template #trigger>
            <!-- Show spinner when trigger is in flight for this row -->
            <div
              v-if="props.triggerLoadingMap[(row as any).id]"
              class="flex h-8 w-7 items-center justify-center"
              :data-test="`${dataTest}-trigger-spinner`"
            >
              <OSpinner size="xs" />
              <OTooltip side="bottom" :content="t('synthetics.table.triggering')" />
            </div>
            <OButton
              v-else
              variant="ghost"
              size="icon-xs-sq"
              icon-left="more-vert"
              :data-test="`${dataTest}-more-btn`"
              @click.stop
            >
              <OTooltip side="bottom" :content="t('synthetics.table.more')" />
            </OButton>
          </template>

          <ODropdownItem
            class="md:hidden"
            :disabled="!!props.toggleLoadingMap[(row as any).id]"
            :data-test="`${dataTest}-${(row as any).enabled ? 'pause' : 'enable'}-btn-menu`"
            @select="emit('toggle-enabled', row)"
          >
            <template #icon-left>
              <OIcon :name="(row as any).enabled ? 'pause' : 'play-arrow'" size="sm" />
            </template>
            {{ (row as any).enabled ? t("synthetics.table.pause") : t("synthetics.table.enable") }}
          </ODropdownItem>

          <ODropdownItem
            class="md:hidden"
            :data-test="`${dataTest}-edit-btn-menu`"
            @select="emit('edit', row)"
          >
            <template #icon-left>
              <OIcon name="edit" size="sm" />
            </template>
            {{ t("synthetics.table.edit") }}
          </ODropdownItem>

          <ODropdownItem
            class="md:hidden"
            :data-test="`${dataTest}-duplicate-btn-menu`"
            @select="emit('duplicate', row)"
          >
            <template #icon-left>
              <OIcon name="content-copy" size="sm" />
            </template>
            {{ t("synthetics.table.duplicate") }}
          </ODropdownItem>

          <ODropdownSeparator class="md:hidden" />

          <ODropdownItem
            class="md:hidden"
            :data-test="`${dataTest}-move-item`"
            @select="emit('move', row)"
          >
            <template #icon-left>
              <OIcon name="drive-file-move" size="sm" />
            </template>
            {{ t("synthetics.table.move") }}
          </ODropdownItem>

          <template v-if="downtimesEnabled">
            <ODropdownSeparator />
            <RowMuteMenu
              v-if="(row as any).active_downtime"
              :downtime="(row as any).active_downtime"
              :extend-test-prefix="`${dataTest}-${(row as any).id}-extend`"
              :end-test="`${dataTest}-${(row as any).id}-end-mute`"
              :muted-by-test="`${dataTest}-${(row as any).id}-muted-by`"
              @preset="(secs) => rowMuteActions.extendBy((row as any).active_downtime, secs)"
              @until="rowMuteActions.openExtendUntil((row as any).active_downtime)"
              @end="rowMuteActions.end((row as any).active_downtime)"
            />
            <MuteMenuItems
              v-else
              :data-test-prefix="`${dataTest}-mute`"
              @preset="(secs) => muteRows([row], secs)"
              @until="openMuteDialog([row])"
            />
          </template>

          <ODropdownSeparator />

          <ODropdownItem
            variant="destructive"
            shortcut-id="alertsRowDelete"
            :data-test="`${dataTest}-delete-item`"
            @select="emit('delete', row)"
          >
            <template #icon-left>
              <OIcon name="delete" size="sm" />
            </template>
            {{ t("synthetics.table.delete") }}
          </ODropdownItem>

          <ODropdownSeparator />

          <ODropdownItem
            :data-test="`${dataTest}-run-item`"
            :disabled="!!props.triggerLoadingMap[(row as any).id]"
            @select="emit('run', row)"
          >
            <template #icon-left>
              <OIcon name="sound-sampler" size="sm" />
            </template>
            {{ t("synthetics.table.trigger") }}
          </ODropdownItem>
        </ODropdown>
      </div>
    </template>

    <!-- Empty state -->
    <template #empty>
      <OEmptyState
        size="block"
        preset="no-synthetic-monitors"
        :filtered="props.hasFilters"
        columns
        :description="t('synthetics.table.noResults')"
        :data-test="`${dataTest}-empty-state`"
        @action="
          (id?: string) => {
            if (!id) return;
            emit('empty-action', id);
          }
        "
      />
    </template>

    <!-- Footer with count + bulk action buttons -->
    <template #selection-actions>
      <OButton
        variant="outline"
        size="sm"
        icon-left="pause"
        :data-test="`${dataTest}-pause-selected-btn`"
        :disabled="!!props.bulkActionLoading"
        @click="emit('pause-selected')"
        >{{ t("synthetics.table.pause") }}</OButton
      >
      <OButton
        variant="outline"
        size="sm"
        icon-left="play-arrow"
        :data-test="`${dataTest}-enable-selected-btn`"
        :disabled="!!props.bulkActionLoading"
        @click="emit('enable-selected')"
        >{{ t("synthetics.table.enable") }}</OButton
      >
      <OButton
        variant="outline"
        size="sm"
        icon-left="sound-sampler"
        :data-test="`${dataTest}-trigger-selected-btn`"
        :disabled="!!props.bulkActionLoading"
        @click="emit('trigger-selected')"
        >{{ t("synthetics.table.trigger") }}</OButton
      >
      <OButton
        variant="outline"
        size="sm"
        icon-left="drive-file-move"
        :data-test="`${dataTest}-move-selected-btn`"
        @click="emit('move-selected')"
        >{{ t("synthetics.table.move") }}</OButton
      >
      <ODropdown v-if="downtimesEnabled" side="top">
        <template #trigger>
          <OButton
            variant="outline"
            size="sm"
            icon-left="notifications-paused"
            :data-test="`${dataTest}-mute-selected-btn`"
          >
            {{ t("alerts.downtimes.mute.bulk") }}
          </OButton>
        </template>
        <MuteMenuItems
          :data-test-prefix="`${dataTest}-bulk-mute`"
          @preset="(secs) => muteRows(selectedRows, secs)"
          @until="openMuteDialog(selectedRows)"
        />
      </ODropdown>
      <OButton
        variant="outline-destructive"
        size="sm"
        icon-left="delete"
        :data-test="`${dataTest}-delete-selected-btn`"
        :loading="!!props.bulkActionLoading"
        @click="emit('delete-selected')"
        >{{ t("synthetics.table.delete") }}</OButton
      >
    </template>
  </OTable>

  <QuickMuteDialog
    v-if="downtimesEnabled"
    v-model:open="muteDialogOpen"
    :selection="muteSelection"
  />
  <ExtendDowntimeDialog
    v-if="downtimesEnabled"
    v-model:open="rowMuteActions.extendUntilOpen.value"
    :downtime="rowMuteActions.extendUntilRow.value"
    :submit="rowMuteActions.extendUntil"
  />

  <!-- Spark bar detail tooltip -->
  <Teleport to="body">
    <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/mouse-events-have-key-events -- hover only keeps the tip open; it holds nothing to focus -->
    <div
      v-if="sparkTip.show && sparkTip.tick"
      role="status"
      class="rounded-surface bg-surface-overlay border-border-default text-text-body pointer-events-auto fixed z-50 flex w-56 flex-col gap-2 border p-3 text-xs shadow-lg"
      :style="{ left: sparkTip.x + 'px', top: sparkTip.y + 'px' }"
      @mouseenter="keepSparkTip"
      @mouseleave="hideSparkTip"
    >
      <div class="flex items-center justify-between gap-2">
        <span class="text-text-secondary"
          >{{ sparkTip.tick.hour }} – {{ sparkTip.tick.nextHour }}</span
        >
        <OBadge
          size="sm"
          :variant="
            sparkTip.tick.status === 'up'
              ? 'success-soft'
              : sparkTip.tick.status === 'down'
                ? 'error-soft'
                : 'warning-soft'
          "
        >
          {{
            sparkTip.tick.status === "up"
              ? t("synthetics.table.statusUp")
              : sparkTip.tick.status === "down"
                ? t("synthetics.table.statusDown")
                : t("synthetics.table.statusDegraded")
          }}
        </OBadge>
      </div>
      <div class="border-border-default border-t" />
      <div class="flex flex-col gap-1">
        <div v-for="c in sparkTip.tick.checks" :key="c.loc" class="flex items-center gap-1.5">
          <span
            class="h-1.5 w-1.5 shrink-0 rounded-full"
            :class="c.ok ? 'bg-success-500' : 'bg-error-500'"
          />
          <span class="min-w-0 flex-1 truncate">{{ c.loc }}</span>
          <span class="text-text-secondary shrink-0 tabular-nums">{{
            c.ms !== null ? c.ms + t("synthetics.table.ms") : t("synthetics.table.timeout")
          }}</span>
        </div>
      </div>
      <div v-if="sparkTip.tick.avgMs !== null" class="text-text-secondary tabular-nums">
        {{ t("synthetics.table.avg") }} · {{ sparkTip.tick.avgMs }}{{ t("synthetics.table.ms") }}
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { resolveBadge, resolveBadgeLabel } from "@/lib/core/Badge/badgeGroups";
import { utcClock } from "@/utils/synthetics/runClass";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { ForbiddenState } from "@/utils/featureGate";
import MutedChip from "@/components/alerts/downtimes/MutedChip.vue";
import MuteMenuItems from "@/components/alerts/downtimes/MuteMenuItems.vue";
import RowMuteMenu from "@/components/alerts/downtimes/RowMuteMenu.vue";
import ExtendDowntimeDialog from "@/components/alerts/downtimes/ExtendDowntimeDialog.vue";
import QuickMuteDialog from "@/components/alerts/downtimes/QuickMuteDialog.vue";
import { useRowMute } from "@/composables/downtimes/useRowMute";
import { useDowntimeRowActions } from "@/composables/downtimes/useDowntimeRowActions";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import FitItems from "@/components/common/FitItems.vue";
import { formatMs } from "@/utils/formatters";

type Mode = "all" | "browser";

// Extreme-left health rail — inset box-shadow so it paints regardless of
// border-collapse; rem width + token colour keep it theme-aware. Same vocabulary
// as Alerts and Pipelines: red = failing, amber = degrading, green = passing,
// grey = never reported.
// Full-row wash for the two rows that are not "just not green":
//   failing  → light red, because a failing check is the reason this page exists
//              and it is rare in a healthy estate;
//   paused   → muted grey, de-emphasis rather than alarm.
// A DEGRADED monitor keeps a clean row and reads from the amber rail: it is worth
// noticing, not worth acting on this second, and washing it too would put most of
// a wobbly estate in colour.
/** The badge text; Not measured says since when, so a long gap reads as one. */
const statusLabel = (row: any): I18nText => {
  if (row?.status === "not_measured" && row?.statusSince) {
    return t("synthetics.table.notMeasuredSince", { time: utcClock(row.statusSince) });
  }
  return resolveBadgeLabel("serviceStatus", row?.status);
};

const FAILING_STATUSES = new Set(["failed", "error", "misconfigured"]);

const monitorRowClass = (row: any): string => {
  const st = String(row?.status ?? "").toLowerCase();
  if (FAILING_STATUSES.has(st)) return "!bg-status-error-bg";
  return row?.enabled === false ? "!bg-surface-panel" : "";
};

const monitorRowStyle = (row: any): Record<string, string> => {
  const status = String(row?.status ?? "").toLowerCase();
  const color = FAILING_STATUSES.has(status)
    ? "var(--color-error-500)"
    : status === "warning" || status === "partial"
      ? "var(--color-warning-500)"
      : status === "passed"
        ? "var(--color-success-500)"
        : "var(--color-grey-400)";
  return { boxShadow: `var(--shadow-rail-geom) ${color}` };
};

const props = withDefaults(
  defineProps<{
    mode: Mode;
    data: any[];
    loading?: boolean;
    forbidden?: ForbiddenState;
    error?: string | null;
    /** IANA zone for the Last Check tooltip. Passed in: this table is a leaf
     *  component and must not reach into the store for it. */
    timezone?: string;
    emptyMessage?: I18nText;
    dataTest?: string;
    toggleLoadingMap?: Record<string, boolean>;
    triggerLoadingMap?: Record<string, boolean>;
    selectedIds?: string[];
    showFolderColumn?: boolean;
    bulkActionLoading?: boolean;
    hasFilters?: boolean;
    /** location id -> "Name (region)", for resolving `check.locations` ids to a
     *  human label. Falls back to the raw id when a location isn't in the map
     *  (e.g. deleted since the check last ran). */
    locationNames?: Record<string, string>;
    /** Check id to when its unsaved editor draft was written. */
    draftSavedAt?: Record<string, number>;
    pageSize?: number;
    currentPage?: number;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }>(),
  {
    pageSize: 20,
    loading: false,
    dataTest: "monitor-table",
    toggleLoadingMap: () => ({}),
    triggerLoadingMap: () => ({}),
    selectedIds: () => [],
    showFolderColumn: false,
    bulkActionLoading: false,
    hasFilters: false,
    locationNames: () => ({}),
    draftSavedAt: () => ({}),
  },
);

function locationLabel(id: string): string {
  return props.locationNames[id] ?? id;
}

// TanStack's sortUndefined only applies to undefined, so a never-run check has to read as that.
function responseTimeSortValue(row: any): number | undefined {
  return row.responseTime ?? undefined;
}

function responseTimeClass(row: any): string {
  // A browser value is whole-journey wall-clock time, so latency limits say nothing about it.
  if (row.type === "BROWSER") return "";
  if (row.responseTime < 300) return "text-status-success-text";
  return row.responseTime < 1000 ? "text-status-warning-text" : "text-status-error-text";
}

const emit = defineEmits<{
  "row-click": [row: any];
  edit: [row: any];
  "toggle-enabled": [row: any];
  duplicate: [row: any];
  run: [row: any];
  delete: [row: any];
  move: [row: any];
  "update:selectedIds": [ids: string[]];
  "delete-selected": [];
  "move-selected": [];
  "pause-selected": [];
  "enable-selected": [];
  "trigger-selected": [];
  "navigate-to-folder": [folderId: string];
  "empty-action": [actionId: string];
  "update:currentPage": [page: number];
  "update:pageSize": [size: number];
  "update:sortBy": [columnId: string];
  "update:sortOrder": [order: "asc" | "desc"];
  retry: [];
}>();

const oTableRef = ref<any>(null);

defineExpose({ restorePage: (page: number) => oTableRef.value?.restorePage?.(page) });

const { t } = useI18nTyped();

// Not a `withDefaults` default: that is evaluated once at module scope and would freeze the copy in the first-loaded locale.
const resolvedEmptyMessage = computed(() => props.emptyMessage ?? t("search.noResult"));

const localSelectedIds = computed({
  get: () => props.selectedIds ?? [],
  set: (val: string[]) => emit("update:selectedIds", val),
});

const { downtimesEnabled, muteDialogOpen, muteSelection, muteRows, openMuteDialog } =
  useRowMute<any>(
    () => "synthetics",
    (row) => String(row.id),
  );

// The list is a query, so a write's invalidation and a refused write's refetch both reload it.
const rowMuteActions = useDowntimeRowActions();

const selectedRows = computed(() =>
  props.data.filter((row: any) => localSelectedIds.value.includes(String(row.id))),
);

// ── Column definitions per mode ─────────────────────────────────────

const STATUS_COL: OTableColumnDef = {
  id: "status",
  header: t("synthetics.table.status"),
  accessorKey: "status",
  size: COL.status,
  minSize: 72,
  sortable: true,
  meta: { align: "left" },
};
const NAME_COL: OTableColumnDef = {
  id: "name",
  header: t("synthetics.table.check"),
  accessorKey: "name",
  size: COL.name,
  minSize: 120,
  sortable: true,
  hideable: true,
  meta: { isName: true, flex: true },
};
const TEST_NAME_COL: OTableColumnDef = {
  id: "name",
  header: t("synthetics.table.testName"),
  accessorKey: "name",
  size: COL.name,
  minSize: 120,
  sortable: true,
  hideable: true,
  meta: { isName: true, flex: true },
};
const URL_COL: OTableColumnDef = {
  id: "url",
  header: t("synthetics.table.url"),
  accessorKey: "url",
  size: COL.url,
  minSize: 140,
  sortable: false,
  hideable: true,
};
const TYPE_COL: OTableColumnDef = {
  id: "type",
  header: t("synthetics.table.type"),
  accessorKey: "type",
  size: COL.type,
  minSize: 72,
  sortable: true,
  hideable: true,
};
const HISTORY_COL: OTableColumnDef = {
  id: "history",
  header: t("synthetics.table.history"),
  accessorKey: "history",
  size: COL.history,
  minSize: 140,
  sortable: false,
  hideable: true,
};
const RESPONSE_TIME_COL: OTableColumnDef = {
  id: "responseTime",
  header: t("synthetics.table.response"),
  accessorFn: responseTimeSortValue,
  sortUndefined: "last",
  size: COL.responseTime,
  minSize: 72,
  sortable: true,
  meta: { align: "right" },
  hideable: true,
};
const PAGE_LOAD_COL: OTableColumnDef = {
  id: "responseTime",
  header: t("synthetics.table.pageLoad"),
  accessorFn: responseTimeSortValue,
  sortUndefined: "last",
  size: COL.responseTime,
  minSize: 80,
  sortable: true,
  meta: { align: "right" },
  hideable: true,
};
const UPTIME_COL: OTableColumnDef = {
  id: "uptime",
  header: t("synthetics.table.uptime"),
  accessorKey: "uptime",
  size: COL.uptime,
  minSize: 100,
  sortable: true,
  meta: { align: "right" },
  hideable: true,
};
const LOCATIONS_COL: OTableColumnDef = {
  id: "locations",
  header: t("synthetics.table.locations"),
  accessorKey: "locations",
  size: COL.locations,
  minSize: 90,
  sortable: false,
  hideable: true,
};
const INTERVAL_COL: OTableColumnDef = {
  id: "interval",
  header: t("synthetics.table.interval"),
  accessorKey: "interval",
  size: COL.interval,
  minSize: 60,
  sortable: false,
  hideable: true,
};
const LAST_CHECK_COL: OTableColumnDef = {
  id: "lastCheck",
  header: t("synthetics.table.lastCheck"),
  accessorKey: "lastCheck",
  size: COL.lastCheck,
  minSize: 72,
  sortable: false,
  hideable: true,
};
const LAST_RUN_COL: OTableColumnDef = {
  id: "lastCheck",
  header: t("synthetics.table.lastCheck"),
  accessorKey: "lastCheck",
  size: COL.lastCheck,
  minSize: 72,
  sortable: false,
  hideable: true,
};
const STEPS_COL: OTableColumnDef = {
  id: "steps",
  header: t("synthetics.table.steps"),
  accessorKey: "steps",
  size: COL.steps,
  minSize: 60,
  sortable: false,
  hideable: true,
};
// Wider than STEPS_COL (72): "3 tests" clips at that width.
const USED_BY_COL: OTableColumnDef = {
  id: "referencedBy",
  header: t("synthetics.table.usedBy"),
  accessorKey: "referencedBy",
  size: 90,
  minSize: 80,
  sortable: false,
  hideable: true,
};
const ACTIONS_COL: OTableColumnDef = {
  id: "actions",
  header: raw(""),
  accessorKey: "id",
  size: 190,
  minSize: 190,
  sortable: false,
  isAction: true,
};
const FOLDER_COL: OTableColumnDef = {
  id: "folder_name",
  header: t("synthetics.table.folder"),
  accessorKey: "folder_name",
  size: COL.folder,
  minSize: 90,
  sortable: true,
  hideable: true,
};

const columns = computed<OTableColumnDef[]>(() => {
  let cols: OTableColumnDef[];
  if (props.mode === "browser") {
    cols = [
      TEST_NAME_COL,
      URL_COL,
      STEPS_COL,
      USED_BY_COL,
      HISTORY_COL,
      PAGE_LOAD_COL,
      UPTIME_COL,
      LAST_RUN_COL,
      STATUS_COL,
      ACTIONS_COL,
    ];
  } else {
    cols = [
      NAME_COL,
      URL_COL,
      TYPE_COL,
      STATUS_COL,
      RESPONSE_TIME_COL,
      LOCATIONS_COL,
      INTERVAL_COL,
      LAST_CHECK_COL,
      ACTIONS_COL,
    ];
  }
  if (props.showFolderColumn) {
    const nameIdx = cols.findIndex((c) => c.id === "name");
    cols.splice(nameIdx + 1, 0, FOLDER_COL);
  }
  return cols;
});

function formatLocationsList(locations: string[]): string {
  return locations.map((l) => locationLabel(l)).join("\n");
}

/** `ok` and an absent state (no reference) render nothing; see `SyntheticListItem.reference_state`. */
function brokenReferenceLabel(state: string | undefined): I18nText | undefined {
  if (state === "missing") return t("synthetics.table.subtestMissing");
  if (state === "nested") return t("synthetics.table.subtestNested");
  return undefined;
}

// ── Spark tooltip ─────────────────────────────────────────────────────

interface HistoryTick {
  hour: string;
  nextHour: string;
  status: "up" | "down" | "deg";
  avgMs: number | null;
  checks: { loc: string; ok: boolean; ms: number | null }[];
}

const sparkTip = ref({ show: false, x: 0, y: 0, tick: null as HistoryTick | null });
let sparkHideTimer: ReturnType<typeof setTimeout> | null = null;

let sparkEl: HTMLElement | null = null;
const showSparkTip = (el: HTMLElement, tick: HistoryTick) => {
  sparkEl = el;
  if (sparkHideTimer) {
    clearTimeout(sparkHideTimer);
    sparkHideTimer = null;
  }
  const rect = el.getBoundingClientRect();
  sparkTip.value = { show: true, x: rect.left + rect.width / 2, y: rect.top - 10, tick };
};
const hideSparkTip = () => {
  sparkHideTimer = setTimeout(() => {
    sparkTip.value.show = false;
  }, 80);
};
const showSparkTickAt = (strip: HTMLElement, history: HistoryTick[], index: number) => {
  const shown = Math.max(0, Math.min(history.length - 1, index));
  const tickEl = strip.children[shown];
  if (tickEl instanceof HTMLElement) showSparkTip(tickEl, history[shown]);
};
// A mouse press focuses the strip too, with the hovered tick's tip already open.
const focusSparkTicks = (e: FocusEvent, history: HistoryTick[] = []) => {
  const strip = e.currentTarget as HTMLElement;
  if (!sparkTip.value.show || !strip.contains(sparkEl)) {
    showSparkTickAt(strip, history, history.length - 1);
  }
};
const stepSparkTick = (e: KeyboardEvent, history: HistoryTick[] = [], step: 1 | -1) => {
  const strip = e.currentTarget as HTMLElement;
  showSparkTickAt(strip, history, Array.from(strip.children).indexOf(sparkEl!) + step);
};
const keepSparkTip = () => {
  if (sparkHideTimer) {
    clearTimeout(sparkHideTimer);
    sparkHideTimer = null;
  }
};

onUnmounted(() => {
  if (sparkHideTimer) clearTimeout(sparkHideTimer);
});
</script>
