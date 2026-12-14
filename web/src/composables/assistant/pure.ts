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

import type { ComputedRef, InjectionKey, ShallowRef } from "vue";

import type { ChatMessage, TurnOutcomeRecord } from "@/ts/interfaces/chat";
import type { I18nText } from "@/types/i18n";

import type { QueryRun } from "./actions/appliers/query";
import type { ActionResult, AssistantAction } from "./actions/types";
import type {
  AssistantCapability,
  AssistantErrorAction,
  AssistantHostAdapter,
  AssistantSession,
  Sid,
} from "./assistantStore.types";
export type { CreditMode, GateCode } from "./assistantStore.types";

export { ASSISTANT_SURFACES_SELECTOR } from "./uiHelpers";
// The one `_search_stream` client that folds partitions and cancels server-side on abort; Drill down shares it.
export { streamSearch, type SearchStream } from "./actions/streamSearch";
export {
  ASSISTANT_SET_QUERY_KEY,
  decodeAssistantSet,
  encodeAssistantSet,
  type AssistantSetField,
} from "./chatHelpers";
export { HELPER_PREFIXES, HELPER_REQUEST_STARTS, type HelperLanguage } from "./chatHelpers";
export {
  AI_HOME_TAB,
  HOME_TAB_QUERY_KEY,
  THREAD_QUERY_KEY,
  fullThreadLocation,
  fullTabPending,
  homeAskLocation,
  isFullThreadRoute,
  isHomeAskShown,
  leaveFullTabHandoff,
  movedToTab,
  newChatHandoffWaiting,
  pushFromThread,
  startingOver,
  startOverOnHost,
  takeFullTabHandoff,
  threadHost,
  threadParam,
  withoutThread,
  homeQueryFrom,
  askOrigin,
  noteNavigation,
} from "./fullThreadRoute";
export type { AskOrigin, FullTabHandoff } from "./fullThreadRoute";
export { INLINE_HOST_IDS, isDockHostId } from "./chatHelpers";
export { openTabWithoutOpener } from "./uiHelpers";
export { answerTextOf, lastAnswerOf, markdownMessage } from "./chatHelpers";
export { useAssistantName } from "./uiHelpers";
export { useViewedChat, viewedChatSids } from "./uiHelpers";
export {
  epochMsOf,
  foldTurns,
  hidesAttachments,
  mergeIncremental,
  messagesFromTurns,
  minuteLabel,
  parseAttachmentBlocks,
  prepareTurns,
  projectRecord,
} from "./record";
export type { ProjectRecordOptions, RecordAudience, StoredTurn } from "./record";
export { approvalResumeOf, isApprovalResumePrompt, type ApprovalResume } from "./approvalResume";
export {
  approvalFailureText,
  readableReason,
  REFUSAL_TEXT,
  refusalCodeOf,
} from "./approvalRefusal";
export {
  DEFAULT_AGENT,
  agentIdOf,
  agentMatches,
  agentName,
  agentPolicy,
  agentPurpose,
  agentReason,
  agentSuggestTitle,
  currentAgent,
  nextAgent,
  rosterOffersChoice,
} from "./agents";
export { ERROR_LEDGER } from "./assistantErrors";
export {
  elapsedMs,
  errorTitle,
  failedAfterChange,
  outcomeError,
  outcomeRecordOf,
  stepDoneLabel,
  stepLabel,
  stepLabelOf,
  toolWords,
  turnStatusText,
  STALL_MS,
  type TurnProgress,
} from "./turnStateMachine";
export { isRunning, isTerminal } from "./turnStates";
export { isVendorLabel } from "./vendorTools";
export { orgDisplayName, widerPeriodText } from "./chatHelpers";
export { extractFrames, extractTailFrames } from "./sseParser";
export { extractStreamText } from "./reducer";
export { diffCounts, diffLines, type DiffLine } from "./lineDiff";
export {
  assistantObjectNameKey,
  isDockOpen,
  focusDockComposer,
  queueDockStage,
  useAssistantDockToggle,
  useDockedEditor,
  type AssistantDockHost,
  type DockedEditor,
  type DockedEditorConfig,
  type QueryEditorAssistant,
} from "./hostAdapter";
export {
  scheduleResizeSignal,
  useAssistantPanelWidth,
  type AssistantPanelWidth,
} from "./useAssistantPanelWidth";
export { useAssistantLeaveGuard, type LeaveGuard } from "./lifecycleQuestions";
export {
  hostOrgName,
  markSignedIn,
  runtimeHandle,
  useAssistantGate,
  useOtherAccountSignedIn,
  useSignedOutElsewhere,
  turnLockKey,
  useTurnLock,
  agentStore,
} from "./runtimeHandle";
export type { InsertOutcome } from "./actions/appliers/editor";
export { PROPOSAL_LANGUAGE_NAMES, proposalFor, useEditorProposal } from "./useEditorProposal";
export { validateProposal, type ProposalValidation } from "./queryValidation";
export type {
  AiLabelState,
  EditorProposal,
  PendingProposal,
  ProposalChecks,
  ProposalChoice,
  ProposalHost,
  ProposalProvenance,
} from "./useEditorProposal";
export {
  MAX_HIT_ROWS,
  answerDataAt,
  answerQueriesAllEmpty,
  isStaleAnswer,
  chipOpenQuery,
  claimNumbers,
  fenceQuery,
  footerOf,
  manualRouteOf,
  promptRange,
  queryCount,
  stateOf,
  trailGroups,
  trailRowCount,
  stepsOf,
  toolLinksOf,
  turnAnnotationKey,
  windowsOf,
} from "./evidence";
export {
  MARKDOWN_LINK_ROUTES,
  rebuildMarkdownTarget,
  buildNavigationRoute,
  generateNavigationFromToolResult,
  navigationObjectKey,
  type LinkKind,
  type LinkTarget,
} from "./navigationRoutes";
export type {
  FenceQuery,
  FindingsData,
  FooterData,
  LinkBlockData,
  QueryBlockData,
  StepFacts,
  StepKind,
  StepResult,
  StepStateName,
  TrailGroup,
} from "./evidence";
export { narrationLine, narrationOf, rowNarration, type NarrationSplit } from "./narration";
export type { QueryRun } from "./actions/appliers/query";
export { approvalCardOf, canAlwaysAllow, recordedLedger } from "./actions/appliers/approval";
export {
  approvalDiff,
  approvalCoversTargets,
  approvalEditor,
  approvalToolEntity,
  approvalNotifies,
  approvalFolderId,
  approvalStream,
  approvalUntil,
  approvalName,
  approvalObjectId,
  approvalVerb,
  isApprovalChange,
  type ApprovalDiff,
  type ApprovalDiffRow,
  type ApprovalEditor,
  type ApprovalVerb,
} from "./approvalAnatomy";
export {
  approvalClock,
  isReplyingTo,
  approvalDuration,
  approvalEntity,
  approvalHeading,
  approvalNoun,
  approvalOutcomeOf,
  approvalTargetHref,
  approvalTargetName,
  approvalTargetNames,
  approvalTargetRoute,
  approvalTotal,
  approvalVerbText,
  entityKeyOf,
  remoteApprovalState,
  undoLimitsApply,
} from "./useAssistantApprovals";
export type {
  ApprovalBlockData,
  ConsentNoteData,
  PolicyBlockData,
  ResolvedBlockData,
  ResolvedGrant,
} from "./reducer";
export type { TurnStatusText } from "./turnStateMachine";
export type { AttachmentBlock } from "./record";
export type * from "./assistantStore.types";
export type * from "./turnStates";
export type * from "./frames";
export type * from "./context/types";
export type * from "./actions/types";

/** The live half of an answer's evidence: dispatch, session state and run results; a shared page provides none. */
export const assistantEvidenceHostKey: InjectionKey<AssistantEvidenceHost> =
  /* @__PURE__ */ Symbol("assistantEvidenceHost");

/** Lets a readonly transcript read messages without importing the runtime store. */
export const assistantSessionSourceKey: InjectionKey<(sid: Sid) => ComputedRef<ChatMessage[]>> =
  /* @__PURE__ */ Symbol("assistantSessionSource");

/** The live half of a transcript: the session's turn, view state and actions, provided by the shell. */
export const assistantTranscriptHostKey: InjectionKey<AssistantTranscriptHost> =
  /* @__PURE__ */ Symbol("assistantTranscriptHost");

/** The full page's walkthrough pane; side and floating containers provide none (D5). */
export const assistantWalkthroughKey: InjectionKey<AssistantWalkthroughHost> =
  /* @__PURE__ */ Symbol("assistantWalkthrough");

/** Which answer's steps the pane shows; the transcript fills `entry` from the turn it names. */
export interface AssistantWalkthroughHost {
  turnId: ComputedRef<string | null>;
  entry: ShallowRef<AssistantWalkthroughEntry | null>;
  toggle(turnId: string): void;
  /** Moves an open pane to a new answer; a closed pane stays closed. */
  follow(turnId: string): void;
  close(): void;
  /** Opens the pane on a cited answer and names the step it should ring. */
  reveal(turnId: string, callId: string): void;
  /** The step a citation named; a new object per citation, cleared by any other open or close. */
  revealed: ShallowRef<{ callId: string } | null>;
}

export interface AssistantWalkthroughEntry {
  message: ChatMessage;
  turn: AssistantTurnView | null;
  live: boolean;
}

/** What a live transcript reads of its session and asks of the store; a shared page provides none (constraint 29). */
export interface AssistantTranscriptHost {
  session(sid: Sid): AssistantSession | null;
  setFollow(sid: Sid, follow: boolean): void;
  setScroll(sid: Sid, top: number | "bottom"): void;
  selectVersion(sid: Sid, turnId: string, n: number): void;
  /** Runs the one action of an outcome block (`30` §4.1). */
  outcomeAction(
    sid: Sid,
    action: AssistantErrorAction | "continue",
    outcome: TurnOutcomeRecord,
  ): void;
  isAdmin(): boolean;
  /** Server persistence: Retry save can apply (`80` §1.3). */
  persistence(): boolean;
  online(): boolean;
  /** The last turn still has the snapshot a Retry resends (HT-03 AC 5). */
  canRetry(sid: Sid): boolean;
  /** After a turn action whose control unmounts (`95` §3, HT-04 AC 10). */
  focusComposer(): void;
}

/** What evidence blocks ask of the live store; every action still goes through `dispatch`. */
export interface AssistantEvidenceHost {
  dispatch(sid: Sid, action: AssistantAction): Promise<ActionResult>;
  session(sid: Sid): AssistantSession | null;
  capability(): AssistantCapability;
  queryRun(sid: Sid, blockId: string): QueryRun | null;
  /** Docked or with unsaved changes: Open in new tab is the primary. */
  prefersNewTab(): boolean;
  currentOrg(): string | null;
  /** The persisted "Opened · {time}" of a link card. */
  markOpened(sid: Sid, blockId: string): void;
  toggleStep(sid: Sid, callId: string): void;
  /** Speaks through the composer's status region, the one the container owns. */
  announce(sid: Sid, text: I18nText): void;
  /** The editor a docked container sits beside, whose Insert previews a diff there. */
  host?(): AssistantHostAdapter | null;
}

/** What an answer's evidence knows of its turn; the transcript builds it. */
export interface AssistantTurnView {
  sid: Sid | null;
  /** The raw turn id: store keys, annotations and Re-run use it. */
  turnId: string;
  /** The session's org; a query block carries it. */
  org: string;
  prompt: ChatMessage | null;
  /** The page's window when the prompt was sent, kept with the session's annotations. */
  askedWindow?: { from: number; to: number } | null;
  /** False on a readonly page with no explorer behind it: evidence offers no Open. */
  openable?: boolean;
  outcome: "live" | "done" | "done_not_saved" | "stopped" | "failed";
  isLast: boolean;
  /** When a live turn started, for the trail's running duration. */
  startedAt: number | null;
  /** A share made with tool data hidden: the trail shows a count, nothing expands. */
  hiddenByOwner?: boolean;
}
