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

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import type { I18nText, TranslateFn } from "@/types/i18n";

/** What both chat menus offer, in this order: the chat list's row menu and the open chat's own menu. */
export const CHAT_ACTION_ORDER = ["rename", "pin", "share", "download", "delete"] as const;

/** The formats every Download offers: a submenu in a dropdown, items of their own in a context menu. */
export const DOWNLOAD_FORMATS = ["markdown", "json"] as const;

export type ChatActionId = (typeof CHAT_ACTION_ORDER)[number];

export type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number];

export interface ChatAction {
  id: ChatActionId;
  label: I18nText;
  icon: IconName;
  /** Why the action is unavailable; set, the item stays in the menu disabled. */
  reason?: I18nText;
}

export interface ChatActionState {
  /** Rename, pin and share change the chat, so a read-only role or a browser-only copy gets none of them. */
  editable: boolean;
  deletable: boolean;
  pinned: boolean;
  /** The server does not keep pins, so a pin lives in this browser only. */
  localPins: boolean;
  shareable: boolean;
  /** Keeps an unshareable chat's Share in the menu, unavailable with this reason. */
  shareReason?: I18nText | null;
}

/** The chat's actions in `CHAT_ACTION_ORDER`, each menu drawing Download as its formats' submenu. */
export function chatMenuActions(state: ChatActionState, t: TranslateFn): ChatAction[] {
  const list: ChatAction[] = [];
  if (state.editable) {
    list.push({ id: "rename", label: t("assistant.history.rename"), icon: assistantGlyph.edit });
    list.push({
      id: "pin",
      label: chatPinLabel(state.pinned, state.localPins, t),
      icon: state.pinned ? assistantGlyph.unpin : assistantGlyph.pin,
    });
    if (state.shareable || state.shareReason)
      list.push({
        id: "share",
        label: t("assistant.share.share"),
        icon: assistantGlyph.share,
        ...(!state.shareable && state.shareReason && { reason: state.shareReason }),
      });
  }
  list.push({
    id: "download",
    label: t("assistant.thread.download"),
    icon: assistantGlyph.download,
  });
  if (state.deletable)
    list.push({
      id: "delete",
      label: t("assistant.history.deleteChat"),
      icon: assistantGlyph.remove,
    });
  return list;
}

export function chatPinLabel(pinned: boolean, localPins: boolean, t: TranslateFn): I18nText {
  if (pinned) return localPins ? t("assistant.history.unpinLocal") : t("assistant.history.unpin");
  return localPins ? t("assistant.history.pinLocal") : t("assistant.history.pin");
}

export function downloadFormatLabel(format: DownloadFormat, t: TranslateFn): I18nText {
  return format === "json"
    ? t("assistant.thread.downloadJson")
    : t("assistant.thread.downloadMarkdown");
}
