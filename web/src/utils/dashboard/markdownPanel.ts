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

import { marked } from "marked";
import { sanitizeMarkdownPanel } from "@/utils/dashboard/markdownPanelSanitizer";
import { guardPanelResources, trackDataUse } from "@/utils/dashboard/panelResourceGuard";
import {
  escapeHtmlValue,
  processVariableContent,
} from "@/utils/dashboard/variables/variablesUtils";

export type FilledMarkdown = { html: string; usesData: boolean };

/** Parse panel Markdown to unsanitized HTML; variable values go in after parsing, as escaped text, so they never add markup. */
export const fillMarkdownPanel = (
  content: string,
  variablesData: any,
  context?: { tabId?: string; panelId?: string },
  options?: { allLabel?: string },
): FilledMarkdown => {
  const nonce = Math.random().toString(36).slice(2);
  const values: string[] = [];
  const use = trackDataUse(variablesData);
  const withTokens = processVariableContent(content, variablesData, context, {
    allLabel: options?.allLabel,
    onSubstitute: use.onSubstitute,
    escapeValue: (value) => {
      values.push(escapeHtmlValue(value));
      return `o2var${nonce}x${values.length - 1}x`;
    },
  });
  const html = (marked(withTokens ?? "") as string).replace(
    new RegExp(`o2var${nonce}x(\\d+)x`, "g"),
    (_, index) => values[Number(index)],
  );
  return { html, usesData: use.usesData };
};

/** Sanitize filled Markdown to a fragment to mount as is, guarded when it uses a data value or `guardAll` is set. */
export const renderMarkdownPanel = (
  { html, usesData }: FilledMarkdown,
  guardAll = false,
): DocumentFragment => {
  const fragment = sanitizeMarkdownPanel(html);
  if (guardAll || usesData) guardPanelResources(fragment);
  return fragment;
};
