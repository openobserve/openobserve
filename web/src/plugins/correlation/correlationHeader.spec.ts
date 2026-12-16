import { describe, expect, it } from "vitest";
import type { FieldAlias, StreamInfo } from "@/services/service_streams";
import { gt } from "@/types/i18n";
import {
  candidateMenu,
  correlatedByKeys,
  correlatedByLabel,
  droppedDimensions,
  headerVersion,
  locationDimensions,
  placeMissToast,
  placeNoteText,
  placeOptions,
  placeScope,
  relatedNoteFor,
  type RelatedLogsNote,
} from "./correlationHeader";

const groups: FieldAlias[] = [
  { id: "service", display: "Service", fields: ["service_name", "service"] },
  { id: "k8s-cluster", display: "K8s Cluster", fields: ["k8s_cluster", "k8s_cluster_name"] },
  { id: "k8s-namespace", display: "K8s Namespace", fields: ["k8s_namespace_name"] },
  { id: "k8s-pod-name", display: "K8s Pod", fields: ["k8s_pod_name", "service_k8s_pod_name"] },
];
const k8sLocation = ["k8s-cluster", "k8s-namespace"];
const stream = (filters: Record<string, string>, dropped?: string[]): StreamInfo => ({
  stream_name: "s",
  stream_type: "logs",
  filters,
  dropped_dimensions: dropped,
});

interface CorrelatedByRow {
  name: string;
  location?: string[];
  keys: string[];
  streams: StreamInfo[];
  shown: string[];
}

describe("correlated by", () => {
  it.each<CorrelatedByRow>([
    {
      name: "orders the identity location first and the pod after it, and leaves out the service",
      location: k8sLocation,
      keys: ["k8s_pod_name", "service_name", "k8s_namespace_name", "k8s_cluster"],
      streams: [
        stream({
          k8s_pod_name: "q-0",
          service_name: "querier",
          k8s_namespace_name: "obs",
          k8s_cluster: "alpha",
        }),
      ],
      shown: ["k8s_cluster", "k8s_namespace_name", "k8s_pod_name"],
    },
    {
      name: "leaves out a dimension the streams dropped",
      keys: ["k8s_cluster", "k8s-pod-name"],
      streams: [stream({ k8s_cluster: "alpha" }, ["k8s-pod-name"])],
      shown: ["k8s_cluster"],
    },
    {
      name: "keeps a dimension applied on one stream under another alias of its group",
      keys: ["k8s_pod_name"],
      streams: [stream({ k8s_cluster: "alpha" }), stream({ service_k8s_pod_name: "q-0" })],
      shown: ["k8s_pod_name"],
    },
    {
      name: "leaves out a dimension whose filter is the all-values pick",
      keys: ["k8s_cluster", "k8s_namespace_name"],
      streams: [stream({ k8s_cluster: "alpha", k8s_namespace_name: "_o2_all_" })],
      shown: ["k8s_cluster"],
    },
    {
      name: "is empty when only the service matched",
      keys: ["service"],
      streams: [stream({ service_name: "ledger-sync" })],
      shown: [],
    },
    {
      name: "orders a custom set's location before a made-up dimension without any groups",
      location: ["zone"],
      keys: ["rack", "zone"],
      streams: [stream({ rack: "r12", zone: "z1" })],
      shown: ["zone", "rack"],
    },
    {
      name: "orders chips by key with no identity config and no groups",
      keys: ["zone", "rack"],
      streams: [stream({ rack: "r12", zone: "z1" })],
      shown: ["rack", "zone"],
    },
    {
      name: "orders chips outside the location by semantic group order",
      keys: ["k8s_pod_name", "k8s_namespace_name"],
      streams: [stream({ k8s_pod_name: "q-0", k8s_namespace_name: "obs" })],
      shown: ["k8s_namespace_name", "k8s_pod_name"],
    },
  ])("$name, whatever order the server's map gave", ({ keys, streams, shown, location }) => {
    expect(correlatedByKeys(keys, streams, groups, location)).toEqual(shown);
    expect(correlatedByKeys([...keys].reverse(), streams, groups, location)).toEqual(shown);
  });

  it("reads the location from every identity set in config order, without the service", () => {
    expect(
      locationDimensions({
        sets: [
          { id: "a", label: "A", distinguish_by: ["zone", "service", "rack"] },
          { id: "b", label: "B", distinguish_by: ["rack", "shard"] },
        ],
        tracked_alias_ids: [],
      }),
    ).toEqual(["zone", "rack", "shard"]);
    expect(locationDimensions(undefined)).toEqual([]);
  });

  it("names a chip by its semantic group, whichever alias the stream used", () => {
    expect(correlatedByLabel("k8s_namespace_name", groups)).toBe("K8s Namespace");
    expect(correlatedByLabel("service_k8s_pod_name", groups)).toBe("K8s Pod");
    expect(correlatedByLabel("rack", groups)).toBe(null);
  });
});

describe("ambiguous name menu", () => {
  it.each([
    { candidates: ["b", "a"], shown: ["a", "b"], more: 0 },
    { candidates: ["d", "c", "b", "a"], shown: ["a", "b", "c", "d"], more: 0 },
    {
      candidates: ["querier", "ingester", "alertmanager", "router", "compactor", "flusher"],
      shown: ["alertmanager", "compactor", "flusher", "ingester"],
      more: 2,
    },
  ])("lists $shown and $more more", ({ candidates, shown, more }) => {
    expect(candidateMenu(candidates)).toEqual({ shown, more });
  });
});

describe("header version", () => {
  it.each([
    { ambiguous: false, instanceVersion: "1.2.0", serviceVersion: "1.3.0", shown: "1.2.0" },
    { ambiguous: false, instanceVersion: null, serviceVersion: "1.3.0", shown: "1.3.0" },
    { ambiguous: false, instanceVersion: null, serviceVersion: "", shown: "" },
    { ambiguous: true, instanceVersion: "1.2.0", serviceVersion: "1.3.0", shown: "" },
  ])("shows $shown", ({ shown, ...input }) => {
    expect(headerVersion(input)).toBe(shown);
  });
});

describe("dropped dimensions", () => {
  it("lists a dimension the server dropped on every stream as a missing field", () => {
    const streams = [
      stream({ k8s_cluster: "c1" }, ["k8s-pod-name"]),
      stream({ k8s_cluster: "c1" }, ["k8s-pod-name", "host_name"]),
    ];
    expect(droppedDimensions(streams, groups)).toEqual([
      { id: "k8s-pod-name", field: "k8s_pod_name", reason: "missing" },
      { id: "host_name", field: "host_name", reason: "missing" },
    ]);
  });

  it("leaves out a dimension that is applied on another stream, and the service", () => {
    const streams = [
      stream({}, ["k8s-namespace", "service"]),
      stream({ k8s_namespace_name: "shop" }),
    ];
    expect(droppedDimensions(streams, groups)).toEqual([]);
  });

  it("is empty when nothing was dropped", () => {
    expect(droppedDimensions([stream({ k8s_cluster: "c1" })], groups)).toEqual([]);
  });
});

describe("the places a service runs at", () => {
  const clusters = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ "k8s-cluster": `c${i}`, "k8s-namespace": "shop" }));
  it.each([
    { name: "no place is known", places: [], says: "everything named cart" },
    { name: "two places", places: clusters(2), says: "cart in 2 K8s clusters: c0 and c1." },
    {
      name: "more places than fit",
      places: clusters(10),
      says: "cart in 10 K8s clusters: c0, c1, c2, c3 and 6 more.",
    },
    {
      name: "no single dimension that tells them apart",
      places: [
        { "k8s-cluster": "c0", "k8s-namespace": "a" },
        { "k8s-cluster": "c0", "k8s-namespace": "b" },
        { "k8s-cluster": "c1", "k8s-namespace": "a" },
      ],
      says: "cart in 3 places: c0 / a, c0 / b, and c1 / a.",
    },
  ])("are named when there are: $name", ({ places, says }) => {
    expect(placeNoteText(gt, { service: "cart", places }, groups)).toContain(says);
  });

  it("offers only what tells them apart", () => {
    expect(placeOptions(clusters(2), groups)).toMatchObject({
      keys: ["k8s-cluster"],
      names: ["c0", "c1"],
    });
  });

  it.each([
    {
      name: "one of its places that has nothing",
      chosen: { "k8s-cluster": "c1", "k8s-namespace": "shop" },
      shows: { variant: "warning", message: "Nothing related found in c1." },
    },
    {
      name: "a place it does not list",
      chosen: { "k8s-cluster": "c9" },
      shows: { variant: "warning", message: "No Data Found" },
    },
    {
      name: "a place whose lookup failed",
      failure: "Request failed with status code 500",
      chosen: { "k8s-cluster": "c1", "k8s-namespace": "shop" },
      shows: { variant: "error", message: "Request failed with status code 500" },
    },
  ])("toast a pick of $name, keeping the view", ({ failure, chosen, shows }) => {
    const { variant, message } = placeMissToast(
      gt,
      failure,
      { places: clusters(2) },
      chosen,
      groups,
    );
    expect({ variant, message: String(message) }).toEqual(shows);
  });

  it.each([
    { name: "the search it came with", change: {}, shown: true },
    { name: "another time range", change: { from: 50 }, shown: false },
    { name: "a relative time range", change: { from: NaN, to: NaN }, shown: false },
    { name: "another query", change: { query: "service_name='web'" }, shown: false },
    { name: "another stream", change: { stream: "other" }, shown: false },
  ])("show the Logs note with $name: $shown", ({ change, shown }) => {
    const search = { org: "o", query: "service_name='cart'", stream: "app", from: 10, to: 20 };
    const note: RelatedLogsNote = {
      ...search,
      scope: { service: "cart", places: [], chosen: null, key: "", choose: () => {} },
      groups,
    };
    expect(relatedNoteFor(note, { ...search, ...change })).toBe(shown ? note : null);
  });

  it.each([
    { name: "a settled answer", service: "cart", byName: false, shown: false },
    { name: "an answer found by name", service: "cart", byName: true, shown: true },
    { name: "an answer that names no service", service: "", byName: true, shown: false },
  ])("bring a note for $name: $shown", ({ service, byName, shown }) => {
    expect(!!placeScope({ service_name: service }, { byName }, () => {})).toBe(shown);
  });
});
