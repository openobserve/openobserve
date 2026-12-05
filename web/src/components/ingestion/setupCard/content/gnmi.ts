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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardContent,
  RichCardInput,
  RichCardStepVariant,
  RichCardStepVariantGroup,
} from "../types";
import { applySubs, applySubsMasked } from "../subs";
import { DB_SETUP_MODES } from "./dbInstaller";
import { AGENTS_REPO } from "./osAgent";
import { TELEGRAF_IMAGE } from "./snmp";

export const GNMI_SCRIPT = `${AGENTS_REPO}/gnmi/install.sh`;
export const GNMI_K8S_MANIFEST = `${AGENTS_REPO}/gnmi/kubernetes.yaml`;

// Pulling and a throwaway --test run before the old container goes keep it running if either
// fails; --user lets the container read a telegraf.conf only its owner can read.
const DOCKER_RUN = `docker pull ${TELEGRAF_IMAGE} \\
  && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/gnmi-telegraf.conf:/etc/telegraf/telegraf.conf:ro" \\
    ${TELEGRAF_IMAGE} telegraf --config /etc/telegraf/telegraf.conf --test >/dev/null \\
  && (docker rm -f openobserve-gnmi >/dev/null 2>&1 || true) \\
  && docker run -d --name openobserve-gnmi --restart unless-stopped --user "$(id -u):$(id -g)" \\
    -v "$PWD/gnmi-telegraf.conf:/etc/telegraf/telegraf.conf:ro" ${TELEGRAF_IMAGE}`;

// apply, not create, so re-running with a new device list updates in place. The manifest
// mounts the secret at /etc/openobserve-gnmi, where the sample's tls_ca looks for ca.pem.
const K8S_APPLY = `kubectl create namespace openobserve-gnmi --dry-run=client -o yaml | kubectl apply -f - \\
  && kubectl -n openobserve-gnmi create secret generic openobserve-gnmi --from-file=telegraf.conf=gnmi-telegraf.conf \\
    $([ -f ca.pem ] && echo --from-file=ca.pem) --dry-run=client -o yaml | kubectl apply --server-side -f - \\
  && kubectl apply -f ${GNMI_K8S_MANIFEST} \\
  && kubectl -n openobserve-gnmi rollout restart deploy/openobserve-gnmi`;

// The secret holds the config and any CA files the script copies next to it.
const K8S_SECRET_APPLY = `kubectl create namespace openobserve-gnmi --dry-run=client -o yaml | kubectl apply -f - \\
  && kubectl -n openobserve-gnmi create secret generic openobserve-gnmi --from-file="$GNMI_CFG" \\
    --dry-run=client -o yaml | kubectl apply --server-side -f - \\
  && kubectl apply -f ${GNMI_K8S_MANIFEST} \\
  && kubectl -n openobserve-gnmi rollout restart deploy/openobserve-gnmi`;

const LINUX_INSTALL = `curl -O ${GNMI_SCRIPT} \\
  && chmod +x install.sh \\
  && sudo ./install.sh {url}/api/{org}/ {token}{flags}`;

const DOWNLOAD = `curl -O ${GNMI_SCRIPT}`;
const GENERATE = `(umask 077 && bash install.sh {url}/api/{org}/ {token} --config-only --ca-dir "$GNMI_CFG"{flags} > "$GNMI_CFG/telegraf.conf")`;

const DOCKER_INSTALL = `${DOWNLOAD} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token} --docker{flags}`;
// The secret holds the config, so the chain removes the local copy that carries the token.
const K8S_INSTALL = `${DOWNLOAD} \\
  && GNMI_CFG=$(mktemp -d) \\
  && ${GENERATE} \\
  && ${K8S_SECRET_APPLY} \\
  && rm -rf "$GNMI_CFG"`;

const SUBSCRIPTION_LEAVES = [
  "counters/in-octets",
  "counters/out-octets",
  "counters/in-errors",
  "counters/out-errors",
  "counters/in-discards",
  "counters/out-discards",
  "oper-status",
  "admin-status",
];

const SUBSCRIPTIONS = SUBSCRIPTION_LEAVES.map(
  (leaf) => `  [[inputs.gnmi.subscription]]
    name = "gnmi_interface"
    origin = "openconfig"
    path = "/interfaces/interface/state/${leaf}"
    subscription_mode = "sample"
    sample_interval = "60s"`,
).join("\n\n");

export const MANUAL_CONFIG = `[agent]
  flush_interval = "10s"
  omit_hostname = true

# ---- gNMI: every device that shares these credentials ----
[[inputs.gnmi]]
  addresses = ["10.0.0.1:6030", "10.0.0.2:57400"]
  username = "monitor"
  password = "change-me"
  tls_enable = true
  ## Certificates are checked against the system trust store. For a private CA, set tls_ca
  ## to its PEM file; for a self-signed certificate, set insecure_skip_verify instead.
  # tls_ca = "/etc/openobserve-gnmi/ca.pem"
  # insecure_skip_verify = true
  encoding = "proto"
  redial = "10s"

${SUBSCRIPTIONS}

## Devices send status as OpenConfig enum names; metrics need numbers (the same codes as SNMP).
[[processors.enum]]
  namepass = ["gnmi_interface"]
  [[processors.enum.mapping]]
    fields = ["oper_status"]
    [processors.enum.mapping.value_mappings]
      UP = 1
      DOWN = 2
      TESTING = 3
      UNKNOWN = 4
      DORMANT = 5
      NOT_PRESENT = 6
      LOWER_LAYER_DOWN = 7
  [[processors.enum.mapping]]
    fields = ["admin_status"]
    [processors.enum.mapping.value_mappings]
      UP = 1
      DOWN = 2
      TESTING = 3

# ---- Metrics -> OpenObserve Prometheus remote write ----
[[outputs.http]]
  namepass = ["gnmi_interface"]
  url = "{url}/api/{org}/prometheus/api/v1/write"
  data_format = "prometheusremotewrite"
  [outputs.http.headers]
    Content-Type = "application/x-protobuf"
    Content-Encoding = "snappy"
    X-Prometheus-Remote-Write-Version = "0.1.0"
    Authorization = "Basic {token}"`;

const LINUX_RUN = `# Install Telegraf first: https://docs.influxdata.com/telegraf/v1/install/
sudo install -m 640 -g telegraf gnmi-telegraf.conf /etc/telegraf/telegraf.conf
sudo systemctl restart telegraf
sudo systemctl status telegraf`;

// Quoted heredoc keeps a `$` in a password literal; the guard keeps a re-run from overwriting edits.
export const DEVICES_FILE = `if [ ! -f gnmi-devices.conf ]; then
  (umask 077 && cat > gnmi-devices.conf <<'EOF'
[profile default]
username = monitor
password = change-me

[profile lab]
username = admin
password = change-me
insecure_skip_verify = true
# or, for a private CA: tls_ca = ./lab-ca.pem  (and remove insecure_skip_verify)

[devices]
10.0.0.1:6030
10.0.0.2:57400         lab
[2001:db8::1]:6030     lab
EOF
  ) && echo "Created gnmi-devices.conf. Add your devices and credentials, then run this command again."
else`;

const UNINSTALL = `# Linux (installed by the script)
curl -O ${AGENTS_REPO}/gnmi/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh

# Docker
docker rm -f openobserve-gnmi

# Kubernetes
kubectl delete namespace openobserve-gnmi`;

// Each platform reuses these same inputs, so a value typed once follows the platform toggle.
const INPUTS: RichCardInput[] = [
  {
    id: "devices",
    flag: "--devices",
    labelKey: "ingestion.setupCard.gnmiDevicesLabel",
    default: "",
    placeholder: raw("10.0.0.1:6030,10.0.0.2:57400"),
    helpKey: "ingestion.setupCard.gnmiDevicesHelp",
  },
  {
    id: "username",
    flag: "--username",
    labelKey: "ingestion.setupCard.gnmiUsernameLabel",
    default: "",
    helpKey: "ingestion.setupCard.gnmiCredentialsHelp",
  },
  {
    id: "password",
    flag: "--password",
    labelKey: "ingestion.setupCard.gnmiPasswordLabel",
    default: "",
  },
];

const REQUIRE_DEVICES: RichCardStepVariant["requireOneOf"] = {
  ids: ["devices"],
  messageKey: "ingestion.setupCard.gnmiDevicesRequired",
};

export default function gnmiCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const codeFor = (template: string, lang = "bash", filename?: string) => ({
    lang,
    raw: applySubs(template, subs),
    masked: applySubsMasked(template, subs),
    filename,
  });
  const platforms = [
    { id: "linux", label: raw("Linux"), icon: getImageURL("images/common/linux.svg") },
    { id: "docker", label: raw("Docker"), icon: getImageURL("images/common/docker.svg") },
    {
      id: "kubernetes",
      label: raw("Kubernetes"),
      icon: getImageURL("images/common/kubernetes.svg"),
    },
  ];
  const installNotes: Record<string, I18nKey> = {
    linux: "ingestion.setupCard.gnmiLinuxInstallNote",
    docker: "ingestion.setupCard.gnmiDockerInstallNote",
    kubernetes: "ingestion.setupCard.gnmiK8sInstallNote",
  };
  const installCode: Record<string, string> = {
    linux: LINUX_INSTALL,
    docker: DOCKER_INSTALL,
    kubernetes: K8S_INSTALL,
  };
  const fileCode = (id: string) =>
    `${DEVICES_FILE}\n${installCode[id]
      .replace("{flags}", " --devices-file gnmi-devices.conf")
      .replace(/^/gm, "  ")}\nfi`;
  // Platform first, so the manual run step shares the "platform" selection.
  const installVariants: RichCardStepVariantGroup[] = platforms.map((p) => {
    const note = t(installNotes[p.id]);
    const installNote = (platform: I18nText, tlsKey: I18nKey) =>
      t("ingestion.setupCard.gnmiInstallNote", { platform, tls: t(tlsKey) });
    return {
      ...p,
      variants: [
        {
          id: `${p.id}-tls`,
          labelKey: "ingestion.setupCard.gnmiTlsVariant",
          code: codeFor(installCode[p.id]),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "ingestion.setupCard.gnmiTlsNote"),
        },
        {
          id: `${p.id}-selfsigned`,
          labelKey: "ingestion.setupCard.gnmiSelfSignedVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --insecure-skip-verify{flags}")),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "ingestion.setupCard.gnmiSelfSignedNote"),
        },
        {
          id: `${p.id}-notls`,
          labelKey: "ingestion.setupCard.gnmiNoTlsVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --no-tls{flags}")),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "ingestion.setupCard.gnmiNoTlsNote"),
        },
        {
          id: `${p.id}-file`,
          labelKey: "ingestion.setupCard.gnmiDevicesFileVariant",
          code: codeFor(fileCode(p.id)),
          note: t("ingestion.setupCard.gnmiDevicesFileNote"),
        },
      ],
    };
  });
  const runCode: Record<string, string> = {
    linux: LINUX_RUN,
    docker: DOCKER_RUN,
    kubernetes: K8S_APPLY,
  };
  const runNotes: Record<string, I18nKey> = {
    linux: "ingestion.setupCard.gnmiRunLinuxNote",
    docker: "ingestion.setupCard.gnmiRunDockerNote",
    kubernetes: "ingestion.setupCard.gnmiRunK8sNote",
  };
  const runVariants: RichCardStepVariant[] = platforms.map((p) => ({
    ...p,
    code: { lang: "bash", raw: runCode[p.id] },
    note: t(runNotes[p.id]),
  }));

  return {
    provider: {
      id: "gnmi",
      name: raw("gNMI"),
      tagline: t("ingestion.setupCard.gnmiTagline"),
      logo: getImageURL("images/ingestion/gnmi.svg"),
      tone: "#5b4bc4",
      runtime: t("ingestion.setupCard.gnmiRuntime"),
      setupTime: t("ingestion.setupCard.setupTime5Min"),
      metaBadges: [t("common.metrics"), t("ingestion.setupCard.gnmiDashboardBadge")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "install",
        mode: "auto",
        titleKey: "ingestion.setupCard.gnmiInstallTitle",
        descriptionKey: "ingestion.setupCard.gnmiInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: installVariants,
        note: t("ingestion.setupCard.gnmiManualHint"),
      },
      {
        id: "configure",
        mode: "manual",
        titleKey: "ingestion.setupCard.gnmiConfigTitle",
        descriptionKey: "ingestion.setupCard.gnmiConfigDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(MANUAL_CONFIG, "toml", "gnmi-telegraf.conf"),
        note: t("ingestion.setupCard.gnmiConfigNote"),
      },
      {
        id: "run",
        mode: "manual",
        titleKey: "ingestion.setupCard.gnmiRunTitle",
        descriptionKey: "ingestion.setupCard.gnmiRunDesc",
        chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: runVariants,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.gnmiVerifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("ingestion.setupCard.pillGnmiTraffic"),
          t("ingestion.setupCard.pillGnmiErrors"),
          t("ingestion.setupCard.pillGnmiStatus"),
        ],
        note: t("ingestion.setupCard.gnmiVerifyNote"),
        action: {
          id: "open-setup-dashboard",
          label: t("ingestion.setupCard.gnmiOpenDashboard"),
          icon: "dashboard",
          showOnDetect: true,
        },
      },
    ],
    // Every subscribed interface reports its oper-status on each sample.
    detect: {
      streamType: "metrics",
      match: "keyword",
      streamName: "gnmi_interface_oper_status",
      filter: "",
    },
    extras: {
      fixTitle: t("ingestion.setupCard.gnmiFixTitle"),
      fixBody: t("ingestion.setupCard.gnmiFixBody"),
      fixLang: "bash",
      fixSnippet: `# Linux (installed by the script)
sudo systemctl status openobserve-gnmi
sudo journalctl -u openobserve-gnmi -n 50 --no-pager

# Docker
docker logs --tail 50 openobserve-gnmi

# Kubernetes
kubectl -n openobserve-gnmi logs deploy/openobserve-gnmi --tail=50`,
      troubleshooting: [
        {
          q: t("ingestion.setupCard.gnmiTroubleMissingQ"),
          a: t("ingestion.setupCard.gnmiTroubleMissingA"),
        },
        {
          q: t("ingestion.setupCard.gnmiTroubleAuthQ"),
          a: t("ingestion.setupCard.gnmiTroubleAuthA"),
        },
        {
          q: t("ingestion.setupCard.gnmiTroubleTlsQ"),
          a: t("ingestion.setupCard.gnmiTroubleTlsA"),
        },
      ],
      uninstall: {
        labelKey: "ingestion.setupCard.gnmiUninstallLabel",
        code: { lang: "bash", raw: UNINSTALL },
      },
    },
    docUrl: "https://github.com/openobserve/agents/blob/main/gnmi/README.md",
  };
}
