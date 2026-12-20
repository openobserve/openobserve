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

// Helpers the CI/CD setup cards share. Templates keep {url}/{org}/{token} unsubstituted,
// so they drop into writeConfigVariants or applySubs.

import type { I18nText, TranslateFn } from "@/types/i18n";

import { b64DecodeStandard } from "@/utils/formatters";
import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardStep, RichCardStepVariant } from "../types";
import { applySubs, applySubsMasked, shellQuote } from "../subs";
import { COLLECTOR_VERSION, writeConfigVariants } from "./otelShared";

const COLLECTOR_IMAGE = `otel/opentelemetry-collector-contrib:${COLLECTOR_VERSION}`;

export type CicdWorkloadKind = "deployment" | "statefulset" | "daemonset";

export interface CicdPodAnnotationOptions {
  namespace: string;
  /** One entry per workload to annotate; each has its own kind and metrics port. */
  workloads: { kind: CicdWorkloadKind; name: string; port: number }[];
  /** Metrics path; omit when it is `/metrics`. */
  path?: string;
  /** Omit for plain HTTP. */
  scheme?: "http" | "https";
  /** Print a command that checks the annotations instead of adding them. */
  checkOnly?: boolean;
}

/** The token note, or a stronger warning when `{token}` is not an org ingestion token (the personal passcode fallback). */
export function cicdTokenNote(t: TranslateFn, subs: CardSubstitutions): I18nText {
  const value = (b64DecodeStandard(subs.token) ?? "").split(":").slice(1).join(":");
  const personal = value !== "" && !value.startsWith("o2oi_");
  return t(personal ? "cicdSources.shared.passcodeNote" : "cicdSources.shared.tokenNote");
}

const OWNER_ONLY_CONFIG = "touch config.yaml && chmod 600 config.yaml\n";

/** `writeConfigVariants` for a config that holds credentials: the bash variants create `config.yaml` owner-only, also when it already exists. */
export function cicdWriteConfigVariants(
  yaml: string,
  subs: CardSubstitutions,
): RichCardStepVariant[] {
  const ownerOnly = (code: { lang: string; raw: string; masked?: string }) => ({
    ...code,
    raw: OWNER_ONLY_CONFIG + code.raw,
    masked: code.masked === undefined ? undefined : OWNER_ONLY_CONFIG + code.masked,
  });
  return writeConfigVariants(yaml, subs).map((v) =>
    v.code?.lang === "bash" ? { ...v, code: ownerOnly(v.code) } : v,
  );
}

export function cicdWebhookTarget(
  subs: CardSubstitutions,
  stream: string,
): { url: string; header: string; headerMasked: string } {
  const header = "Authorization: Basic {token}";
  return {
    url: applySubs(`{url}/api/{org}/${stream}/_json`, subs),
    header: applySubs(header, subs),
    headerMasked: applySubsMasked(header, subs),
  };
}

/** The `otlphttp/openobserve` exporter, indented to sit under `exporters:`. `stream-name` is added only when `stream` is given (traces and logs). */
export function cicdCollectorExporter(stream?: string, name = "otlphttp/openobserve"): string {
  return [
    `  ${name}:`,
    "    endpoint: {url}/api/{org}",
    "    headers:",
    "      Authorization: Basic {token}",
    ...(stream ? [`      stream-name: ${stream}`] : []),
  ].join("\n");
}

// Per-signal headers repeat Authorization because they replace the generic variable.
// The value is W3C Baggage, so the space after Basic is %20.
export function cicdOtlpEnv(signals: {
  traces?: string;
  logs?: string;
  metrics?: boolean;
}): string {
  const headers = (stream?: string) =>
    `Authorization=Basic%20{token}${stream ? `,stream-name=${stream}` : ""}`;
  return [
    "OTEL_EXPORTER_OTLP_ENDPOINT={url}/api/{org}",
    "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
    ...(signals.traces ? [`OTEL_EXPORTER_OTLP_TRACES_HEADERS=${headers(signals.traces)}`] : []),
    ...(signals.logs ? [`OTEL_EXPORTER_OTLP_LOGS_HEADERS=${headers(signals.logs)}`] : []),
    ...(signals.metrics ? [`OTEL_EXPORTER_OTLP_HEADERS=${headers()}`] : []),
  ].join("\n");
}

export function cicdCollectorRunStep(t: TranslateFn, port: number): RichCardStep {
  return {
    id: "run",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "ingestion.setupCard.runCollectorDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variants: [
      {
        id: "binary",
        labelKey: "cicdSources.shared.runBinaryLabel",
        code: { lang: "bash", raw: "otelcol-contrib --config ./config.yaml" },
      },
      {
        id: "windows",
        labelKey: "cicdSources.shared.runWindowsLabel",
        code: { lang: "powershell", raw: ".\\otelcol-contrib.exe --config .\\config.yaml" },
      },
      {
        id: "docker",
        labelKey: "cicdSources.shared.runDockerLabel",
        icon: getImageURL("images/common/docker.svg"),
        code: {
          lang: "bash",
          raw: `docker run --rm --user "$(id -u):$(id -g)" -p ${port}:${port} -v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro" ${COLLECTOR_IMAGE}`,
        },
      },
    ],
    note: t("cicdSources.shared.runCollectorNote", { port }),
  };
}

/** The step that annotates controller pods for the Kubernetes collector's `prometheus-autodiscovery` scrape, or checks that they carry the annotations. */
export function cicdPodAnnotationStep(
  t: TranslateFn,
  opts: CicdPodAnnotationOptions,
): RichCardStep {
  const { namespace, workloads, path, scheme, checkOnly } = opts;
  const lines = workloads.map((w) => {
    const target = `kubectl -n ${namespace} ${checkOnly ? "get" : "patch"} ${w.kind} ${w.name}`;
    if (checkOnly) return `${target} -o jsonpath='{.spec.template.metadata.annotations}{"\\n"}'`;
    const annotations = {
      "prometheus.io/scrape": "true",
      "prometheus.io/port": String(w.port),
      ...(path ? { "prometheus.io/path": path } : {}),
      ...(scheme ? { "prometheus.io/scheme": scheme } : {}),
    };
    const patch = { spec: { template: { metadata: { annotations } } } };
    return `${target} --type merge -p ${shellQuote(JSON.stringify(patch))}`;
  });
  return {
    id: checkOnly ? "check-annotations" : "annotate",
    titleKey: checkOnly ? "cicdSources.shared.checkTitle" : "cicdSources.shared.annotateTitle",
    descriptionKey: checkOnly ? "cicdSources.shared.checkDesc" : "cicdSources.shared.annotateDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    code: { lang: "bash", raw: lines.join("\n") },
    note: t(checkOnly ? "cicdSources.shared.checkNote" : "cicdSources.shared.annotateNote"),
  };
}
