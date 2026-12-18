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

<!-- New alert's button and its starter: the library, the assistant panel and the form. -->
<template>
  <CreateStarter
    ref="starterRef"
    v-model:open="open"
    :panes="panes"
    :form-label="trigger === 'new' ? t('alertStarter.shell.formName') : undefined"
    :form-description="trigger === 'new' ? t('alertStarter.shell.formDescription') : undefined"
    :title="t('alertStarter.shell.dialogTitle')"
    :busy="reviewRef?.adding ?? false"
    @open-form="emit('open-form')"
  >
    <template #default="{ open: isOpen, toggle }">
      <OButton
        v-if="trigger === 'another-way' && panes.some((p) => p.availability !== 'hidden')"
        variant="outline"
        size="sm"
        icon-left="swap-horiz"
        aria-haspopup="dialog"
        :aria-expanded="isOpen"
        data-test="alert-starter-another-way"
        @click="toggle"
        >{{ t("alertStarter.shell.anotherWay") }}</OButton
      >
      <span v-else-if="trigger === 'new'" class="inline-flex">
        <OButton
          variant="primary"
          size="sm"
          :disabled="disabled"
          :focusable-unavailable="!!unavailableReason"
          :aria-label="newLabel"
          aria-haspopup="dialog"
          :aria-expanded="isOpen"
          data-test="alert-list-add-alert-btn"
          @click="toggle"
          >{{ t("alerts.add") }}
          <!-- Its bubble would cover the reason's; the button's name still says draft. -->
          <EditorDraftDot
            v-if="hasDraft"
            :saved-at="draftSavedAt ?? null"
            corner
            :tooltip="!unavailableReason"
            data-test="alert-list-add-alert-draft-dot"
          />
          <template v-if="unavailableReason" #unavailable-reason>{{ unavailableReason }}</template>
        </OButton>
        <OTooltip v-if="unavailableReason" side="bottom" :content="unavailableReason" />
      </span>
    </template>

    <template v-if="hasDraft && trigger === 'new'" #resume>
      <p
        class="text-text-secondary m-0 flex flex-wrap items-center gap-x-2 text-sm"
        data-test="alert-starter-resume-line"
      >
        <span>{{ draftLine }}</span>
        <OButton variant="link" size="xs" data-test="alert-starter-resume" @click="resume">{{
          t("alertStarter.shell.resume")
        }}</OButton>
      </p>
    </template>

    <template #pane-library>
      <BulkAddReview
        v-if="reviewing"
        ref="reviewRef"
        :entries="reviewEntries"
        :scope="scope"
        :start-folder="screenFolder()"
        :actions-to="reviewActions"
        @back="reviewing = false"
        @done="onBulkDone"
      />
      <AlertLibraryPane
        v-show="!reviewing"
        ref="libraryRef"
        v-model:selected="selected"
        v-model:scope="scope"
        :alert-type="alertType"
        :folder="screenFolder()"
        :note-to="reviewing ? null : libraryNote"
        @opened="open = false"
      />
    </template>

    <template #footer-end>
      <div ref="libraryNote" class="contents" />
      <div v-if="reviewing" ref="reviewActions" class="contents" />
      <OButton
        v-else-if="selected.length"
        variant="primary"
        size="sm"
        data-test="alert-starter-add-selected"
        @click="review"
        >{{
          t("alertStarter.shell.addSelected", { count: selected.length }, selected.length)
        }}</OButton
      >
    </template>
  </CreateStarter>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import CreateStarter from "@/components/create-starter/CreateStarter.vue";
import type {
  ChoiceAvailability,
  StarterPane,
  StarterScope,
} from "@/components/create-starter/createStarter.types";
import AlertLibraryPane from "@/components/alerts/starter/AlertLibraryPane.vue";
import BulkAddReview from "@/components/alerts/starter/BulkAddReview.vue";
import { useLibraryReadiness } from "@/components/alerts/starter/libraryPaneData";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { menuState } from "@/utils/featureGate";
import { useFeatureNames } from "@/composables/useFeatureLock";
import { markJustAdded, type JustAddedAlerts } from "@/utils/alerts/justAddedAlerts";
import { formatEditorDraftTime } from "@/utils/drafts/editorDraftStore";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { AlertLibraryEntry } from "@/types/alertLibrary";

const props = withDefaults(
  defineProps<{
    alertType?: "scheduled" | "anomaly_detection";
    /** "new" is the list's New alert button; "another-way" is the new-alert form header's Start another way. */
    trigger?: "new" | "another-way";
    disabled?: boolean;
    /** Why New alert is disabled; keeps the button focusable so the reason can be read. */
    unavailableReason?: I18nText;
    /** An unsaved new alert waits in this browser. */
    hasDraft?: boolean;
    draftSavedAt?: number | null;
  }>(),
  {
    alertType: "scheduled",
    trigger: "new",
    disabled: false,
    hasDraft: false,
    draftSavedAt: null,
  },
);

const emit = defineEmits<{
  /** Open the empty form (or the waiting draft); the host owns the route. */
  "open-form": [];
  /** Alerts were created and wait in `justAddedAlerts` for the list to mark them. */
  created: [];
}>();

const store = useStore();
const { t, locale } = useI18nTyped();
const { featureName } = useFeatureNames();

const open = ref(false);
const starterRef = ref<InstanceType<typeof CreateStarter> | null>(null);
const libraryRef = ref<{ entriesById(ids: string[]): AlertLibraryEntry[] } | null>(null);
const selected = ref<string[]>([]);
const scope = ref<StarterScope>({ kind: "all" });
const reviewing = ref(false);
const reviewRef = ref<InstanceType<typeof BulkAddReview> | null>(null);
const reviewEntries = ref<AlertLibraryEntry[]>([]);
// The bulk review's actions render here, in the panel's footer.
const reviewActions = ref<HTMLElement | null>(null);
const libraryNote = ref<HTMLElement | null>(null);

const router = useRouter();
// The alert lands in the folder on screen, as the form's own Save does.
const screenFolder = () => String(router?.currentRoute.value.query.folder ?? "default");

// Read before the starter opens, so the Library count is there from its first frame.
const library = useLibraryReadiness(() => props.alertType);
const loadLibrary = () => {
  if (libraryAvailability.value !== "hidden") library.load();
};
onMounted(loadLibrary);

// The same gates as the header assistant: edition, licence, then the org's own switch.
const aiAccess = computed(() =>
  checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig ?? {})),
);
const aiAvailability = computed<ChoiceAvailability>(() => {
  const zo = store.state.zoConfig ?? {};
  if (!aiAccess.value.allowed) return aiAccess.value.visible ? "locked" : "hidden";
  const state = menuState(zo.features, "ai_assistant", Boolean(zo.ai_enabled));
  return state === "enabled" ? "on" : state;
});
const aiLockedReason = computed(() =>
  aiAccess.value.allowed
    ? t("featureLock.headerLocked", {
        feature: featureName("ai_assistant") ?? t("featureLock.thisFeature"),
      })
    : t("featureLock.availableInEnterprise", { feature: t("menu.aiAssistant") }),
);
// The assistant panel takes it from here: a new chat with the sentence begun, which the user ends and sends.
const askAssistant = async (invoker: HTMLElement | null) => {
  const { openAssistant } = await import("@/composables/assistant");
  const result = await openAssistant({
    entryKind: "object_verb",
    entryVerb: "ask",
    objectKind: "alert",
    intent: "stage",
    thread: "new",
    payload: { chips: [], text: `${t("alertStarter.shell.aiPrompt")} ` },
    invoker,
  });
  // A refused door opens nothing, so the locked panel says why, as the header button does.
  if (!result.ok && ["no_permission", "off_for_org"].includes(result.reason)) {
    const { openLockedPanel } = await import("@/components/ai-assistant/shell/shellHelpers");
    openLockedPanel(invoker);
  }
};

// Raw split, the same rule AlertSectionTabs hides the Library tab by.
const libraryAvailability = computed<ChoiceAvailability>(() =>
  (store.state.zoConfig?.custom_hide_menus ?? "").split(",").includes("alertLibrary")
    ? "hidden"
    : "on",
);

const panes = computed<StarterPane[]>(() => [
  {
    id: "library",
    label: t("alertStarter.shell.library"),
    description: t("alertStarter.shell.libraryDescription"),
    count: library.count.value,
    availability: libraryAvailability.value,
  },
  {
    id: "ai",
    label: t("alertStarter.shell.createWithAi"),
    description: t("alertStarter.shell.aiDescription"),
    count: null,
    availability: aiAvailability.value,
    lockedReason: aiLockedReason.value,
    run: askAssistant,
  },
]);

const newLabel = computed(() =>
  props.hasDraft ? t("common.editorDraft.newDot", { label: t("alerts.add") }) : undefined,
);

const draftLine = computed(() =>
  props.draftSavedAt == null
    ? t("alertStarter.shell.draftWaiting")
    : t("alertStarter.shell.draftWaitingSince", {
        date: formatEditorDraftTime(
          props.draftSavedAt,
          locale.value,
          store.state.timezone || undefined,
        ),
      }),
);

// Ticks name rows of one type's manifest; another type's tab cannot resolve them.
watch(
  () => props.alertType,
  () => (selected.value = []),
);

watch(open, (now) => {
  if (now) {
    loadLibrary();
    return;
  }
  // Closing on a partial failure counts as Done, or the ticks left would add the same alerts again.
  const added = reviewing.value ? reviewRef.value?.finished() : null;
  if (added) {
    markJustAdded(added);
    selected.value = [];
  }
  reviewing.value = false;
});

const review = () => {
  reviewEntries.value = libraryRef.value?.entriesById(selected.value) ?? [];
  reviewing.value = true;
};

const onCreated = (added: JustAddedAlerts) => {
  markJustAdded(added);
  open.value = false;
  emit("created");
};

const onBulkDone = (added: JustAddedAlerts) => {
  selected.value = [];
  reviewing.value = false;
  onCreated(added);
};

const resume = () => {
  open.value = false;
  emit("open-form");
};

defineExpose({
  /** New alert, `n` and `Shift N`: the starter, nothing picked. */
  openStarter: () => starterRef.value?.openStarter(),
  /** Create with AI works here, so the empty state can offer it beside the form. */
  aiReady: computed(() => aiAvailability.value === "on"),
  askAssistant,
});
</script>
