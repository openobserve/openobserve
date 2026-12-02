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

const STORAGE_ITEM = "o2_invite_accept_proof";
const PROOF = /^[A-Za-z0-9]{43}$/;
const INVITE = /^[A-Za-z0-9]{1,64}$/;

/**
 * Moves the invitation email's `#accept=` proof and the invite it belongs to into this tab's
 * storage before the router runs, so no saved URL or history entry holds it.
 */
export function captureInviteProof(
  location: Pick<Location, "hash" | "pathname" | "search"> = window.location,
  history: Pick<History, "replaceState" | "state"> = window.history,
): void {
  const params = new URLSearchParams(location.hash.slice(1));
  const proof = params.get("accept");
  if (proof === null) return;
  const invite = params.get("invite") ?? "";
  if (PROOF.test(proof) && INVITE.test(invite)) {
    try {
      window.sessionStorage.setItem(STORAGE_ITEM, JSON.stringify({ proof, invite }));
    } catch {
      // Storage refused: Accept then confirms the email the usual way.
    }
  }
  params.delete("accept");
  params.delete("invite");
  const rest = params.toString();
  history.replaceState(
    history.state,
    "",
    `${location.pathname}${location.search}${rest ? `#${rest}` : ""}`,
  );
}

/** The proof the Accept of `invite` sends, if this tab opened that invitation's email link. */
export function heldInviteProof(invite: string): string | null {
  try {
    const held = JSON.parse(window.sessionStorage.getItem(STORAGE_ITEM) ?? "null");
    return held?.invite === invite && typeof held.proof === "string" ? held.proof : null;
  } catch {
    return null;
  }
}

/** The held proof as `invite:proof`, which an SSO sign-in this tab starts carries to the server. */
export function carriedInviteProof(): string | null {
  try {
    const held = JSON.parse(window.sessionStorage.getItem(STORAGE_ITEM) ?? "null");
    const whole = typeof held?.invite === "string" && typeof held.proof === "string";
    return whole ? `${held.invite}:${held.proof}` : null;
  } catch {
    return null;
  }
}

/** Accept spends the proof, so it is dropped once an invite is accepted. */
export function dropInviteProof(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_ITEM);
  } catch {
    // Nothing held.
  }
}
