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

// Shared building blocks for data-source cards that ingest via the OpenTelemetry
// Collector (Contrib). The pieces that are identical across databases — installing
// the collector per-OS, and writing config.yaml via a copy-paste command per-shell
// — live here so every card stays consistent and we don't duplicate them per DB.
//
// Per-DB content (the prepare/grant SQL, the receiver config, run, verify) stays
// in each card's own file (e.g. sqlServer.ts, postgres.ts).

import { raw, type I18nKey, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardStep, RichCardStepVariant } from "../types";
import { applySubs, applySubsMasked } from "../subs";

/** Pinned collector release used by the install commands. Bump in one place. */
export const COLLECTOR_VERSION = "0.166.0";
const relUrl = (version: string) =>
  `https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${version}`;

const osIcons = () => ({
  linux: getImageURL("images/rum/linux.png"),
  mac: getImageURL("images/rum/mac.png"),
  windows: getImageURL("images/rum/windows.png"),
  docker: getImageURL("images/common/docker.svg"),
  kubernetes: getImageURL("images/common/kubernetes.svg"),
});

/** Where the collector runs when a card offers containers too; ids match across the "os" variant group. */
export type CollectorPlace = "docker" | "kubernetes";

/** Opt-in: cards that also run the collector in a container; `first` makes that choice the tab's default. */
export interface CollectorVariantOptions {
  containers?: boolean;
  first?: CollectorPlace;
}

/** The container image the Docker and Kubernetes variants run. */
export const contribImage = (version: string) => `otel/opentelemetry-collector-contrib:${version}`;

const CONTAINER_NAMESPACE = "o2-collectors";

// Nothing to download for a container: the "install" is pulling the image, or proving kubectl can deploy into the namespace.
const dockerInstall = (version: string) =>
  `docker pull ${contribImage(version)}
docker run --rm ${contribImage(version)} --version`;
const kubernetesInstall = (version: string) =>
  `kubectl create namespace ${CONTAINER_NAMESPACE} --dry-run=client -o yaml | kubectl apply -f -
kubectl auth can-i create deployments -n ${CONTAINER_NAMESPACE}
# The image the Deployment in the run step uses:
echo ${contribImage(version)}`;

/** Appends the container variants when opted in and moves the preferred one first. */
function withContainers(
  variants: RichCardStepVariant[],
  containers: RichCardStepVariant[],
  opts: CollectorVariantOptions = {},
): RichCardStepVariant[] {
  if (!opts.containers) return variants;
  const all = [...variants, ...containers];
  if (!opts.first) return all;
  const chosen = all.find((v) => v.id === opts.first);
  return chosen ? [chosen, ...all.filter((v) => v !== chosen)] : all;
}

/** Container variants share the unix write command: the file is written where kubectl/docker runs, then mounted. */
export const containerVariantIds: readonly CollectorPlace[] = ["docker", "kubernetes"];

/** Icons shared by the per-DB "prepare" step's client tabs (terminal + docker). */
export const sharedToolIcons = () => ({
  terminal: getImageURL("images/rum/events/terminal.png"),
  docker: getImageURL("images/common/docker.svg"),
});

// Linux/macOS differ only by the release asset; Windows uses PowerShell.
const unixInstall = (asset: string, version: string) =>
  `curl --proto '=https' --tlsv1.2 -fOL ${relUrl(version)}/otelcol-contrib_${version}_${asset}.tar.gz
tar -xvf otelcol-contrib_${version}_${asset}.tar.gz
sudo mv otelcol-contrib /usr/local/bin/
otelcol-contrib --version`;
const winInstall = (version: string) =>
  `Invoke-WebRequest -Uri ${relUrl(version)}/otelcol-contrib_${version}_windows_amd64.tar.gz -OutFile otelcol-contrib.tar.gz
tar -xvf otelcol-contrib.tar.gz
.\\otelcol-contrib.exe --version`;
const MAC_QUARANTINE_NOTE_KEY: I18nKey = "ingestion.setupCard.macQuarantineNote";

/**
 * The "Install OpenTelemetry Collector Contrib" step — identical across DBs: a
 * per-OS/arch toggle (Linux x86_64/ARM64, macOS Apple Silicon/Intel, Windows)
 * with the matching download command. The sqlserver/postgresql/etc. receivers
 * all ship only in the Contrib build.
 */
export function collectorInstallStep(
  t: TranslateFn,
  version: string = COLLECTOR_VERSION,
  opts: CollectorVariantOptions = {},
): RichCardStep {
  const icon = osIcons();
  const containers: RichCardStepVariant[] = [
    {
      id: "docker",
      label: raw("Docker"),
      icon: icon.docker,
      code: { lang: "bash", raw: dockerInstall(version) },
    },
    {
      id: "kubernetes",
      label: raw("Kubernetes (kubectl)"),
      icon: icon.kubernetes,
      code: { lang: "bash", raw: kubernetesInstall(version) },
    },
  ];
  return {
    id: "install",
    titleKey: "ingestion.setupCard.collectorInstallTitle",
    descriptionKey: "ingestion.setupCard.collectorInstallDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    // The OS chosen here also drives the configure step (shared "os" group).
    variantGroup: "os",
    variants: withContainers(
      [
        {
          id: "linux-amd64",
          label: raw("Linux (x86_64)"),
          icon: icon.linux,
          code: { lang: "bash", raw: unixInstall("linux_amd64", version) },
        },
        {
          id: "linux-arm64",
          label: raw("Linux (ARM64)"),
          icon: icon.linux,
          code: { lang: "bash", raw: unixInstall("linux_arm64", version) },
        },
        {
          id: "darwin-arm64",
          label: raw("macOS (Apple Silicon)"),
          icon: icon.mac,
          iconInvertDark: true,
          code: { lang: "bash", raw: unixInstall("darwin_arm64", version) },
          note: t(MAC_QUARANTINE_NOTE_KEY),
        },
        {
          id: "darwin-amd64",
          label: raw("macOS (Intel)"),
          icon: icon.mac,
          iconInvertDark: true,
          code: { lang: "bash", raw: unixInstall("darwin_amd64", version) },
          note: t(MAC_QUARANTINE_NOTE_KEY),
        },
        {
          id: "windows-amd64",
          label: raw("Windows (x86_64)"),
          icon: icon.windows,
          code: { lang: "powershell", raw: winInstall(version) },
        },
      ],
      containers,
      opts,
    ),
  };
}

// A copy-paste command writes config.yaml in one shot (more reliable than
// hand-creating the file). Linux/macOS share a quoted heredoc; Windows uses a
// single-quoted PowerShell here-string — both literal, so tokens/quotes survive.
const bashWriteConfig = (yaml: string) => `cat > config.yaml <<'EOF'
${yaml}
EOF`;
const psWriteConfig = (yaml: string) => `@'
${yaml}
'@ | Set-Content -Path config.yaml`;

/**
 * "Write config.yaml" command variants, keyed to MATCH collectorInstallStep's OS
 * ids so the configure step can share the install step's "os" selection
 * (variantGroup) — the file-write command only differs by shell, so all unix
 * builds use the bash heredoc and Windows uses the PowerShell here-string.
 * `configYaml` may carry {url}/{org}/{token} (substituted here) and live `{...}`
 * input placeholders (left intact for the renderer to fill).
 */
export function writeConfigVariants(
  configYaml: string,
  subs: CardSubstitutions,
  opts: CollectorVariantOptions = {},
): RichCardStepVariant[] {
  const icon = osIcons();
  const bashCfg = {
    lang: "bash",
    raw: bashWriteConfig(applySubs(configYaml, subs)),
    masked: bashWriteConfig(applySubsMasked(configYaml, subs)),
  };
  const psCfg = {
    lang: "powershell",
    raw: psWriteConfig(applySubs(configYaml, subs)),
    masked: psWriteConfig(applySubsMasked(configYaml, subs)),
  };
  return withContainers(
    [
      { id: "linux-amd64", label: raw("Linux (x86_64)"), icon: icon.linux, code: bashCfg },
      { id: "linux-arm64", label: raw("Linux (ARM64)"), icon: icon.linux, code: bashCfg },
      {
        id: "darwin-arm64",
        label: raw("macOS (Apple Silicon)"),
        icon: icon.mac,
        iconInvertDark: true,
        code: bashCfg,
      },
      {
        id: "darwin-amd64",
        label: raw("macOS (Intel)"),
        icon: icon.mac,
        iconInvertDark: true,
        code: bashCfg,
      },
      { id: "windows-amd64", label: raw("Windows (x86_64)"), icon: icon.windows, code: psCfg },
    ],
    [
      { id: "docker", label: raw("Docker"), icon: icon.docker, code: bashCfg },
      {
        id: "kubernetes",
        label: raw("Kubernetes (kubectl)"),
        icon: icon.kubernetes,
        code: bashCfg,
      },
    ],
    opts,
  );
}

/** Per-shell run commands keyed to the same "os" ids, so a run step follows the install step's choice without its own toggle. */
export function collectorRunVariants(
  cmds: { unix: string; windows: string; docker: string; kubernetes: string },
  opts: CollectorVariantOptions = {},
): RichCardStepVariant[] {
  const icon = osIcons();
  const sh = { lang: "bash", raw: cmds.unix };
  return withContainers(
    [
      { id: "linux-amd64", label: raw("Linux (x86_64)"), icon: icon.linux, code: sh },
      { id: "linux-arm64", label: raw("Linux (ARM64)"), icon: icon.linux, code: sh },
      {
        id: "darwin-arm64",
        label: raw("macOS (Apple Silicon)"),
        icon: icon.mac,
        iconInvertDark: true,
        code: sh,
      },
      {
        id: "darwin-amd64",
        label: raw("macOS (Intel)"),
        icon: icon.mac,
        iconInvertDark: true,
        code: sh,
      },
      {
        id: "windows-amd64",
        label: raw("Windows (x86_64)"),
        icon: icon.windows,
        code: { lang: "powershell", raw: cmds.windows },
      },
    ],
    [
      {
        id: "docker",
        label: raw("Docker"),
        icon: icon.docker,
        code: { lang: "bash", raw: cmds.docker },
      },
      {
        id: "kubernetes",
        label: raw("Kubernetes (kubectl)"),
        icon: icon.kubernetes,
        code: { lang: "bash", raw: cmds.kubernetes },
      },
    ],
    opts,
  );
}
