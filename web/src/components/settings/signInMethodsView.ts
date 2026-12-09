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

import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type {
  RefusedFix,
  RefusedSignIn,
  SignInDomain,
  SignInPerson,
} from "@/services/signInMethods";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

/** Method tiles past this fold into one "Other" tile. */
export const TOP_METHODS = 3;
/** Names a confirm spells out before "and N more". */
export const NAMED_PEOPLE = 3;
/** The server keeps at most this many refused sign-ins per domain. */
export const REFUSED_CAP = 1000;

export type TileKey = "people" | "none" | "refused" | `method:${string}` | `only:${string}`;

export const formatCount = (n: number, locale: string) => n.toLocaleString(locale);

export const personName = (person: Pick<SignInPerson, "name" | "email">) =>
  person.name || person.email;

/** The domain a page opens on: the one with the most users, the first on a tie. */
export const busiestDomain = (domains: SignInDomain[]) =>
  domains.reduce<SignInDomain | null>(
    (best, d) => (!best || d.counts.people > best.counts.people ? d : best),
    null,
  );

/** "A, B and C", or "A, B, C and 7 more" past three. */
export function nameList(t: TranslateFn, names: string[], total: number, locale: string): I18nText {
  const shown = names.slice(0, NAMED_PEOPLE);
  const rest = total - shown.length;
  if (rest <= 0) {
    return raw(new Intl.ListFormat(locale, { type: "conjunction" }).format(shown));
  }
  const joined = new Intl.ListFormat(locale, { type: "unit", style: "short" }).format(shown);
  return t(
    "settings.signInMethods.namesAndMore",
    { names: joined, count: formatCount(rest, locale) },
    rest,
  );
}

/** The domain card's tiles; each one but People filters the table. */
export function domainTiles(t: TranslateFn, domain: SignInDomain, locale = "en-US"): StatItem[] {
  const n = (value: number) => formatCount(value, locale);
  const { counts, domain_method: bound } = domain;
  const tiles: StatItem[] = [
    {
      key: "people",
      label: t("settings.signInMethods.tile.people", { count: counts.people }, counts.people),
      value: n(counts.people),
      selectable: false,
      dataTest: "settings-sign-in-methods-tile-people",
    },
  ];
  const top = counts.by_method.slice(0, TOP_METHODS);
  for (const method of top) {
    tiles.push({
      key: `method:${method.id}`,
      label: raw(method.name),
      value: n(method.people),
      dataTest: `settings-sign-in-methods-tile-method-${method.id}`,
    });
  }
  const rest = counts.by_method.slice(TOP_METHODS);
  if (rest.length > 0) {
    tiles.push({
      key: "other",
      label: t("settings.signInMethods.tile.other", { count: rest.length }),
      value: n(rest.reduce((sum, m) => sum + m.people, 0)),
      selectable: false,
      dataTest: "settings-sign-in-methods-tile-other",
    });
  }
  // People still on a method other than the domain's own are the ones left to move.
  const stragglers = bound
    ? counts.by_method
        .filter((m) => m.id !== bound.id && m.only > 0)
        .sort((a, b) => b.only - a.only)[0]
    : undefined;
  if (stragglers) {
    tiles.push({
      key: `only:${stragglers.id}`,
      label: t("settings.signInMethods.tile.only", { method: stragglers.name }),
      value: n(stragglers.only),
      tone: "warning",
      dataTest: "settings-sign-in-methods-tile-only",
    });
  }
  if (counts.no_method > 0) {
    tiles.push({
      key: "none",
      label: t("settings.signInMethods.tile.noMethod"),
      value: n(counts.no_method),
      dataTest: "settings-sign-in-methods-tile-none",
    });
  }
  tiles.push({
    key: "refused",
    label: t("settings.signInMethods.tile.refused"),
    value: n(counts.refused),
    dataTest: "settings-sign-in-methods-tile-refused",
  });
  return tiles;
}

/** The list filter a tile or the method select stands for. */
export function filterFor(key: string | null): { method?: string; state?: string } {
  if (!key) return {};
  if (key === "none" || key === "retired") return { state: key };
  if (key.startsWith("method:")) return { method: key.slice(7) };
  if (key.startsWith("only:")) return { method: key.slice(5), state: "only" };
  return {};
}

export const activeMethods = (person: SignInPerson) =>
  person.methods.filter((m) => m.state === "active");

export const retiredMethods = (person: SignInPerson) =>
  person.methods.filter((m) => m.state === "retired");

/** "Emailed a link" only from a recorded send; without one the row offers Allow SSO. */
export const shownFix = (row: Pick<RefusedSignIn, "fix" | "link_sent_at">): RefusedFix =>
  row.fix === "email_link" && row.link_sent_at == null ? "allow" : row.fix;

/** Revoke all ends SSO only: a Native user's password keeps working. Null when no one is Native. */
export function passwordKept(
  t: TranslateFn,
  people: SignInPerson[],
  locale: string,
): I18nText | null {
  const native = people.filter((person) => person.password);
  if (native.length === 0) return null;
  if (people.length === 1) return t("settings.signInMethods.passwordKeepsWorking");
  return t(
    "settings.signInMethods.passwordsKeepWorking",
    { names: nameList(t, native.map(personName), native.length, locale) },
    native.length,
  );
}
