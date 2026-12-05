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
import { TELEGRAF_IMAGE } from "./snmp";

export const REDFISH_SCRIPT = `${AGENTS_REPO}/redfish/install.sh`;
export const REDFISH_K8S_MANIFEST = `${AGENTS_REPO}/redfish/kubernetes.yaml`;

// Pulling and a throwaway --test run before the old container goes keep it running if either
// fails; --user lets the container read a telegraf.conf only its owner can read.
const DOCKER_RUN = `docker pull ${TELEGRAF_IMAGE} \\
  && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/redfish-telegraf.conf:/etc/telegraf/telegraf.conf:ro" \\
    ${TELEGRAF_IMAGE} telegraf --config /etc/telegraf/telegraf.conf --test >/dev/null \\
  && (docker rm -f openobserve-redfish >/dev/null 2>&1 || true) \\
  && docker run -d --name openobserve-redfish --restart unless-stopped --user "$(id -u):$(id -g)" \\
    -v "$PWD/redfish-telegraf.conf:/etc/telegraf/telegraf.conf:ro" ${TELEGRAF_IMAGE}`;

// apply, not create, so re-running with a new device list updates in place.
const K8S_APPLY = `kubectl create namespace openobserve-redfish --dry-run=client -o yaml | kubectl apply -f - \\
  && kubectl -n openobserve-redfish create secret generic openobserve-redfish --from-file=telegraf.conf=redfish-telegraf.conf \\
    --dry-run=client -o yaml | kubectl apply --server-side -f - \\
  && kubectl apply -f ${REDFISH_K8S_MANIFEST} \\
  && kubectl -n openobserve-redfish rollout restart deploy/openobserve-redfish`;

const LINUX_INSTALL = `curl -O ${REDFISH_SCRIPT} \\
  && chmod +x install.sh \\
  && sudo ./install.sh {url}/api/{org}/ {token}{flags}`;

const DOWNLOAD = `curl -O ${REDFISH_SCRIPT}`;
const GENERATE = `(umask 077 && rm -f redfish-telegraf.conf.new && bash install.sh {url}/api/{org}/ {token} --config-only{flags} > redfish-telegraf.conf.new) \\
  && mv redfish-telegraf.conf.new redfish-telegraf.conf`;

const DOCKER_INSTALL = `${DOWNLOAD} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token} --docker{flags}`;
// The secret holds the config, so the chain removes the local copy that carries the token.
const K8S_INSTALL = `${DOWNLOAD} \\
  && ${GENERATE} \\
  && ${K8S_APPLY} \\
  && rm redfish-telegraf.conf`;

const MANUAL_BODY = `  timeout = "10s"
  ## BMCs usually have self-signed certificates; this skips verifying them.
  insecure_skip_verify = true`;

export const MANUAL_CONFIG = `[agent]
  interval = "60s"
  flush_interval = "10s"
  omit_hostname = true

# ---- One block per BMC; computer_system_id is the id in its /redfish/v1/Systems/ path ----
[[inputs.redfish]]
  address = "https://10.0.0.11"
  username = "monitor"
  password = "change-me"
  computer_system_id = "System.Embedded.1"
${MANUAL_BODY}

[[inputs.redfish]]
  address = "https://10.0.0.12:8443"
  username = "monitor"
  password = "change-me"
  computer_system_id = "1"
${MANUAL_BODY}

# ---- Metrics -> OpenObserve Prometheus remote write ----
[[outputs.http]]
  namepass = ["redfish_*"]
  url = "{url}/api/{org}/prometheus/api/v1/write"
  data_format = "prometheusremotewrite"
  [outputs.http.headers]
    Content-Type = "application/x-protobuf"
    Content-Encoding = "snappy"
    X-Prometheus-Remote-Write-Version = "0.1.0"
    Authorization = "Basic {token}"`;

const LINUX_RUN = `# Install Telegraf first: https://docs.influxdata.com/telegraf/v1/install/
sudo install -m 640 -g telegraf redfish-telegraf.conf /etc/telegraf/telegraf.conf
sudo systemctl restart telegraf
sudo systemctl status telegraf`;

// Quoted heredoc keeps a `$` in a password literal; the guard keeps a re-run from overwriting edits.
export const DEVICES_FILE = `if [ ! -f redfish-devices.conf ]; then
  (umask 077 && cat > redfish-devices.conf <<'EOF'
[profile default]
username = monitor
password = change-me
system_id = System.Embedded.1
# BMCs usually have self-signed certificates; this skips verifying them
insecure_skip_verify = true

[profile other-model]
username = monitor
password = change-me
system_id = 1
insecure_skip_verify = true

[devices]
10.0.0.11
10.0.0.12:8443
10.0.1.21              other-model
[2001:db8::1]          other-model
EOF
  ) && echo "Created redfish-devices.conf. Add your BMCs and logins, then run this command again."
else`;

const UNINSTALL = `# Linux (installed by the script)
curl -O ${AGENTS_REPO}/redfish/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh

# Docker
docker rm -f openobserve-redfish

# Kubernetes
kubectl delete namespace openobserve-redfish`;

// Each platform reuses these same inputs, so a value typed once follows the platform toggle.
const INPUTS: RichCardInput[] = [
  {
    id: "devices",
    flag: "--devices",
    labelKey: "ingestion.setupCard.redfishDevicesLabel",
    default: "",
    placeholder: raw("10.0.0.11,10.0.0.12"),
    helpKey: "ingestion.setupCard.redfishDevicesHelp",
  },
  {
    id: "username",
    flag: "--username",
    labelKey: "ingestion.setupCard.redfishUsernameLabel",
    default: "",
    helpKey: "ingestion.setupCard.redfishUsernameHelp",
  },
  {
    id: "password",
    flag: "--password",
    labelKey: "ingestion.setupCard.redfishPasswordLabel",
    default: "",
    helpKey: "ingestion.setupCard.redfishPasswordHelp",
  },
  {
    id: "systemId",
    flag: "--system-id",
    labelKey: "ingestion.setupCard.redfishSystemIdLabel",
    default: "",
    placeholder: raw("System.Embedded.1"),
    helpKey: "ingestion.setupCard.redfishSystemIdHelp",
  },
];

export default function redfishCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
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
    linux: "ingestion.setupCard.redfishLinuxInstallNote",
    docker: "ingestion.setupCard.redfishDockerInstallNote",
    kubernetes: "ingestion.setupCard.redfishK8sInstallNote",
  };
  const installCode: Record<string, string> = {
    linux: LINUX_INSTALL,
    docker: DOCKER_INSTALL,
    kubernetes: K8S_INSTALL,
  };
  const fileCode = (id: string) =>
    `${DEVICES_FILE}\n${installCode[id]
      .replace("{flags}", " --devices-file redfish-devices.conf")
      .replace(/^/gm, "  ")}\nfi`;
  const requireDevices: RichCardStepVariant["requireOneOf"] = {
    ids: ["devices"],
    messageKey: "ingestion.setupCard.redfishDevicesRequired",
  };
  // Platform first, so the manual run step shares the "platform" selection.
  const installVariants: RichCardStepVariantGroup[] = platforms.map((p) => {
    const note = t(installNotes[p.id]);
    return {
      ...p,
      variants: [
        {
          id: `${p.id}-verified`,
          labelKey: "ingestion.setupCard.redfishVerifiedVariant",
          code: codeFor(installCode[p.id]),
          inputs: INPUTS,
          requireOneOf: requireDevices,
          note,
        },
        {
          id: `${p.id}-selfsigned`,
          labelKey: "ingestion.setupCard.redfishSelfSignedVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --insecure-skip-verify{flags}")),
          inputs: INPUTS,
          requireOneOf: requireDevices,
          note: raw(`${note} ${t("ingestion.setupCard.redfishSelfSignedNote")}`),
        },
        {
          id: `${p.id}-file`,
          labelKey: "ingestion.setupCard.redfishDevicesFileVariant",
          code: codeFor(fileCode(p.id)),
          note: t("ingestion.setupCard.redfishDevicesFileNote"),
        },
      ],
    };
  });
  const runCode: Record<string, string> = {
    linux: LINUX_RUN,
    docker: DOCKER_RUN,
    kubernetes: K8S_APPLY,
  };
  const runVariants: RichCardStepVariant[] = platforms.map((p) => ({
    ...p,
    code: { lang: "bash", raw: runCode[p.id] },
    note: p.id === "linux" ? t("ingestion.setupCard.redfishRunLinuxNote") : undefined,
  }));

  return {
    provider: {
      id: "redfish",
      name: raw("Redfish"),
      tagline: t("ingestion.setupCard.redfishTagline"),
      logo: getImageURL("images/ingestion/redfish.svg"),
      tone: "#b4530f",
      runtime: t("ingestion.setupCard.redfishRuntime"),
      setupTime: t("ingestion.setupCard.setupTime5Min"),
      metaBadges: [t("common.metrics"), t("ingestion.setupCard.redfishDashboardBadge")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "install",
        mode: "auto",
        titleKey: "ingestion.setupCard.redfishInstallTitle",
        descriptionKey: "ingestion.setupCard.redfishInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: installVariants,
        note: t("ingestion.setupCard.redfishManualHint"),
      },
      {
        id: "configure",
        mode: "manual",
        titleKey: "ingestion.setupCard.redfishConfigTitle",
        descriptionKey: "ingestion.setupCard.redfishConfigDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(MANUAL_CONFIG, "toml", "redfish-telegraf.conf"),
        note: t("ingestion.setupCard.redfishConfigNote"),
      },
      {
        id: "run",
        mode: "manual",
        titleKey: "ingestion.setupCard.redfishRunTitle",
        descriptionKey: "ingestion.setupCard.redfishRunDesc",
        chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: runVariants,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.redfishVerifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("ingestion.setupCard.pillRedfishTemperatures"),
          t("ingestion.setupCard.pillRedfishFans"),
          t("ingestion.setupCard.pillRedfishPower"),
          t("ingestion.setupCard.pillRedfishHealth"),
        ],
        note: t("ingestion.setupCard.redfishVerifyNote"),
        action: {
          id: "open-setup-dashboard",
          label: t("ingestion.setupCard.redfishOpenDashboard"),
          icon: "dashboard",
          showOnDetect: true,
        },
      },
    ],
    // Every BMC reports temperature sensors, so this metric is the first to arrive.
    detect: {
      streamType: "metrics",
      match: "keyword",
      streamName: "redfish_thermal_temperatures_reading_celsius",
      filter: "",
    },
    extras: {
      fixTitle: t("ingestion.setupCard.redfishFixTitle"),
      fixBody: t("ingestion.setupCard.redfishFixBody"),
      fixLang: "bash",
      fixSnippet: `# Linux (installed by the script)
sudo systemctl status openobserve-redfish
sudo journalctl -u openobserve-redfish -n 50 --no-pager

# Docker
docker logs --tail 50 openobserve-redfish

# Kubernetes
kubectl -n openobserve-redfish logs deploy/openobserve-redfish --tail=50`,
      troubleshooting: [
        {
          q: t("ingestion.setupCard.redfishTroubleAuthQ"),
          a: t("ingestion.setupCard.redfishTroubleAuthA"),
        },
        {
          q: t("ingestion.setupCard.redfishTroubleSystemQ"),
          a: t("ingestion.setupCard.redfishTroubleSystemA"),
        },
        {
          q: t("ingestion.setupCard.redfishTroubleCertQ"),
          a: t("ingestion.setupCard.redfishTroubleCertA"),
        },
        {
          q: t("ingestion.setupCard.redfishTroubleTimeoutQ"),
          a: t("ingestion.setupCard.redfishTroubleTimeoutA"),
        },
      ],
      uninstall: {
        labelKey: "ingestion.setupCard.redfishUninstallLabel",
        code: { lang: "bash", raw: UNINSTALL },
      },
    },
    docUrl: "https://github.com/openobserve/agents/blob/main/redfish/README.md",
  };
}
