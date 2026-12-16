import { computed, shallowRef, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { isEqual } from "lodash-es";
import type {
  ChipGroup,
  CorrelationResponse,
  FieldAlias,
  ServiceIdentityConfig,
  StreamInfo,
} from "@/services/service_streams";
import { identityConfigQuery } from "@/services/service_streams.queries";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { getIntlLocale } from "@/locales";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { SERVICE_GROUP_ID } from "./correlationVersions";

export interface CandidateMenu {
  shown: string[];
  more: number;
}

/** A dimension the charts do not filter by: absent from the streams, or relaxed because it matched no rows. */
export interface DroppedDimension {
  id: string;
  field: string;
  reason: "missing" | "relaxed";
  value?: string;
}

export interface HeaderVersionInput {
  ambiguous: boolean;
  instanceVersion: string | null;
  serviceVersion: string;
}

/** One place a service runs at, keyed by semantic group id. */
export type ServicePlace = Record<string, string>;

/** Set when an answer covers more than the record's own place. */
export interface PlaceScope {
  service: string;
  /** The places the answer covers; empty when the service was found by its name alone. */
  places: ServicePlace[];
  chosen: ServicePlace | null;
  /** Changes with the choice, so a view keyed by it starts over on the new answer. */
  key: string;
  /** Asks again for one place, or for all of them; settles once the host has its answer. */
  choose: (place: ServicePlace | null) => void | Promise<unknown>;
}

/** The place a lookup asks for, and the scope it was chosen from. */
export interface PlaceChoice {
  chosen?: ServicePlace | null;
  from?: PlaceScope;
}

/** The search Logs shows, as far as the related note tells one search from another. */
export interface LogsSearch {
  org: string;
  query: string;
  stream: string;
  /** Microseconds; a relative range has no fixed start or end. */
  from: number;
  to: number;
}

/** The note Logs shows beside the search a related view opened it with. */
export interface RelatedLogsNote extends LogsSearch {
  scope: PlaceScope;
  groups: FieldAlias[];
}

const MENU_CANDIDATES = 4;

export const relatedLogsNote = shallowRef<RelatedLogsNote | null>(null);

function groupOf(key: string, groups: ChipGroup[]): ChipGroup | undefined {
  // A chip field's owner wins over an earlier group whose id is spelled like the field.
  return (
    groups.find((group) => group.chipFields?.includes(key)) ??
    groups.find((group) => group.id === key || group.fields.includes(key))
  );
}

function groupId(key: string, groups: FieldAlias[]): string {
  return groupOf(key, groups)?.id ?? key;
}

function placeRank(key: string, groups: FieldAlias[], location: string[]): number {
  const rank = location.indexOf(groupId(key, groups));
  return rank >= 0 ? rank : location.length;
}

function isApplied(key: string, streams: StreamInfo[], groups: FieldAlias[]): boolean {
  const fields = new Set([key, ...(groupOf(key, groups)?.fields ?? [])]);
  return streams.some((stream) =>
    Object.entries(stream.filters ?? {}).some(
      ([field, value]) => fields.has(field) && !!value && value !== SELECT_ALL_VALUE,
    ),
  );
}

/** Where a service runs, widest first: the identity sets' `distinguish_by`, in config order. */
export function locationDimensions(config: ServiceIdentityConfig | undefined): string[] {
  const ids = (config?.sets ?? []).flatMap((set) => set.distinguish_by);
  return [...new Set(ids)].filter((id) => id !== SERVICE_GROUP_ID);
}

/** The org's location dimensions, from the identity config the correlate request already cached. */
export function useLocationDimensions(org: Ref<string>, enabled?: Ref<boolean>) {
  const config = useQuery(
    computed(() => ({
      ...identityConfigQuery(org.value),
      enabled: !!org.value && (enabled?.value ?? true),
    })),
  );
  return computed(() => locationDimensions(config.data.value));
}

/** The chip keys a tab's streams were really filtered by, location first; never the service, which the title names. */
export function correlatedByKeys(
  keys: string[],
  streams: StreamInfo[],
  groups: FieldAlias[],
  location: string[] = [],
): string[] {
  const declared = new Map(groups.map((group, index) => [group.id, index]));
  // The keys arrive in the server's map order, which changes between answers.
  return keys
    .filter((key) => groupId(key, groups) !== SERVICE_GROUP_ID)
    .filter((key) => isApplied(key, streams, groups))
    .map((key) => ({
      key,
      rank: placeRank(key, groups, location),
      group: declared.get(groupId(key, groups)) ?? groups.length,
    }))
    .sort((a, b) => a.rank - b.rank || a.group - b.group || a.key.localeCompare(b.key))
    .map((entry) => entry.key);
}

/** Dimensions the server dropped on any stream of a tab; one applied on another stream is a chip, not a drop. */
export function droppedDimensions(streams: StreamInfo[], groups: FieldAlias[]): DroppedDimension[] {
  const byId = new Map<string, DroppedDimension>();
  for (const key of streams.flatMap((stream) => stream.dropped_dimensions ?? [])) {
    const id = groupId(key, groups);
    if (id === SERVICE_GROUP_ID || byId.has(id) || isApplied(key, streams, groups)) continue;
    const field = groups.find((group) => group.id === key)?.fields[0] ?? key;
    byId.set(id, { id, field, reason: "missing" });
  }
  return [...byId.values()];
}

/** A chip's name as the org's semantic group reads it, so every alias of a dimension reads the same; null without a group. */
export function correlatedByLabel(key: string, groups: FieldAlias[]): string | null {
  return groupOf(key, groups)?.display || null;
}

/** The services an ambiguous name covers, as its menu lists them: the first four and a count of the rest, or all once expanded. */
export function candidateMenu(candidates: string[], expanded = false): CandidateMenu {
  const sorted = [...new Set(candidates)].sort();
  if (expanded) return { shown: sorted, more: 0 };
  return {
    shown: sorted.slice(0, MENU_CANDIDATES),
    more: Math.max(0, sorted.length - MENU_CANDIDATES),
  };
}

/** The header's one version: what the log's own instance runs, else the service's current one; none for an ambiguous name. */
export function headerVersion(input: HeaderVersionInput): string {
  if (input.ambiguous) return "";
  return input.instanceVersion || input.serviceVersion;
}

// A short form such as K8s or ECS keeps its capitals inside a sentence.
const inSentence = (label: string) =>
  label.replace(/\b[A-Z][a-z]+\b/g, (word) => word.toLowerCase());

/** What tells the places apart, and each place's name; one dimension whenever one is enough. */
export function placeOptions(places: ServicePlace[], groups: FieldAlias[]) {
  const rank = new Map(groups.map((group, index) => [group.id, index]));
  const ids = [...new Set(places.flatMap((place) => Object.keys(place)))]
    .filter((id) => new Set(places.map((place) => place[id])).size > 1)
    .sort((a, b) => (rank.get(a) ?? groups.length) - (rank.get(b) ?? groups.length));
  const single = ids.find(
    (id) =>
      places.every((place) => place[id]) &&
      new Set(places.map((place) => place[id])).size === places.length,
  );
  const keys = single ? [single] : ids;
  const label = single ? correlatedByLabel(single, groups) : null;
  return {
    keys,
    kind: label && inSentence(label),
    names: places.map((place) => keys.flatMap((id) => place[id] ?? []).join(" / ")),
  };
}

/** The title of a correlated view; the answer names no service when several fit the record equally. */
export const correlatedStreamsTitle = (t: TranslateFn, service: string): I18nText =>
  service ? t("correlation.correlatedStreamsFor", { service }) : t("correlation.correlatedStreams");

/** The one sentence saying what is shown when the record's own place is not known. */
export function placeNoteText(
  t: TranslateFn,
  { service, places }: Pick<PlaceScope, "service" | "places">,
  groups: FieldAlias[],
): I18nText {
  if (!places.length) return t("correlation.showingEverywhere", { service });
  const { kind, names } = placeOptions(places, groups);
  const shown = names.slice(0, MENU_CANDIDATES);
  const more = names.length - shown.length;
  const list = (type: "conjunction" | "unit") =>
    new Intl.ListFormat(getIntlLocale(), { type }).format(shown);
  return t("correlation.showingInPlaces", {
    service,
    count: places.length,
    kind: kind ?? t("correlation.place"),
    names: more
      ? t("correlation.placesAndMore", { names: list("unit"), count: more })
      : list("conjunction"),
  });
}

/** The toast for a place pick that came back empty: what failed, else that the place has nothing related. */
export function placeMissToast(
  t: TranslateFn,
  failure: string | null | undefined,
  scope: Pick<PlaceScope, "places"> | null | undefined,
  chosen: ServicePlace | null | undefined,
  groups: FieldAlias[],
): { variant: "error" | "warning"; message: I18nText } {
  if (failure) return { variant: "error", message: raw(failure) };
  const places = scope?.places ?? [];
  const index = chosen ? places.findIndex((place) => isEqual(place, chosen)) : -1;
  const name = index < 0 ? "" : placeOptions(places, groups).names[index];
  return {
    variant: "warning",
    message: name ? t("correlation.nothingInPlace", { name }) : t("correlation.noDataFound"),
  };
}

/** The note for the search Logs shows; any other query, stream or time range is the user's own. */
export function relatedNoteFor(
  note: RelatedLogsNote | null,
  search: LogsSearch,
): RelatedLogsNote | null {
  const keys: (keyof LogsSearch)[] = ["org", "query", "stream", "from", "to"];
  return note && keys.every((key) => note[key] === search[key]) ? note : null;
}

/** The scope a correlation answer shows; null when the server settled the record's own place. */
export function placeScope(
  answer: Pick<CorrelationResponse, "service_name" | "display_name" | "ambiguous_locations">,
  asked: PlaceChoice & { byName?: boolean },
  choose: PlaceScope["choose"],
): PlaceScope | null {
  const { chosen, from } = asked;
  if (chosen && from) return { ...from, chosen, key: JSON.stringify(chosen), choose };
  const places = answer.ambiguous_locations ?? [];
  const service = answer.display_name || answer.service_name;
  if (!service || (!places.length && !asked.byName)) return null;
  return {
    service,
    places,
    chosen: null,
    key: "",
    choose,
  };
}

/** True when a Correlated by chip already shows this dimension's value, under any of its aliases. */
export function repeatsChip(
  chips: readonly { key: string; value: string }[] | undefined,
  key: string,
  value: string | undefined,
  groups: FieldAlias[],
): boolean {
  const id = groupId(key, groups);
  return (
    !!value && !!chips?.some((chip) => chip.value === value && groupId(chip.key, groups) === id)
  );
}
