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

import productAnalytics from "@/services/product_analytics";
import type { FeatureKey } from "@/utils/enterpriseFeatures";

/** Where a click on a lock came from; a fixed set so the event property stays low-cardinality. */
export const LOCKED_SOURCES = [
  "nav",
  "rail",
  "hub",
  "ai",
  "catalog",
  "sibling",
  "dialog",
  "direct",
] as const;

export type LockedSource = (typeof LOCKED_SOURCES)[number];

export type LockedCta =
  "download" | "docs" | "install_guide" | "catalog" | "pricing" | "copy_link" | "blog";

/** Narrows a query value to a known source; anything else is a direct visit. */
export function parseLockedSource(value: unknown): LockedSource {
  if (typeof value === "string" && (LOCKED_SOURCES as readonly string[]).includes(value)) {
    return value as LockedSource;
  }
  return "direct";
}

export function trackLockedPageViewed(feature: FeatureKey, source: LockedSource) {
  productAnalytics.track("enterprise_locked_page_viewed", { feature, source });
}

export function trackLockedCtaClicked(feature: FeatureKey, cta: LockedCta) {
  productAnalytics.track("enterprise_locked_cta_clicked", { feature, cta });
}
