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

import type { InjectionKey } from "vue";

import type { I18nText } from "@/types/i18n";

import type {
  ActionResult,
  ApprovalBlockData,
  ApprovalDecision,
  ApprovalOutcome,
  ApprovalResult,
  PendingApproval,
  Sid,
} from "@/composables/assistant/pure";

/** The card as its component renders it: the transcript's block, plus the pending card's ids and expiry while it waits. */
export type ApprovalCardView = ApprovalBlockData &
  Partial<
    Pick<PendingApproval, "sessionId" | "turnId" | "expiresAt" | "askedIn" | "userExtendsLeft">
  >;

/** Every state a record renders; `waiting_elsewhere` is a card another tab of this browser holds, `standing` a write the user's grant let run with no card. */
export type ApprovalResultState = ApprovalOutcome["state"] | "waiting_elsewhere" | "standing";

/** What a record shows: its state, the decision's own record and, for an approve, the rows `/confirm` answered. */
export interface ApprovalResultView {
  state: ApprovalResultState;
  outcome: ApprovalOutcome | null;
  result: ApprovalResult | null;
}

/** A decision the card emits with the id of the card it was made on; the container posts it through the store. */
export interface ApprovalCardDecision {
  decision: ApprovalDecision;
  approvalId: string;
}

/** What a live record asks of the approvals runtime; a shared page provides none, so its records never act. */
export interface AssistantApprovalsHost {
  /** The card this tab holds for the session, which renders in the container instead of the record. */
  pendingId(sid: Sid): string | null;
  currentUser(): string;
  sendAgain(sid: Sid, approvalId: string): void;
  askAgain(sid: Sid, approvalId: string): void;
  /** Stop on a turn another tab is waiting on. */
  stop(sid: Sid): void;
  undo(sid: Sid, ledgerId: string): Promise<ActionResult>;
  /** No split budgets: cards are Deny and Reply only, so an expired one offers no Ask again (PO B96). */
  gated?(): boolean;
  /** A folder's display name; the card's arguments carry only its id. */
  folderName?(id: string): string | null;
  /** The chat the reader came from when they reached this request from another chat. */
  backTarget?(sid: Sid, approvalId?: string): { title: string; org?: string } | null;
  goBack?(sid: Sid): void;
}

/** One changed field: the old value struck through, the new one in the success colour. */
export interface ApprovalDiffRow {
  field: I18nText;
  value: I18nText;
  /** The value now; null when the change has no old side (a create, an added field). */
  before: I18nText | null;
  /** `before` is the "unknown" line, not a value: it is never drawn as one being replaced. */
  beforeUnknown?: boolean;
  /** A list read as its names only; the card keeps the full arguments under Details. */
  summary?: boolean;
}

/** A change in plain words, from the card's own data. */
export interface ApprovalSummary {
  what: I18nText;
  /** The object's state as the card carries it; `null` when it carries none. */
  now: I18nText | null;
  /** Every argument reads on the card's face, so Details can stay closed. */
  complete: boolean;
}

/** Provided by the shell beside the evidence host. */
export const assistantApprovalsHostKey: InjectionKey<AssistantApprovalsHost> =
  /* @__PURE__ */ Symbol("assistantApprovalsHost");
