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
import {
  fillMasked,
  guardPanelResources,
  referencesDataVariable,
  type DataVariableMask,
} from "@/utils/dashboard/panelResourceGuard";
import {
  escapeHtmlValue,
  processVariableContent,
} from "@/utils/dashboard/variables/variablesUtils";

/** Render panel Markdown to a sanitized fragment to mount as is, guarded when it or `guardAll` shows a data value; variable values go in after parsing, as escaped text, so they never add markup. */
export const renderMarkdownPanel = (
  content: string,
  variablesData: any,
  context?: { tabId?: string; panelId?: string },
  options?: { allLabel?: string; guardAll?: boolean },
): DocumentFragment => {
  const fragment = sanitizeMarkdownPanel(
    toHtml(content, variablesData, context, options?.allLabel),
  );
  if (options?.guardAll || referencesDataVariable(content, variablesData)) {
    const { masked, usesData } = fillMasked((mask) =>
      toHtml(content, variablesData, context, options?.allLabel, mask),
    );
    if (options?.guardAll || usesData) guardPanelResources(fragment, sanitizeMarkdownPanel(masked));
  }
  return fragment;
};

const toHtml = (
  content: string,
  variablesData: unknown,
  context: { tabId?: string; panelId?: string } | undefined,
  allLabel: string | undefined,
  mask?: DataVariableMask,
): string => {
  const nonce = Math.random().toString(36).slice(2);
  const values: string[] = [];
  const withTokens = processVariableContent(content, variablesData, context, {
    allLabel,
    mask,
    escapeValue: (value) => {
      values.push(escapeHtmlValue(value));
      return `o2var${nonce}x${values.length - 1}x`;
    },
  });
  return (marked(withTokens ?? "") as string).replace(
    new RegExp(`o2var${nonce}x(\\d+)x`, "g"),
    (_, index) => values[Number(index)],
  );
};
