import type { ChangeRow, RcaProposedAction, SimilarIncident } from "@/services/incidents";
import { incidentDisplayId } from "./incidentNumber";
import { appliedMitigationOption } from "./recordRecovery";
import type { RespondMessage } from "./respondRules.types";

export interface RollbackOptionTarget {
  key: string;
  service: string;
  ref: string;
  env?: string;
  region?: string;
}

export interface NextActionOption {
  key: string;
  tier: 1 | 2 | 3 | 4 | 5;
  label: RespondMessage;
  reason?: RespondMessage;
  source?: RespondMessage;
  change?: ChangeRow;
  rollbackTarget?: RollbackOptionTarget;
  href?: string;
  command?: string;
  detail?: string;
  filled: boolean;
  service?: string;
  mitigationKind?: string;
  pastIncidentId?: string;
  pastFix?: Pick<NonNullable<SimilarIncident["past_fix"]>, "command" | "source_ref">;
  citations?: { runId: string; numbers: readonly number[] };
}

interface NextActionInput {
  changes: readonly ChangeRow[];
  affectedServices: readonly string[];
  onset?: number;
  env?: string;
  region?: string;
  regions?: readonly string[];
  runbook?: { href: string; alert: string; service?: string };
  similar?: readonly SimilarIncident[];
  proposals?: readonly RcaProposedAction[];
  canFillPrimary?: boolean;
  failedRollbackKey?: string;
}

export function changeRowKey(row: ChangeRow) {
  return JSON.stringify([
    row.service,
    row.env,
    row.region,
    row.at_us,
    row.kind,
    row.from_ref,
    row.ref,
  ]);
}

export function safeActionHref(value?: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function similarFixOptionKey(incident: SimilarIncident) {
  return incident.past_fix?.option_key || `past-fix:${incident.incident_id}`;
}

function rankChangeRows(
  changes: readonly ChangeRow[],
  services: readonly string[],
  onset?: number,
) {
  return [...changes].sort(
    (a, b) =>
      Number(a.onset_relation === "after") - Number(b.onset_relation === "after") ||
      Number(services.includes(b.service)) - Number(services.includes(a.service)) ||
      (onset === undefined ? 0 : Math.abs(a.at_us - onset) - Math.abs(b.at_us - onset)),
  );
}

function pinnedCommand(row: ChangeRow, target: RollbackOptionTarget, input: NextActionInput) {
  const command = row.rollback?.trim();
  const regions =
    (input.regions?.length ?? 0) > 1
      ? (input.regions ?? [])
      : input.region
        ? [input.region]
        : (input.regions ?? []);
  if (!command || !row.env || row.env !== input.env || !row.region || !regions.includes(row.region))
    return undefined;
  const tokens = command.split(/[\s"'=;,]+/);
  // ChangeRow carries no mapping from a rollout revision to the source ref.
  if (tokens.includes("--to-revision") || (tokens.includes("rollout") && tokens.includes("undo"))) {
    return undefined;
  }
  const targets = [target.ref, row.from_image].filter((ref): ref is string => Boolean(ref));
  return targets.some((ref) => tokens.some((token) => token === ref || token.endsWith(`:${ref}`)))
    ? row.rollback
    : undefined;
}

export function rankNextActions(input: NextActionInput): NextActionOption[] {
  const options: NextActionOption[] = [];
  const seen = new Set<string>();
  const add = (option: Omit<NextActionOption, "filled">, identity = option.key) => {
    if (options.length >= 3 || seen.has(identity) || options.some(({ key }) => key === option.key))
      return;
    seen.add(identity);
    options.push({ ...option, filled: false });
  };
  const changes = rankChangeRows(input.changes, input.affectedServices, input.onset);
  for (const row of changes) {
    const ref = row.from_ref ?? row.from_image;
    if (
      !ref ||
      row.onset_relation === "after" ||
      row.verdict !== "regressed" ||
      row.kind === "rollback" ||
      !input.affectedServices.includes(row.service)
    )
      continue;
    const key = changeRowKey(row);
    const rollbackTarget = {
      key,
      service: row.service,
      ref,
      env: row.env,
      region: row.region,
    };
    const regional = (input.regions?.length ?? 0) > 1 && row.region;
    add(
      {
        key,
        tier: 1,
        label: regional
          ? {
              key: "alerts.incidents.v2.respond.next.regionalRollback",
              params: { service: row.service, ref, region: regional },
            }
          : {
              key: "alerts.incidents.v2.respond.next.rollback",
              params: { service: row.service, ref },
            },
        reason: { key: "alerts.incidents.v2.respond.next.reason.rollback" },
        change: row,
        rollbackTarget,
        service: row.service,
        mitigationKind: "rollback",
        href: safeActionHref(row.url),
        command: pinnedCommand(row, rollbackTarget, input),
      },
      JSON.stringify([row.service, row.env, row.region, ref]),
    );
  }
  for (const incident of input.similar ?? []) {
    const fix = incident.past_fix;
    if (
      !fix?.summary.trim() ||
      !incident.reasons.some(
        (reason) => reason === "same_fingerprint" || /^services:[1-9]\d*\/\d+$/.test(reason),
      )
    )
      continue;
    const key = similarFixOptionKey(incident);
    if (appliedMitigationOption(options, key)) continue;
    add({
      key,
      tier: 2,
      label: { key: "alerts.incidents.v2.respond.summary.value", params: { value: fix.summary } },
      reason: {
        key: "alerts.incidents.v2.respond.next.reason.pastFix",
        params: { incident: incident.title },
      },
      source: {
        key: "alerts.incidents.v2.respond.similar.usedOn",
        params: { id: incidentDisplayId({ id: incident.incident_id, number: incident.number }) },
      },
      pastIncidentId: incident.incident_id,
      pastFix: { command: fix.command, source_ref: fix.source_ref },
      mitigationKind: fix.kind,
    });
  }
  const runbook = safeActionHref(input.runbook?.href);
  if (runbook && input.runbook) {
    add({
      key: runbook,
      tier: 3,
      label: {
        key: "alerts.incidents.v2.respond.next.runbookFor",
        params: { alert: input.runbook.alert },
      },
      reason: { key: "alerts.incidents.v2.respond.next.reason.runbook" },
      source: {
        key: "alerts.incidents.v2.respond.next.runbookSource",
        params: { name: input.runbook.alert },
      },
      href: runbook,
      service: input.runbook.service,
    });
  }
  for (const row of changes) {
    if (row.onset_relation !== "after") continue;
    const ref = row.ref ?? row.to_image;
    add(
      {
        key: changeRowKey(row),
        tier: 4,
        label: {
          key: "alerts.incidents.v2.respond.summary.value",
          params: { value: changeTitle(row) },
        },
        reason: { key: "alerts.incidents.v2.respond.next.reason.change" },
        change: row,
        service: row.service,
        mitigationKind: row.kind,
        href: safeActionHref(row.url),
      },
      JSON.stringify([row.service, row.env, row.region, ref ?? row.kind]),
    );
  }
  const failed = appliedMitigationOption(
    options.filter((option) => option.rollbackTarget || option.tier === 2),
    input.failedRollbackKey,
  );
  const failedIndex = failed ? options.indexOf(failed) : -1;
  if (failedIndex !== -1) {
    const [tried] = options.splice(failedIndex, 1);
    options.push(tried);
  }
  if (options[0]) options[0].filled = input.canFillPrimary === true;
  for (const proposal of input.proposals ?? []) {
    if (!proposal.title.trim()) continue;
    add({
      key: proposal.title.trim(),
      tier: 5,
      label: {
        key: "alerts.incidents.v2.respond.summary.value",
        params: { value: proposal.title },
      },
      detail: proposal.detail,
      mitigationKind: proposal.kind,
    });
  }
  return options;
}

export function changeTitle(row: ChangeRow) {
  return row.summary || [row.service, row.ref ?? row.to_image].filter(Boolean).join(" ");
}
