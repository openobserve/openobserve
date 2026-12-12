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

export {
  createAssistantStore,
  useAssistantPlacement,
  useAssistantSession,
  useAssistantStore,
} from "./assistantStore";
export { assistantStore } from "./runtime";
export { openTabWithoutOpener } from "./uiHelpers";
export { useAssistantCapability } from "./useAssistantCapability";
export {
  useAssistantCredits,
  useCreditNotice,
  type CreditRefusalContext,
  type CreditThreshold,
} from "./useAssistantCredits";
export { openAssistant, type OpenAssistantCall } from "./openAssistant";
export { useDeepLinkDoor } from "./useDeepLinkDoor";
export { useAssistantName } from "./uiHelpers";
export { useAssistantClient } from "./useAssistantClient";
export { parseStream, extractFrames } from "./sseParser";
export { toAssistantError, ASSISTANT_ERROR_CODES } from "./assistantErrors";
export { STALL_MS, elapsedText, turnStatusText } from "./turnStateMachine";
export { starterPayload, widerPeriodText } from "./chatHelpers";
export { useAssistantStarters } from "./useAssistantStarters";
export { groupOf, isHelperChat, originOf, useAssistantHistory } from "./useAssistantHistory";
export type {
  FloatingWindow,
  MinimiseReason,
  WindowCorner,
  WindowGeometry,
} from "./assistantStore.types";
export type {
  AssistantHistory,
  DeletedNotice,
  HistoryAnnouncement,
  HistoryListState,
  HistoryPending,
  ImportView,
} from "./useAssistantHistory";
export type { ElsewhereView } from "./historyElsewhere";
export { LOCAL_CAP } from "./historyDb";
export { useChatExport } from "./useChatExport";
export { handoffSummary, type HandoffSummary } from "./handoffSummary";
export {
  assistantFocusCard,
  assistantGoToAnswer,
  historyTargetAbove,
  registerAssistantFocusTarget,
  registerContainerCloser,
  registerEscapeRung,
  registerHistoryTarget,
  runEscapeLadder,
  runHistoryTarget,
  stopLadderEscape,
  windowRootSelector,
  useAssistantOpenChord,
  useAssistantShortcuts,
} from "./shortcuts";
export { refreshPageContext, useAssistantContext } from "./context/useAssistantContext";
export type { ContextDraft } from "./context/useAssistantContext";
export { focusWhenReady } from "./uiHelpers";
export {
  INTERNAL_FIELDS,
  MAX_ATTACHED_BYTES,
  MAX_ATTACHED_ROWS,
  byteSize,
  chipSecondaryOf,
  chipStateOf,
  contextChipFor,
  fieldRowOf,
  isLongPaste,
  pastedTextChip,
  periodMs,
  shortLabelFor,
  timeChipOf,
  timeRangeShortText,
  timeRangeText,
  timeWindowOf,
  truncateChip,
} from "./context/contextChips";
export {
  legacyAutoSend,
  legacyPayloadToChips,
  legacyRelayArgs,
} from "./context/legacyPayloadToChips";
export { serialize } from "./context/serialize";
export {
  hidesAttachments,
  minuteLabel,
  parseAttachmentBlocks,
  prepareTurns,
  projectRecord,
} from "./record";
export type { ProjectRecordOptions, RecordAudience, StoredTurn } from "./record";
export {
  MAIN_MIN_REM,
  MAX_IMAGES,
  MAX_CHIP_BYTES,
  MAX_PROMPT_CHARS,
  NAV_RAIL_REM,
  SIDEBAR_MIN_REM,
  UNDO_WINDOW_MS,
  headerLightOf,
  isRunning,
  openWindowsOf,
  sessionView,
} from "./assistantStore";
export { defaultWidthRem, sidebarWidthFor } from "./uiHelpers";
export {
  MAX_FLOATING_CHATS,
  TEAR_OFF_REM,
  TRAY_FOOTPRINT_REM,
  WINDOW_DEFAULT_H_REM,
  WINDOW_DEFAULT_W_REM,
  WINDOW_MIN_H_REM,
  WINDOW_MIN_W_REM,
  WINDOW_NARROW_REM,
  WINDOW_STEP_REM,
  clampRect,
  coversFully,
  defaultGeometry,
  dropTargetAt,
  geometryOf,
  intersects,
  openWindowCap,
  rectOf,
  resizeRect,
  sizeLimits,
  snapRect,
} from "./windows";
export type { DropTarget, PageArea, ResizeEdge, WindowRect } from "./windows";
export {
  readRecall,
  readRecentMentions,
  pushRecentMention,
  readHints,
  readSidebar,
  markHintSeen,
  migrateHome,
  writeHome,
  readVoiceOptIn,
  writeVoiceOptIn,
  readApprovalDetailsOpen,
  writeApprovalDetailsOpen,
  watchPrefs,
  isLauncherDismissed,
  launcherDismissalVersion,
  setLauncherDismissed,
} from "./prefs";
export { assistantDashboardDraft, clearDashboardDraft } from "./actions/appliers/drafts";
export { QUEUE_LIMIT, queuedDraftSid, queuedDraftSids, steerLedgerSid } from "./drafts";
export {
  assistantObjectNameKey,
  focusDockComposer,
  hostRegistry,
  isDockOpen,
  isPageHost,
  queueDockStage,
  reportDockWidth,
  useAssistantDockHost,
  useAssistantDockToggle,
  useDockedEditor,
} from "./hostAdapter";
export { scheduleResizeSignal, useAssistantPanelWidth } from "./useAssistantPanelWidth";
export {
  PROPOSAL_LANGUAGE_NAMES,
  proposalFor,
  useEditorProposal,
  withProvenance,
  withoutProvenance,
} from "./useEditorProposal";
export { createHintChannel } from "./hints";
export {
  askLeaveGuard,
  assistantLifecycle,
  registerLifecycleDialogs,
  runLeaveGuards,
  useAssistantLeaveGuard,
  useLifecycleQuestion,
} from "./lifecycle";
export {
  hostOrgName,
  markSignedIn,
  useOtherAccountSignedIn,
  useSignedOutElsewhere,
  stopElsewhere,
  turnLockKey,
  useTurnLock,
} from "./runtimeHandle";
export { queryRunOf } from "./actions/appliers/query";
export { runAgentKey, runsCounts, shownSids, useAssistantRuns, RUN_CAP_DEFAULT } from "./runs";
export type { AssistantRuns, RunRow, RunStatus, RunsCounts } from "./runs";
export {
  DELETE_TTL_MS,
  PERMISSION_TTL_MS,
  approvalClock,
  approvalDuration,
  approvalEntity,
  approvalHeading,
  approvalOutcomeOf,
  approvalTargetHref,
  approvalTargetRoute,
  entityKeyOf,
  assistantApprovals,
  useAssistantApprovals,
} from "./useAssistantApprovals";
export { isMeteredCredit } from "./consent";
export { orgDisplayName } from "./chatHelpers";
export {
  assistantKeydownAt,
  noteAssistantKeydown,
  useAssistantIdleFocus,
} from "./useAssistantIdleFocus";
export type { TurnStatusText } from "./turnStateMachine";
export type { AssistantContextView } from "./context/useAssistantContext";
export type { ChipState, SeesRow, TimeWindow } from "./context/contextChips";
export type { RecallEntry } from "./prefs";
export { createWalkthroughHost } from "./walkthrough";
export type { DashboardDraft } from "./actions/registry";
export type {
  AssistantDockHost,
  AssistantDockHostOptions,
  DockedEditor,
  DockedEditorConfig,
} from "./hostAdapter";
export type { AssistantPanelWidth } from "./useAssistantPanelWidth";
export type {
  AiLabelState,
  EditorBinding,
  EditorProposal,
  PendingProposal,
  ProposalChecks,
  ProposalChoice,
  ProposalHost,
  ProposalLanguage,
  ProposalProvenance,
} from "./useEditorProposal";
export type { AssistantHintChannel } from "./hints";
export type { ApprovalsRuntime } from "./useAssistantApprovals";
export type { AssistantIdleFocus } from "./useAssistantIdleFocus";
export type {
  ApprovalBlockData,
  ConsentNoteData,
  PolicyBlockData,
  ResolvedBlockData,
} from "./reducer";
export type { AssistantLifecycle, LeaveGuard, LifecycleQuestion, OpenQuestion } from "./lifecycle";
export type { InsertOutcome } from "./actions/appliers/editor";
export type { AssistantScope, AssistantStartersInput, Starter } from "./useAssistantStarters";
export type { AssistantClient, FrameSink, SendResult, TailResult } from "./useAssistantClient";
export type * from "./assistantStore.types";
export type * from "./turnStates";
export type * from "./frames";
export type * from "./context/types";
export type * from "./actions/types";
