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

// Card markdown, logos and js-yaml live in ./store; they load only when an ingestion page needs them.
import { computed, shallowRef } from "vue";

type ContentStore = typeof import("./store");

const loaded = shallowRef<ContentStore | null>(null);
let pending: Promise<void> | undefined;

/** True once the card markdown and logos are loaded; reading it in a computed re-runs it on load. */
export const aiCardContentReady = computed(() => loaded.value !== null);

/** Loads the card content once; a failed load can be retried. */
export function loadAICardContent(): Promise<void> {
  pending ??= import("./store")
    .then((m) => {
      loaded.value = m;
    })
    .catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
  return pending;
}

/** Raw markdown for a content slug; undefined until loaded or when no rich content exists. */
export const getAICardRaw = (slug: string | undefined): string | undefined =>
  loaded.value?.getAICardRaw(slug);

/** Logo src for a reference; "" until loaded or when not found. */
export const resolveAICardLogo = (slug: string | undefined, logo: string | undefined): string =>
  loaded.value?.resolveAICardLogo(slug, logo) ?? (logo && /^https?:\/\//i.test(logo) ? logo : "");

export const getAICardLogos = (slug: string | undefined): { logo?: string; logoDark?: string } =>
  loaded.value?.getAICardLogos(slug) ?? {};

export const availableCardSlugs = (): string[] => loaded.value?.availableCardSlugs() ?? [];
