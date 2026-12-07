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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureInviteProof, carriedInviteProof, heldInviteProof } from "./inviteProof";

const PROOF = "Ab3".repeat(14) + "x";
const INVITE = "2aXk".repeat(6) + "abc";
const page = "/web/iam/invitations";

describe("captureInviteProof", () => {
  beforeEach(() => window.sessionStorage.clear());

  it.each([
    ["a proof is kept with its invite", `#accept=${PROOF}&invite=${INVITE}`, PROOF, page],
    ["other fragment keys stay", `#accept=${PROOF}&invite=${INVITE}&tab=x`, PROOF, `${page}#tab=x`],
    ["a malformed proof is dropped", `#accept=<script>&invite=${INVITE}`, null, page],
  ])("%s", (_name, hash, held, url) => {
    const history = { state: null, replaceState: vi.fn() };
    captureInviteProof({ hash, pathname: page, search: "" }, history);
    expect(heldInviteProof(INVITE)).toBe(held);
    expect(carriedInviteProof(), "what a sign-in carries").toBe(held && `${INVITE}:${held}`);
    expect(history.replaceState).toHaveBeenCalledWith(null, "", url);
  });

  it("holds the proof back from another invite's Accept", () => {
    const history = { state: null, replaceState: vi.fn() };
    captureInviteProof(
      { hash: `#accept=${PROOF}&invite=${INVITE}`, pathname: page, search: "" },
      history,
    );
    expect(heldInviteProof("other")).toBeNull();
  });

  it("leaves a URL without a proof alone", () => {
    const history = { state: null, replaceState: vi.fn() };
    captureInviteProof({ hash: "#sub_key=x", pathname: "/web/", search: "" }, history);
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});
