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

import { raw, type I18nKey, type TranslateFn } from "@/types/i18n";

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

export const SNMP_SCRIPT = `${AGENTS_REPO}/snmp/install.sh`;
export const SNMP_K8S_MANIFEST = `${AGENTS_REPO}/snmp/kubernetes.yaml`;
export const TELEGRAF_IMAGE = "telegraf:1.40.4";

// Pulling and a throwaway --test run before the old container goes keep it running if either
// fails; --user lets the container read a telegraf.conf only its owner can read.
const DOCKER_RUN = `docker pull ${TELEGRAF_IMAGE} \\
  && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/snmp-telegraf.conf:/etc/telegraf/telegraf.conf:ro" \\
    ${TELEGRAF_IMAGE} telegraf --config /etc/telegraf/telegraf.conf --test >/dev/null \\
  && (docker rm -f openobserve-snmp >/dev/null 2>&1 || true) \\
  && docker run -d --name openobserve-snmp --restart unless-stopped --user "$(id -u):$(id -g)" \\
    -p 162:162/udp -v "$PWD/snmp-telegraf.conf:/etc/telegraf/telegraf.conf:ro" ${TELEGRAF_IMAGE}`;

// apply, not create, so re-running with a new device list updates in place.
const K8S_APPLY = `kubectl create namespace openobserve-snmp --dry-run=client -o yaml | kubectl apply -f - \\
  && kubectl -n openobserve-snmp create secret generic openobserve-snmp --from-file=telegraf.conf=snmp-telegraf.conf \\
    --dry-run=client -o yaml | kubectl apply --server-side -f - \\
  && kubectl apply -f ${SNMP_K8S_MANIFEST} \\
  && kubectl -n openobserve-snmp rollout restart deploy/openobserve-snmp`;

const LINUX_INSTALL = `curl -O ${SNMP_SCRIPT} \\
  && chmod +x install.sh \\
  && sudo ./install.sh {url}/api/{org}/ {token}{flags}`;

const DOWNLOAD = `curl -O ${SNMP_SCRIPT}`;
const GENERATE = `(umask 077 && rm -f snmp-telegraf.conf.new && bash install.sh {url}/api/{org}/ {token} --config-only{flags} > snmp-telegraf.conf.new) \\
  && mv snmp-telegraf.conf.new snmp-telegraf.conf`;

const DOCKER_INSTALL = `${DOWNLOAD} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token} --docker{flags}`;
// The secret holds the config, so the chain removes the local copy that carries the token.
const K8S_INSTALL = `${DOWNLOAD} \\
  && ${GENERATE} \\
  && ${K8S_APPLY} \\
  && rm snmp-telegraf.conf`;

const POLL_BODY = `  agent_host_tag = "agent_host"
  timeout = "5s"
  retries = 1

  [[inputs.snmp.field]]
    name = "sysName"
    oid = ".1.3.6.1.2.1.1.5.0"
    is_tag = true
  [[inputs.snmp.field]]
    name = "uptime"
    oid = ".1.3.6.1.2.1.1.3.0"

  [[inputs.snmp.table]]
    name = "interface"
    ## No table oid: only these fields, even on hosts that have MIB files installed.
    inherit_tags = ["sysName"]
    [[inputs.snmp.table.field]]
      name = "ifName"
      oid = ".1.3.6.1.2.1.31.1.1.1.1"
      is_tag = true
    [[inputs.snmp.table.field]]
      name = "ifHCInOctets"
      oid = ".1.3.6.1.2.1.31.1.1.1.6"
    [[inputs.snmp.table.field]]
      name = "ifHCOutOctets"
      oid = ".1.3.6.1.2.1.31.1.1.1.10"
    [[inputs.snmp.table.field]]
      name = "ifHighSpeed"
      oid = ".1.3.6.1.2.1.31.1.1.1.15"
    [[inputs.snmp.table.field]]
      name = "ifOperStatus"
      oid = ".1.3.6.1.2.1.2.2.1.8"
    [[inputs.snmp.table.field]]
      name = "ifAdminStatus"
      oid = ".1.3.6.1.2.1.2.2.1.7"
    [[inputs.snmp.table.field]]
      name = "ifInErrors"
      oid = ".1.3.6.1.2.1.2.2.1.14"
    [[inputs.snmp.table.field]]
      name = "ifOutErrors"
      oid = ".1.3.6.1.2.1.2.2.1.20"`;

const V3_BLOCK = `[[inputs.snmp]]
  agents = ["udp://10.0.1.1:161"]
  version = 3
  sec_name = "monitor"
  sec_level = "authPriv"
  auth_protocol = "SHA"
  auth_password = "auth-secret"
  priv_protocol = "AES"
  priv_password = "priv-secret"
${POLL_BODY}`;

const commentOut = (block: string) =>
  block
    .split("\n")
    .map((line) => (line ? `# ${line}` : "#"))
    .join("\n");

export const MANUAL_CONFIG = `[agent]
  interval = "60s"
  flush_interval = "10s"
  omit_hostname = true
  ## Numeric OIDs + gosmi: no MIB files and no net-snmp tools needed on the host.
  snmp_translator = "gosmi"

# ---- SNMP v2c: every device that shares this community ----
[[inputs.snmp]]
  agents = ["udp://10.0.0.1:161", "udp://10.0.0.2:161"]
  version = 2
  community = "public"
${POLL_BODY}

# ---- SNMP v3 (authPriv): uncomment for devices with their own user ----
${commentOut(V3_BLOCK)}

# ---- SNMP traps ----
[[inputs.snmp_trap]]
  service_address = "udp://:162"
  tagexclude = ["community"]

# ---- Metrics -> OpenObserve Prometheus remote write ----
[[outputs.http]]
  namepass = ["snmp", "interface"]
  url = "{url}/api/{org}/prometheus/api/v1/write"
  data_format = "prometheusremotewrite"
  [outputs.http.headers]
    Content-Type = "application/x-protobuf"
    Content-Encoding = "snappy"
    X-Prometheus-Remote-Write-Version = "0.1.0"
    Authorization = "Basic {token}"

# ---- Traps -> OpenObserve logs stream ----
[[outputs.http]]
  namepass = ["snmp_trap"]
  url = "{url}/api/{org}/snmp_traps/_json"
  data_format = "json"
  use_batch_format = false
  ## One fixed set of columns per trap; the varbinds go into one JSON string.
  json_transformation = '''
    {
      "trap_oid": tags.oid,
      "trap_name": tags.name,
      "mib": tags.mib,
      "source": tags.source,
      "version": tags.version,
      "varbinds": $string(fields)
    }
  '''
  [outputs.http.headers]
    Content-Type = "application/json"
    Authorization = "Basic {token}"`;

const LINUX_RUN = `# Install Telegraf first: https://docs.influxdata.com/telegraf/v1/install/
sudo install -m 640 -g telegraf snmp-telegraf.conf /etc/telegraf/telegraf.conf
# Port 162 is privileged; let the telegraf user bind it for traps
sudo mkdir -p /etc/systemd/system/telegraf.service.d
printf '[Service]\\nAmbientCapabilities=CAP_NET_BIND_SERVICE\\n' \\
  | sudo tee /etc/systemd/system/telegraf.service.d/snmp-traps.conf
sudo systemctl daemon-reload
sudo systemctl restart telegraf
sudo systemctl status telegraf`;

// Quoted heredoc keeps a `$` in a password literal; the guard keeps a re-run from overwriting edits.
export const DEVICES_FILE = `if [ ! -f snmp-devices.conf ]; then
  (umask 077 && cat > snmp-devices.conf <<'EOF'
[profile default]
version = 2c
community = public

[profile core-v3]
version = 3
user = monitor
auth_pass = change-me-auth
priv_pass = change-me-priv
# optional: auth_protocol = SHA|SHA256|SHA512|MD5, priv_protocol = AES|AES256|DES

[devices]
10.0.0.1
10.0.0.2:1161
10.0.1.0/28            core-v3
[2001:db8::1]          core-v3
EOF
  ) && echo "Created snmp-devices.conf. Add your devices and credentials, then run this command again."
else`;

const UNINSTALL = `# Linux (installed by the script)
curl -O ${AGENTS_REPO}/snmp/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh

# Docker
docker rm -f openobserve-snmp

# Kubernetes
kubectl delete namespace openobserve-snmp`;

// Each platform reuses these same inputs, so a value typed once follows the platform toggle.
const DEVICES: RichCardInput = {
  id: "devices",
  flag: "--devices",
  labelKey: "ingestion.setupCard.snmpDevicesLabel",
  default: "",
  placeholder: raw("10.0.0.1,10.0.0.2"),
  helpKey: "ingestion.setupCard.snmpDevicesHelp",
};

const V2C_INPUTS: RichCardInput[] = [
  DEVICES,
  {
    id: "community",
    flag: "--community",
    labelKey: "ingestion.setupCard.snmpCommunityLabel",
    default: "",
    placeholder: raw("public"),
    helpKey: "ingestion.setupCard.snmpCommunityHelp",
  },
];

const V3_INPUTS: RichCardInput[] = [
  DEVICES,
  {
    id: "v3User",
    flag: "--v3-user",
    labelKey: "ingestion.setupCard.snmpV3UserLabel",
    default: "",
    helpKey: "ingestion.setupCard.snmpV3UserHelp",
  },
  {
    id: "v3AuthPass",
    flag: "--v3-auth-pass",
    labelKey: "ingestion.setupCard.snmpV3AuthPassLabel",
    default: "",
    helpKey: "ingestion.setupCard.snmpV3PassHelp",
  },
  {
    id: "v3PrivPass",
    flag: "--v3-priv-pass",
    labelKey: "ingestion.setupCard.snmpV3PrivPassLabel",
    default: "",
    helpKey: "ingestion.setupCard.snmpV3PassHelp",
  },
];

const REQUIRE_DEVICES: RichCardStepVariant["requireOneOf"] = {
  ids: ["devices"],
  messageKey: "ingestion.setupCard.snmpDevicesRequired",
};

export default function snmpCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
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
    linux: "ingestion.setupCard.snmpLinuxInstallNote",
    docker: "ingestion.setupCard.snmpDockerInstallNote",
    kubernetes: "ingestion.setupCard.snmpK8sInstallNote",
  };
  // The script sets no v3 trap security, so v3 users learn traps still arrive as v1/v2c.
  const installNotesV3: Record<string, I18nKey> = {
    linux: "ingestion.setupCard.snmpLinuxInstallNoteV3",
    docker: "ingestion.setupCard.snmpDockerInstallNoteV3",
    kubernetes: "ingestion.setupCard.snmpK8sInstallNoteV3",
  };
  const installCode: Record<string, string> = {
    linux: LINUX_INSTALL,
    docker: DOCKER_INSTALL,
    kubernetes: K8S_INSTALL,
  };
  const fileCode = (id: string) =>
    `${DEVICES_FILE}\n${installCode[id]
      .replace("{flags}", " --devices-file snmp-devices.conf")
      .replace(/^/gm, "  ")}\nfi`;
  // Platform first, so the manual run step shares the "platform" selection.
  const installVariants: RichCardStepVariantGroup[] = platforms.map((p) => {
    const note = t(installNotes[p.id]);
    const noteV3 = t(installNotesV3[p.id]);
    return {
      ...p,
      variants: [
        {
          id: `${p.id}-v2c`,
          label: raw("SNMP v2c"),
          code: codeFor(installCode[p.id]),
          inputs: V2C_INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note,
        },
        {
          id: `${p.id}-v3`,
          label: raw("SNMP v3"),
          code: codeFor(installCode[p.id].replace("{flags}", " --snmp-version 3{flags}")),
          inputs: V3_INPUTS,
          requireOneOf: REQUIRE_DEVICES,
          note: noteV3,
        },
        {
          id: `${p.id}-file`,
          labelKey: "ingestion.setupCard.snmpDevicesFileVariant",
          code: codeFor(fileCode(p.id)),
          note: t("ingestion.setupCard.snmpDevicesFileNote"),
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
    linux: "ingestion.setupCard.snmpRunLinuxNote",
    docker: "ingestion.setupCard.snmpDockerNatNote",
    kubernetes: "ingestion.setupCard.snmpK8sNatNote",
  };
  const runVariants: RichCardStepVariant[] = platforms.map((p) => ({
    ...p,
    code: { lang: "bash", raw: runCode[p.id] },
    note: t(runNotes[p.id]),
  }));

  return {
    provider: {
      id: "snmp",
      name: raw("SNMP"),
      tagline: t("ingestion.setupCard.snmpTagline"),
      logo: getImageURL("images/ingestion/snmp.svg"),
      tone: "#0e6f9c",
      runtime: t("ingestion.setupCard.snmpRuntime"),
      setupTime: t("ingestion.setupCard.setupTime5Min"),
      metaBadges: [
        t("common.metrics"),
        t("common.logs"),
        t("ingestion.setupCard.snmpDashboardBadge"),
      ],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "install",
        mode: "auto",
        titleKey: "ingestion.setupCard.snmpInstallTitle",
        descriptionKey: "ingestion.setupCard.snmpInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: installVariants,
        note: t("ingestion.setupCard.snmpManualHint"),
      },
      {
        id: "configure",
        mode: "manual",
        titleKey: "ingestion.setupCard.snmpConfigTitle",
        descriptionKey: "ingestion.setupCard.snmpConfigDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(MANUAL_CONFIG, "toml", "snmp-telegraf.conf"),
        note: t("ingestion.setupCard.snmpConfigNote"),
      },
      {
        id: "run",
        mode: "manual",
        titleKey: "ingestion.setupCard.snmpRunTitle",
        descriptionKey: "ingestion.setupCard.snmpRunDesc",
        chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: runVariants,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.snmpVerifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("ingestion.setupCard.pillSnmpUptime"),
          t("ingestion.setupCard.pillSnmpTraffic"),
          t("ingestion.setupCard.pillSnmpErrors"),
          t("ingestion.setupCard.pillSnmpStatus"),
          t("ingestion.setupCard.pillSnmpTraps"),
        ],
        note: t("ingestion.setupCard.snmpVerifyNote"),
        action: {
          id: "open-setup-dashboard",
          label: t("ingestion.setupCard.snmpOpenDashboard"),
          icon: "dashboard",
          showOnDetect: true,
        },
      },
    ],
    // Every polled device reports sysUpTime; traps are optional, so they never gate detection.
    detect: { streamType: "metrics", match: "keyword", streamName: "snmp_uptime", filter: "" },
    extras: {
      fixTitle: t("ingestion.setupCard.snmpFixTitle"),
      fixBody: t("ingestion.setupCard.snmpFixBody"),
      fixLang: "bash",
      fixSnippet: `# Linux (installed by the script)
sudo systemctl status openobserve-snmp
sudo journalctl -u openobserve-snmp -n 50 --no-pager

# Docker
docker logs --tail 50 openobserve-snmp

# Kubernetes
kubectl -n openobserve-snmp logs deploy/openobserve-snmp --tail=50`,
      troubleshooting: [
        {
          q: t("ingestion.setupCard.snmpTroubleTimeoutQ"),
          a: t("ingestion.setupCard.snmpTroubleTimeoutA"),
        },
        {
          q: t("ingestion.setupCard.snmpTroubleAuthQ"),
          a: t("ingestion.setupCard.snmpTroubleAuthA"),
        },
        {
          q: t("ingestion.setupCard.snmpTroubleTrapsQ"),
          a: t("ingestion.setupCard.snmpTroubleTrapsA"),
        },
      ],
      uninstall: {
        labelKey: "ingestion.setupCard.snmpUninstallLabel",
        code: { lang: "bash", raw: UNINSTALL },
      },
    },
    docUrl: "https://github.com/openobserve/agents/blob/main/snmp/README.md",
  };
}
