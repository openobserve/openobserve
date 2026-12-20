// Copyright 2026 OpenObserve Inc.

// The server's ZO_SSO_LINK_LIFETIME_MINUTES default, for a config that does not carry it.
export const DEFAULT_SSO_LINK_MINUTES = 15;
// setTimeout fires at once for a longer delay.
const MAX_TIMER_MS = 2_147_483_647;
const ADDED_KEY = "o2_sso_code_added";

/** How long the server's emailed code works; once it ends the page says it expired. */
export function ssoLinkMinutes(zoConfig?: { sso_link_lifetime_minutes?: number }): number {
  const minutes = Number(zoConfig?.sso_link_lifetime_minutes);
  return Number.isFinite(minutes) && minutes >= 1 ? minutes : DEFAULT_SSO_LINK_MINUTES;
}

export function ssoLinkTimerMs(minutes: number): number {
  return Math.min(minutes * 60_000, MAX_TIMER_MS);
}

/** "0:59", "12:41", "23:59:59". */
export function formatCountdown(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  const [hours, minutes] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60)];
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(whole % 60)}`
    : `${minutes}:${pad(whole % 60)}`;
}

/** Remembers, across the sign-in redirect, that a code just added a way to sign in. */
export function rememberAddedSignIn(): void {
  try {
    window.sessionStorage.setItem(ADDED_KEY, "1");
  } catch {
    // Without storage the sign-in still works; only its toast is lost.
  }
}

/** Whether a code added a way to sign in before this sign-in, read once. */
export function takeAddedSignIn(): boolean {
  try {
    const added = window.sessionStorage.getItem(ADDED_KEY);
    window.sessionStorage.removeItem(ADDED_KEY);
    return added !== null;
  } catch {
    return false;
  }
}
