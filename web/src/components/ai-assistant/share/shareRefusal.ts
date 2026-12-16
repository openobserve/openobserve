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

import { toAssistantError } from "@/composables/assistant";
import type { I18nKey } from "@/types/i18n";

/** The org's policy refused this kind of link; unlike a role's 403, other kinds may still work. */
export function orgPolicyRefused(err: unknown): boolean {
  const error = toAssistantError(err, { phase: "mutation" });
  // Members cannot read the policy, and the 403 has no code of its own (shares.rs, sharing_allowed).
  return (
    error.httpStatus === 403 && /turned off for this organization/i.test(error.serverMessage ?? "")
  );
}

/** What a failed share create says, and whether Retry can help: only when the server calls it retryable. */
export function shareCreateRefusal(err: unknown): { message: I18nKey; retry: boolean } {
  const error = toAssistantError(err, { phase: "mutation" });
  // The 400 for an empty chat has no code of its own, only this message (shares.rs, NO_SEQ).
  const empty = error.httpStatus === 400 && /no stored messages/i.test(error.serverMessage ?? "");
  const off = orgPolicyRefused(err);
  const message: I18nKey = empty
    ? "assistant.share.noStoredMessages"
    : off
      ? "assistant.share.turnedOffForOrg"
      : "assistant.share.createFailed";
  return { message, retry: !off && error.retryable };
}
