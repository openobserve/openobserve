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

import "vue-router";
import type { I18nKey } from "@/types/i18n";
import type { RouteLocationNormalizedLoaded } from "vue-router";

declare module "vue-router" {
  interface RouteMeta {
    allowOnEmptyData?: boolean;
    /** Chunks the page loads lazily inside itself; hover prefetch fetches them with the page. */
    prefetch?: Array<() => Promise<unknown>>;
    /** The assistant opens floating here when the user stored no mode; a predicate serves one tab of a route. */
    assistantPrefersFloating?: boolean | ((route: RouteLocationNormalizedLoaded) => boolean);
    /** Resource key of this route's main list; a 403 on it replaces the page with the no-access state. */
    accessResource?: string;
    /** The nav tile that owns this route when its path sits under another tile's link. */
    navLink?: string;
    /** Query keys naming the item this route shows; access denials are remembered per item. */
    accessScopeQuery?: string[];
    /** API exists only with online evaluations on, else the shell renders the disabled state. */
    requiresOnlineEvals?: boolean;
    /** License feature key the page needs; a `locked` key renders the page with every control disabled. */
    licenseFeature?: string;
    /** A second license key the page needs; its `locked` state locks the page the same way. */
    alsoLicenseFeature?: string;
    /** The license key comes from `query.stream_type` instead, via `streamTypeFeature`. */
    licenseFeatureFromStreamType?: boolean;
    /** The page has no `OPageLayout`, so a locked feature shows the lock message in its place. */
    lockReplacesPage?: boolean;
    /** Tab-title key per `?tab=` value, for a route several rail items share; wins over `titleKey`. */
    titleKeyByTab?: Record<string, I18nKey>;
    /** Tab-title key per `?folder=` value, for a pseudo-folder that swaps the page body. */
    titleKeyByFolder?: Record<string, I18nKey>;
  }
}
