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

# ---- gNMI: host name, then LLDP, of the same devices ----
## Own Subscribe each, so a device without the system or LLDP model keeps its other metrics.
## The alias names their errors apart; the slow redial limits their repeats.
[[inputs.gnmi]]
  alias = "system"
  addresses = ["10.0.0.1:6030", "10.0.0.2:57400"]
  username = "monitor"
  password = "change-me"
  tls_enable = true
  # tls_ca = "/etc/openobserve-gnmi/ca.pem"
  # insecure_skip_verify = true
  encoding = "proto"
  redial = "5m"

  [[inputs.gnmi.subscription]]
    name = "gnmi_device"
    origin = "openconfig"
    path = "/system/state/hostname"
    subscription_mode = "sample"
    sample_interval = "60s"

[[inputs.gnmi]]
  alias = "lldp"
  addresses = ["10.0.0.1:6030", "10.0.0.2:57400"]
  username = "monitor"
  password = "change-me"
  tls_enable = true
  # tls_ca = "/etc/openobserve-gnmi/ca.pem"
  # insecure_skip_verify = true
  encoding = "proto"
  redial = "5m"

  [[inputs.gnmi.subscription]]
    name = "gnmi_device"
    origin = "openconfig"
    path = "/lldp/state/chassis-id"
    subscription_mode = "sample"
    sample_interval = "60s"

  ## The whole neighbor container, so a neighbor's fields arrive together.
  [[inputs.gnmi.subscription]]
    name = "gnmi_lldp_neighbor"
    origin = "openconfig"
    path = "/lldp/interfaces/interface/neighbors/neighbor/state"
    subscription_mode = "sample"
    sample_interval = "60s"

## Joins host name and LLDP neighbor onto each interface metric by device (source) and port (name).
## A new neighbor id, chassis ID or port ID drops the port's old labels; other LLDP fields are ignored.
[[processors.starlark]]
  namepass = ["gnmi_interface", "gnmi_device", "gnmi_lldp_neighbor"]
  source = '''
def apply(metric):
    src = metric.tags.get("source", "")
    if metric.name == "gnmi_device":
        state.setdefault(src, {}).update({k: str(v) for k, v in metric.fields.items()})
        return None
    if metric.name == "gnmi_lldp_neighbor":
        port = src + "\\n" + metric.tags.get("name", "")
        nid = metric.tags.get("id", "")
        new = {"neighbor_" + k: str(v) for k, v in metric.fields.items()
               if k in ("system_name", "port_id", "chassis_id", "port_description")}
        nbr = state.get(port, {})
        for k in ("neighbor_chassis_id", "neighbor_port_id"):
            if k in new and k in nbr and new[k] != nbr[k]:
                nbr = {}
        if state.get(port + "\\nid") != nid:
            nbr = {}
        nbr.update(new)
        state[port] = nbr
        state[port + "\\nid"] = nid
        return None
    for key in (src, src + "\\n" + metric.tags.get("name", "")):
        for k, v in state.get(key, {}).items():
            metric.tags[k] = v
    return metric
'''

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
# Keeps the original config once, as telegraf.conf.orig
[ -e /etc/telegraf/telegraf.conf.orig ] || sudo cp /etc/telegraf/telegraf.conf /etc/telegraf/telegraf.conf.orig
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
    labelKey: "deviceSources.gnmiDevicesLabel",
    default: "",
    placeholder: raw("10.0.0.1:6030,10.0.0.2:57400"),
    helpKey: "deviceSources.gnmiDevicesHelp",
  },
  {
    id: "username",
    flag: "--username",
    labelKey: "deviceSources.gnmiUsernameLabel",
    default: "",
    helpKey: "deviceSources.gnmiCredentialsHelp",
  },
  {
    id: "password",
    flag: "--password",
    labelKey: "deviceSources.gnmiPasswordLabel",
    default: "",
  },
];

const REQUIRE_DEVICES: RichCardStepVariant["requireOneOf"] = {
  ids: ["devices"],
  messageKey: "deviceSources.gnmiDevicesRequired",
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
    linux: "deviceSources.gnmiLinuxInstallNote",
    docker: "deviceSources.gnmiDockerInstallNote",
    kubernetes: "deviceSources.gnmiK8sInstallNote",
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
      t("deviceSources.gnmiInstallNote", { platform, tls: t(tlsKey) });
    return {
      ...p,
      variants: [
        {
          id: `${p.id}-tls`,
          labelKey: "deviceSources.gnmiTlsVariant",
          code: codeFor(installCode[p.id]),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "deviceSources.gnmiTlsNote"),
        },
        {
          id: `${p.id}-selfsigned`,
          labelKey: "deviceSources.gnmiSelfSignedVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --insecure-skip-verify{flags}")),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "deviceSources.gnmiSelfSignedNote"),
        },
        {
          id: `${p.id}-notls`,
          labelKey: "deviceSources.gnmiNoTlsVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --no-tls{flags}")),
          inputs: INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: installNote(note, "deviceSources.gnmiNoTlsNote"),
        },
        {
          id: `${p.id}-file`,
          labelKey: "deviceSources.gnmiDevicesFileVariant",
          code: codeFor(fileCode(p.id)),
          note: t("deviceSources.gnmiDevicesFileNote"),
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
    linux: "deviceSources.gnmiRunLinuxNote",
    docker: "deviceSources.gnmiRunDockerNote",
    kubernetes: "deviceSources.gnmiRunK8sNote",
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
      tagline: t("deviceSources.gnmiTagline"),
      logo: getImageURL("images/ingestion/gnmi.svg"),
      tone: "#5b4bc4",
      runtime: t("deviceSources.gnmiRuntime"),
      setupTime: t("ingestion.setupCard.setupTime5Min"),
      metaBadges: [t("common.metrics"), t("deviceSources.gnmiDashboardBadge")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "install",
        mode: "auto",
        titleKey: "deviceSources.gnmiInstallTitle",
        descriptionKey: "deviceSources.gnmiInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: installVariants,
        note: t("deviceSources.gnmiManualHint"),
      },
      {
        id: "configure",
        mode: "manual",
        titleKey: "deviceSources.gnmiConfigTitle",
        descriptionKey: "deviceSources.gnmiConfigDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(MANUAL_CONFIG, "toml", "gnmi-telegraf.conf"),
        note: t("deviceSources.gnmiConfigNote"),
      },
      {
        id: "run",
        mode: "manual",
        titleKey: "deviceSources.gnmiRunTitle",
        descriptionKey: "deviceSources.gnmiRunDesc",
        chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: runVariants,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "deviceSources.gnmiVerifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("deviceSources.pillGnmiTraffic"),
          t("deviceSources.pillGnmiErrors"),
          t("deviceSources.pillGnmiStatus"),
        ],
        note: t("deviceSources.gnmiVerifyNote"),
        action: {
          id: "open-setup-dashboard",
          label: t("deviceSources.gnmiOpenDashboard"),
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
      fixTitle: t("deviceSources.gnmiFixTitle"),
      fixBody: t("deviceSources.gnmiFixBody"),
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
          q: t("deviceSources.gnmiTroubleMissingQ"),
          a: t("deviceSources.gnmiTroubleMissingA"),
        },
        {
          q: t("deviceSources.gnmiTroubleAuthQ"),
          a: t("deviceSources.gnmiTroubleAuthA"),
        },
        {
          q: t("deviceSources.gnmiTroubleTlsQ"),
          a: t("deviceSources.gnmiTroubleTlsA"),
        },
        {
          q: t("deviceSources.gnmiTroubleLabelsQ"),
          a: t("deviceSources.gnmiTroubleLabelsA"),
        },
      ],
      uninstall: {
        labelKey: "deviceSources.gnmiUninstallLabel",
        code: { lang: "bash", raw: UNINSTALL },
      },
    },
    docUrl: "https://github.com/openobserve/agents/blob/main/gnmi/README.md",
  };
}
