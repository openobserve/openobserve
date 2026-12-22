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

import { onBeforeUnmount, readonly, ref, shallowRef } from "vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import aiToolsets from "@/services/ai_toolsets";
import { useI18nTyped } from "@/types/i18n";
import { TOOLSET_OAUTH_CHANNEL, isToolsetOAuthCallbackMessage } from "@/utils/toolsetOAuth";

export const TOOLSET_OAUTH_POPUP_NAME = "openobserve-toolset-oauth";
const POPUP_FEATURES = "popup,width=720,height=760,resizable=yes,scrollbars=yes";
const POPUP_WATCH_INTERVAL_MS = 500;
const POPUP_CLOSE_GRACE_MS = 1_000;
// The server's OAuth state lasts 10 minutes; a code for it can arrive until then.
const STATE_LIFETIME_MS = 10 * 60_000;

/** The vendor's own page only: HTTPS, on the origin of the toolset's stored `authorize_url`. */
export function isAuthorizeUrl(
  url: string,
  storedAuthorizeUrl: string | undefined,
  httpsOnly = false,
): boolean {
  try {
    const target = new URL(url);
    if (httpsOnly) return target.protocol === "https:";
    return (
      target.protocol === "https:" &&
      !!storedAuthorizeUrl &&
      target.origin === new URL(storedAuthorizeUrl).origin
    );
  } catch {
    return false;
  }
}

export interface UseToolsetOAuthConnectOptions {
  /** The org the form opened in; every call goes to it. */
  org: string;
  toolsetId: () => string | undefined;
  /** The `authorize_url` as stored, not as typed: it is what the popup may open. */
  storedAuthorizeUrl: () => string | undefined;
  /** A shared app's URL is the operator's and unknown to the org, so only HTTPS is checked. */
  sharedApp?: () => boolean;
  /** Runs after the exchange, to reload the toolset. */
  onConnected: () => void | Promise<void>;
  /** Takes a 403 instead of the failure toast, which would blame the app's settings. */
  onForbidden?: () => void;
}

const forbidden = (err: unknown): boolean =>
  (err as { response?: { status?: number } })?.response?.status === 403;

export function useToolsetOAuthConnect(options: UseToolsetOAuthConnectOptions) {
  const { t } = useI18nTyped();

  const connecting = ref(false);
  const oauthWindow = shallowRef<Window | null>(null);
  let popupWatcher: number | undefined;
  let popupCloseGraceTimer: number | undefined;
  let stateExpiryTimer: number | undefined;
  let channel: BroadcastChannel | null = null;
  // Fixed when the popup opens, so the exchange goes where the code was requested. `state` is the
  // one in the authorize URL; only a callback naming it is taken, as other tabs share the channel.
  let target: { org: string; id: string; state: string } | null = null;

  const stopPopupWatcher = (): void => {
    if (popupWatcher !== undefined) {
      window.clearInterval(popupWatcher);
      popupWatcher = undefined;
    }
  };

  const release = (close: boolean): void => {
    stopPopupWatcher();
    if (popupCloseGraceTimer !== undefined) {
      window.clearTimeout(popupCloseGraceTimer);
      popupCloseGraceTimer = undefined;
    }
    if (stateExpiryTimer !== undefined) {
      window.clearTimeout(stateExpiryTimer);
      stateExpiryTimer = undefined;
    }
    channel?.close();
    channel = null;
    target = null;
    if (close && oauthWindow.value && !oauthWindow.value.closed) oauthWindow.value.close();
    oauthWindow.value = null;
    connecting.value = false;
  };

  const handleOAuthMessage = async (event: MessageEvent<unknown>): Promise<void> => {
    const callback = event.data;
    if (
      !isToolsetOAuthCallbackMessage(callback) ||
      !target?.state ||
      callback.state !== target.state
    ) {
      return;
    }

    const { org, id } = target;
    release(true);
    if (callback.error) {
      toast({ variant: "error", message: t("aiToolset.oauth.authorizationDenied") });
      return;
    }

    connecting.value = true;
    try {
      await aiToolsets.oauthExchange(org, id, { code: callback.code, state: callback.state });
    } catch (err) {
      connecting.value = false;
      if (forbidden(err) && options.onForbidden) options.onForbidden();
      else toast({ variant: "error", message: t("aiToolset.oauth.exchangeFailed") });
      return;
    }
    toast({ variant: "success", message: t("aiToolset.oauth.connectedToast") });
    try {
      await options.onConnected();
    } catch {
      toast({ variant: "error", message: t("aiToolset.oauth.reloadFailed") });
    } finally {
      connecting.value = false;
    }
  };

  // A popup cut off by a COOP page reports `closed` while the user may still be signing in, so a
  // closed popup only frees Connect; the channel keeps listening until the state expires.
  const watchPopup = (popup: Window): void => {
    stopPopupWatcher();
    popupWatcher = window.setInterval(() => {
      if (oauthWindow.value !== popup || !popup.closed) return;
      stopPopupWatcher();
      if (popupCloseGraceTimer !== undefined) return;
      popupCloseGraceTimer = window.setTimeout(() => {
        popupCloseGraceTimer = undefined;
        if (oauthWindow.value !== popup) return;
        oauthWindow.value = null;
        connecting.value = false;
      }, POPUP_CLOSE_GRACE_MS);
    }, POPUP_WATCH_INTERVAL_MS);
  };

  // window.open must run before the first await, or the browser treats it as an unrequested popup.
  const open = async (): Promise<void> => {
    const id = options.toolsetId();
    if (connecting.value || !id) return;
    const popup = window.open("", TOOLSET_OAUTH_POPUP_NAME, POPUP_FEATURES);
    if (!popup) {
      toast({ variant: "error", message: t("aiToolset.oauth.popupBlocked") });
      return;
    }

    // A retry replaces a connect still waiting on a popup reported closed; its state is dropped.
    release(false);
    connecting.value = true;
    oauthWindow.value = popup;
    const pending = { org: options.org, id, state: "" };
    target = pending;
    channel = new BroadcastChannel(TOOLSET_OAUTH_CHANNEL);
    channel.onmessage = handleOAuthMessage;
    stateExpiryTimer = window.setTimeout(() => {
      if (target === pending) release(false);
    }, STATE_LIFETIME_MS);
    watchPopup(popup);
    try {
      const url = (await aiToolsets.oauthStart(options.org, id)).data?.authorize_url ?? "";
      if (oauthWindow.value !== popup) return;
      // Still on this origin, so `closed` is real: the user closed it before it left.
      if (popup.closed) {
        release(false);
        return;
      }
      // The popup shares this origin until it leaves, so a javascript: URL would run as OpenObserve.
      if (!isAuthorizeUrl(url, options.storedAuthorizeUrl(), options.sharedApp?.()))
        throw new Error("not the toolset's authorize URL origin");
      const state = new URL(url).searchParams.get("state");
      if (!state) throw new Error("the authorize URL has no state");
      pending.state = state;
      popup.location.href = url;
      popup.focus();
    } catch (err) {
      if (target !== pending) return;
      release(true);
      if (forbidden(err) && options.onForbidden) {
        options.onForbidden();
        return;
      }
      const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
      const key =
        code === "not_set_up"
          ? "aiToolset.sharedApps.errors.not_set_up"
          : "aiToolset.oauth.startFailed";
      toast({ variant: "error", message: t(key) });
    }
  };

  onBeforeUnmount(() => {
    release(true);
  });

  return { connecting: readonly(connecting), open };
}
