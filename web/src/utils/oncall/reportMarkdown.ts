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

import { escapeHtml } from "@/utils/html";
import { rcaRenumberCitations, renderRcaReport } from "@/utils/incidents/rcaReportMarkdown";

// Invisible separators survive marked and DOMPurify untouched, so a citation is found again after sanitizing.
const MARK = "⁣";
const CITATION = new RegExp(`\\[${MARK}e(\\d+)${MARK}\\]`, "g");

/** A report fragment as sanitized HTML, with "[e3]" citations turned into reference chips named by `refLabel`. */
export const renderReportFragment = (markdown: string, refLabel: (n: string) => string): string => {
  const marked = rcaRenumberCitations(markdown, new Map(), (id) => `${MARK}${id}${MARK}`);
  // Only digits from the pattern and the escaped label are injected after sanitizing, so no model text enters raw.
  return renderRcaReport(marked).replace(CITATION, (_match, n: string) => {
    const label = escapeHtml(refLabel(n));
    return `<span class="report-ref" title="${label}" aria-label="${label}">${n}</span>`;
  });
};
