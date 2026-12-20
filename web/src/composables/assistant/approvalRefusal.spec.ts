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

import { describe, expect, it } from "vitest";

import { raw, type TranslateFn } from "@/types/i18n";

import { approvalFailureText } from "./approvalRefusal";

const t = ((key: string) => raw(key)) as unknown as TranslateFn;

describe("approvalFailureText", () => {
  // A failed row whose message holds OpenObserve's JSON-RPC refusal body.
  const stored = (reason: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: `Tool 'delete_dashboard' changes data and needs the user's approval (${reason})`,
        data: { reason },
      },
    });

  it.each([
    [{ code: "missing" }, "assistant.approval.refusal.unverified"],
    [{ code: "malformed" }, "assistant.approval.refusal.unverified"],
    [{ code: "bad_signature" }, "assistant.approval.refusal.unverified"],
    [{ code: "approval_rejected", message: stored("x") }, "assistant.approval.refusal.unverified"],
    [{ code: "not_configured" }, "assistant.approval.refusal.notConfigured"],
    [{ code: "approval_secret_unset" }, "assistant.approval.refusal.notConfigured"],
    [{ code: "expired" }, "assistant.approval.refusal.expired"],
    [{ code: "replayed" }, "assistant.approval.refusal.replayed"],
    [{ code: "grant_not_live" }, "assistant.approval.refusal.grantRevoked"],
    [{ code: "permission_denied" }, "assistant.approval.refusal.forbidden"],
    [{ code: "not_attempted" }, "assistant.approval.refusal.notAttempted"],
    [{ message: stored("bad_signature") }, "assistant.approval.refusal.unverified"],
    [{ message: stored("replayed").slice(0, 300) }, "assistant.approval.refusal.replayed"],
    [{ code: "404" }, "assistant.approval.reason.notFound"],
    [{ message: 'Error 400: {"detail":"title is required"}' }, "title is required"],
    [{ message: '{"trace":{"id":7}}' }, "assistant.approval.refusal.unknown"],
    [{ message: '{"error":{"message":"cut short' }, "assistant.approval.refusal.unknown"],
    [{ code: "made_up" }, "assistant.approval.refusal.unknown"],
  ])("%j reads as %s", (item, sentence) => {
    expect(approvalFailureText(item, t)).toBe(sentence);
  });
});
