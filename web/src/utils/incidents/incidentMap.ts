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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatClockTime } from "@/utils/formatters";

export type IncidentSeverity = "P1" | "P2" | "P3" | "P4";

/** An incident as the topology response and the incident detail's `links` carry it. */
export interface MapIncident {
  id: string;
  title?: string;
  status: "open" | "acknowledged" | "resolved";
  severity: IncidentSeverity;
  service?: string;
  /** Entity ids, or a dependency's graph node id; empty or absent when the incident sits on a service. */
  anchors?: string[];
  /** Microseconds, like every timestamp the API sends. */
  first_alert_at: number;
  last_alert_at: number;
  resolved_at?: number;
}

/** Likely cause runs from → to as cause → effect; possibly related has no direction. */
export type IncidentLinkKind = "likely_cause" | "possibly_related";

/** `ports_down` and `cut_off` come from cable hops, which carry no `ratio`. */
export type LinkEvidence =
  | { type: "errors"; failed: number; total: number; ratio: number; since: number }
  | { type: "ports_down" | "cut_off"; failed: number; total: number; since: number };

export interface LinkPathHop {
  /** `call` when the response lacks it. */
  kind?: "call" | "cable";
  client: string;
  server: string;
  trace_stream: string;
  /** Metric streams a cable hop read; empty or absent on a call hop. */
  metric_streams?: string[];
  /** Node ids of a cable hop's two ends, which the map draws. */
  client_node?: string;
  server_node?: string;
  agent_env?: string;
  evidence: LinkEvidence[];
}

export interface IncidentLinkView {
  from: string;
  to: string;
  kind: IncidentLinkKind;
  path: LinkPathHop[];
  updated_at: number;
}

export type NotOnGraphReason = "no_service" | "not_in_graph" | "not_drawn";

export interface NotOnGraphIncident {
  incident: MapIncident;
  reason: NotOnGraphReason;
}

export type InfraKind = "host" | "managed_db" | "pod" | "workload" | "k8s_node" | "net_device";

export type InfraState = "failing" | "warning" | "ok" | "unknown";

/** `flow` and `cabled` are undirected: UDP flows have no direction, and nor has a cable. */
export type InfraEdgeKind = "runs_on" | "served_by" | "member" | "flow" | "cabled";

export interface InfraNode {
  id: string;
  kind: InfraKind;
  label: string;
  /** Pods, workloads and Kubernetes nodes carry a cluster; pods and workloads a namespace. */
  cluster?: string;
  namespace?: string;
  /** Workloads: `deployment`, `statefulset`, `daemonset` or `job`. */
  controller?: string;
  /** Managed databases: `aws_rds`, and `instance` or `cluster`. */
  provider?: string;
  role?: string;
  region?: string;
  state?: InfraState;
  suspect: boolean;
  /** Machine strings such as `waiting:CrashLoopBackOff` or `host:inactive`. */
  reasons: string[];
  /** Network devices: the LLDP chassis id and the address the collector reads it by. */
  chassis_id?: string;
  address?: string;
  /** Network devices: whether a server hangs off it, which sets its column. */
  edge?: boolean;
  /** Workloads: unhealthy or anchored pods the cap left out; devices: neighbors or hosts. */
  more?: number;
}

export interface InfraEdge {
  from: string;
  to: string;
  kind: InfraEdgeKind;
  /** Cabled only: the ports between the two ends, and how many were down. */
  cables?: number;
  down?: number;
}

export interface InfraOverlay {
  nodes: InfraNode[];
  edges: InfraEdge[];
  /** Incident ids that name each entity, whether or not they sit on it. */
  named: Record<string, string[]>;
}

/** The `incidents` block of the topology response. */
export interface IncidentOverlay {
  incidents: MapIncident[];
  more: number;
  links: IncidentLinkView[];
  not_on_graph: NotOnGraphIncident[];
  /** Present when any infrastructure entity is drawn. */
  infra?: InfraOverlay;
  /** Graph nodes the impact walk added on an incident's tab. */
  walk?: string[];
}

export type LinkRelation = "caused_by" | "causing" | "related";

/** One entry of the incident detail's `links`: the other incident and how it relates. */
export interface RelatedIncident {
  incident: MapIncident;
  relation: LinkRelation;
  link: IncidentLinkView;
}

export interface NodeBadge {
  count: number;
  severity: IncidentSeverity;
}

export interface DrawnIncidentLink {
  source: string;
  target: string;
  kind: IncidentLinkKind;
}

interface GraphNodeRef {
  id: string;
  label?: string | null;
  name?: string | null;
  service_type?: string | null;
  is_group?: boolean;
  /** On a boundary node: the nodes folded into it. */
  member_ids?: string[];
  /** Set on an infrastructure entity, which no service name can stand for. */
  entity?: unknown;
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };

export const RELATION_ORDER: readonly LinkRelation[] = ["caused_by", "causing", "related"];

/** The Incident Map window is this long, ending now while the incident is open. */
export const MAP_WINDOW_US = 15 * 60 * 1_000_000;

export const highestSeverity = (severities: IncidentSeverity[]): IncidentSeverity =>
  severities.reduce((best, s) => (SEVERITY_RANK[s] < SEVERITY_RANK[best] ? s : best), "P4");

/** The graph merges nodes by name, so an incident sits on the node whose name is its service, or on its anchors. */
export function incidentsOnNode(
  overlay: Pick<IncidentOverlay, "incidents">,
  node: GraphNodeRef,
): MapIncident[] {
  const names = new Set([node.id, node.label, node.name].filter(Boolean));
  return overlay.incidents.filter((i) =>
    i.anchors?.length
      ? i.anchors.includes(node.id)
      : !!i.service && !node.entity && names.has(i.service),
  );
}

/** The links that touch one incident, each seen from that incident's side. */
export function linksOfIncident(overlay: IncidentOverlay, incidentId: string): RelatedIncident[] {
  const byId = new Map(overlay.incidents.map((i) => [i.id, i]));
  const out: RelatedIncident[] = [];
  for (const link of overlay.links) {
    const other = link.from === incidentId ? link.to : link.to === incidentId ? link.from : null;
    const incident = other === null ? undefined : byId.get(other);
    if (!incident) continue;
    const relation: LinkRelation =
      link.kind === "possibly_related"
        ? "related"
        : link.to === incidentId
          ? "caused_by"
          : "causing";
    out.push({ incident, relation, link });
  }
  return out;
}

/** Caused by, then causing, then related; each keeps the response's order. */
export function groupByRelation(
  items: readonly RelatedIncident[],
): { relation: LinkRelation; items: RelatedIncident[] }[] {
  return RELATION_ORDER.map((relation) => ({
    relation,
    items: items.filter((item) => item.relation === relation),
  })).filter((group) => group.items.length);
}

/** The fields of an incident record that the map reads. */
export interface IncidentRecord {
  id: string;
  title?: string;
  status: MapIncident["status"];
  severity: IncidentSeverity;
  group_values?: Record<string, string>;
  first_alert_at: number;
  last_alert_at: number;
  resolved_at?: number;
}

/** An incident's service is `group_values.service`; an alert-id-keyed incident has none. */
export const incidentService = (incident: Pick<IncidentRecord, "group_values">) =>
  incident.group_values?.service || undefined;

export const mapIncidentOf = (incident: IncidentRecord): MapIncident => ({
  id: incident.id,
  title: incident.title,
  status: incident.status,
  severity: incident.severity,
  service: incidentService(incident),
  first_alert_at: incident.first_alert_at,
  last_alert_at: incident.last_alert_at,
  resolved_at: incident.resolved_at,
});

export const incidentTitle = (t: TranslateFn, incident: Pick<MapIncident, "title">): I18nText =>
  incident.title ? raw(incident.title) : t("alerts.incidents.map.untitled");

/** "payments · High 5xx rate"; whichever half the incident lacks drops out. */
export function incidentLabel(
  t: TranslateFn,
  incident: Pick<MapIncident, "service" | "title">,
): I18nText {
  const { service, title } = incident;
  if (service && title) {
    return t("alerts.incidents.map.linkItem", { service: raw(service), title: raw(title) });
  }
  return service ? raw(service) : incidentTitle(t, incident);
}

/** The sentence under a link: the first hop of its path that carries evidence. */
export function linkEvidenceText(
  t: TranslateFn,
  link: IncidentLinkView,
  timeZone: string,
): I18nText | null {
  for (const hop of link.path) {
    const evidence = hop.evidence[0];
    if (!evidence) continue;
    const params = {
      client: raw(hop.client),
      server: raw(hop.server),
      time: raw(formatClockTime(Math.floor(evidence.since / 1000), timeZone)),
    };
    return t(`alerts.incidents.map.evidence.${evidence.type}`, params);
  }
  return null;
}

/** Services for `around=`: the incident's own, then those of the incidents linked to it. */
export function aroundServices(service: string | undefined, related: readonly RelatedIncident[]) {
  const names = [service, ...related.map((r) => r.incident.service)];
  return [...new Set(names.filter((name): name is string => !!name))];
}

/** What a map centres on for an incident: its first anchor when it has any, else its service. */
export function focusTarget(
  overlay: Pick<IncidentOverlay, "incidents"> | null,
  incident: Pick<MapIncident, "id" | "service">,
): string | null {
  const placed = overlay?.incidents.find((i) => i.id === incident.id);
  return placed ? placedFocus(placed) : (incident.service ?? null);
}

export const placedFocus = (placed: Pick<MapIncident, "service" | "anchors">): string | null =>
  placed.anchors?.length ? placed.anchors[0] : (placed.service ?? null);

export const recentMapWindow = (nowUs: number) => ({
  startTime: nowUs - MAP_WINDOW_US,
  endTime: nowUs,
});

/** The Service map window: the last 15 minutes while the incident is open, else the 15 after onset. */
export function incidentMapWindow(
  incident: { status: string; first_alert_at: number },
  nowUs: number,
): { startTime: number; endTime: number } {
  return incident.status === "resolved"
    ? { startTime: incident.first_alert_at, endTime: incident.first_alert_at + MAP_WINDOW_US }
    : recentMapWindow(nowUs);
}

/** The node each service name is drawn on; the first node of a name wins, boundaries hold none. */
export function serviceNodeIds(full: { nodes: GraphNodeRef[] }): Map<string, string> {
  const nodeForService = new Map<string, string>();
  for (const n of full.nodes) {
    if (n.is_group) continue;
    const name = String(n.label || n.name || n.id);
    // A host named like a service must not take that service's incidents.
    if (!n.entity && !nodeForService.has(name)) nodeForService.set(name, n.id);
    if (!nodeForService.has(n.id)) nodeForService.set(n.id, n.id);
  }
  return nodeForService;
}

/** The node a focus names: by id, else by label among non-entities, so a host never takes a service's name. */
export function findFocusNode<N extends GraphNodeRef>(
  nodes: readonly N[],
  focus: string,
): N | undefined {
  return nodes.find((n) => n.id === focus) ?? nodes.find((n) => !n.entity && n.label === focus);
}

/** Nodes of anchored incidents and the impact walk: the adaptive collapse must leave them drawn. */
export function incidentProtectedIds(
  overlay: Pick<IncidentOverlay, "incidents" | "walk">,
  full: { nodes: GraphNodeRef[] },
): Set<string> {
  const nodeFor = serviceNodeIds(full);
  const anchored = overlay.incidents.filter((i) => i.anchors?.length);
  return new Set([
    ...anchored.flatMap((i) => incidentNodeIds(i, nodeFor)),
    ...(overlay.walk ?? []).flatMap((id) => (nodeFor.has(id) ? [nodeFor.get(id)!] : [])),
  ]);
}

/** The nodes an incident sits on: its anchors when it has any, else its service's node. */
export function incidentNodeIds(
  incident: Pick<MapIncident, "service" | "anchors">,
  nodeFor: ReadonlyMap<string, string>,
): string[] {
  const names = incident.anchors?.length ? incident.anchors : [incident.service];
  return [
    ...new Set(names.flatMap((name) => (name && nodeFor.has(name) ? [nodeFor.get(name)!] : []))),
  ];
}

/** The node pairs of a link's cable hops, skipping a hop that names no two ends. */
function cableEnds(link: IncidentLinkView): [string, string][] {
  return link.path.flatMap((hop) =>
    hop.kind === "cable" && hop.client_node && hop.server_node
      ? [[hop.client_node, hop.server_node] as [string, string]]
      : [],
  );
}

const hasCableHop = (link: IncidentLinkView) => link.path.some((hop) => hop.kind === "cable");

// Badges and arrows for the nodes left after filtering and collapsing: each boundary takes those
// of every node folded into it, and a filtered-out node has none.
export function overlayView(
  overlay: Pick<IncidentOverlay, "incidents" | "links">,
  shown: { nodes: GraphNodeRef[] },
  full: { nodes: GraphNodeRef[] },
): { badges: Map<string, NodeBadge>; links: DrawnIncidentLink[] } {
  const shownIds = new Set(shown.nodes.map((n) => n.id));
  const boundariesOf = new Map<string, string[]>();
  for (const n of shown.nodes) {
    if (!n.is_group) continue;
    for (const member of n.member_ids ?? []) {
      boundariesOf.set(member, [...(boundariesOf.get(member) ?? []), n.id]);
    }
  }
  const visibleFor = (nodeId: string): string[] =>
    shownIds.has(nodeId) ? [nodeId] : (boundariesOf.get(nodeId) ?? []);
  const nodeForService = serviceNodeIds(full);
  const incidentById = new Map(overlay.incidents.map((i) => [i.id, i]));
  const incidentNodes = new Map<string, string[]>();
  const severities = new Map<string, IncidentSeverity[]>();
  for (const incident of overlay.incidents) {
    const visible = [
      ...new Set(incidentNodeIds(incident, nodeForService).flatMap((id) => visibleFor(id))),
    ];
    if (!visible.length) continue;
    incidentNodes.set(incident.id, visible);
    for (const id of visible)
      severities.set(id, [...(severities.get(id) ?? []), incident.severity]);
  }
  const badges = new Map<string, NodeBadge>();
  for (const [nodeId, list] of severities) {
    badges.set(nodeId, { count: list.length, severity: highestSeverity(list) });
  }
  // One arrow per directed endpoint pair; the incident detail still lists every link.
  const drawn = new Map<string, DrawnIncidentLink>();
  const draw = (source: string, target: string, kind: IncidentLinkKind) => {
    if (source === target) return;
    const key = JSON.stringify([source, target]);
    const kept = drawn.get(key);
    if (!kept) drawn.set(key, { source, target, kind });
    else if (kind === "likely_cause") kept.kind = "likely_cause";
  };
  for (const link of overlay.links) {
    if (hasCableHop(link)) {
      const hops = cableEnds(link);
      // Each cable hop runs from the end the link's cause sits on to the end its effect sits on.
      const [cause, effect] = [link.from, link.to].map(
        (id) =>
          new Set(
            incidentById.has(id) ? incidentNodeIds(incidentById.get(id)!, nodeForService) : [],
          ),
      );
      for (const [client, server] of hops) {
        const [source, target] =
          cause.has(client) || effect.has(server) ? [client, server] : [server, client];
        for (const s of visibleFor(source))
          for (const t of visibleFor(target)) draw(s, t, link.kind);
      }
      continue;
    }
    for (const source of incidentNodes.get(link.from) ?? []) {
      for (const target of incidentNodes.get(link.to) ?? []) draw(source, target, link.kind);
    }
  }
  const links = [...drawn.values()];
  return { badges, links };
}
