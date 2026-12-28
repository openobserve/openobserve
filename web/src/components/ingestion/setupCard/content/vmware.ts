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
import { DB_SETUP_MODES, manualOnly } from "./dbInstaller";
import { AGENTS_REPO } from "./osAgent";
import { collectorInstallStep, writeConfigVariants } from "./otelShared";

export const VMWARE_SCRIPT = `${AGENTS_REPO}/vmware/install.sh`;
export const VMWARE_K8S_MANIFEST = `${AGENTS_REPO}/vmware/kubernetes.yaml`;

const DOWNLOAD = `curl -O ${VMWARE_SCRIPT}`;

const LINUX_INSTALL = `${DOWNLOAD} \\
  && chmod +x install.sh \\
  && sudo ./install.sh {url}/api/{org}/ {token}{flags}`;

const DOCKER_INSTALL = `${DOWNLOAD} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token} --docker{flags}`;

// The config holds the password, so it is generated in a private temp dir that a trap removes however the command ends.
const K8S_INSTALL = `${DOWNLOAD} \\
  && (VMWARE_CFG=$(mktemp -d) && trap 'rm -rf "$VMWARE_CFG"' EXIT \\
  && (umask 077 && bash install.sh {url}/api/{org}/ {token} --config-only{flags} > "$VMWARE_CFG/config.yaml") \\
  && kubectl create namespace openobserve-vmware --dry-run=client -o yaml | kubectl apply -f - \\
  && kubectl -n openobserve-vmware create secret generic openobserve-vmware --from-file=config.yaml="$VMWARE_CFG/config.yaml" \\
    --dry-run=client -o yaml | kubectl apply --server-side -f - \\
  && kubectl apply -f ${VMWARE_K8S_MANIFEST} \\
  && kubectl -n openobserve-vmware rollout restart deploy/openobserve-vmware)`;

export const MANUAL_CONFIG = `receivers:
  vcenter:
    endpoint: https://vcenter.example.com
    username: monitoring@vsphere.local
    password: \${env:VCENTER_PASSWORD}
    collection_interval: 60s
    tls:
      insecure_skip_verify: false
      # ca_file: /path/to/ca.pem
  # Optional: ESXi syslog over TCP, RFC 5424 with octet counting
  syslog:
    protocol: rfc5424
    enable_octet_counting: true
    tcp:
      listen_address: 0.0.0.0:1514

processors:
  # The receiver leaves the octet count in front of the raw line in the body.
  transform/syslog:
    log_statements:
      - set(log.body, log.attributes["message"]) where log.attributes["message"] != nil
      - delete_key(log.attributes, "message")

exporters:
  otlp_http/metrics:
    endpoint: {url}/api/{org}
    headers:
      Authorization: Basic {token}
  otlp_http/syslog:
    endpoint: {url}/api/{org}
    headers:
      Authorization: Basic {token}
      stream-name: vmware_syslog
    # Limited in bytes, because log lines vary in length. Batches being sent or retried count too.
    sending_queue:
      sizer: bytes
      queue_size: 33554432
      batch:
        sizer: items

service:
  pipelines:
    metrics:
      receivers: [vcenter]
      exporters: [otlp_http/metrics]
    logs:
      receivers: [syslog]
      processors: [transform/syslog]
      exporters: [otlp_http/syslog]`;

const UNIX_RUN = `printf 'vCenter password: ' && IFS= read -rs VCENTER_PASSWORD && echo && export VCENTER_PASSWORD \\
  && otelcol-contrib --config ./config.yaml`;
const WINDOWS_RUN = `$env:VCENTER_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'vCenter password')).Password
.\\otelcol-contrib.exe --config config.yaml`;

export const ESXI_SYSLOG = `esxcli system syslog config set --loghost='tcp://<collector>:1514?formatter=RFC_5424&framing=octet_counting'
esxcli network firewall ruleset set -r syslog -e true
esxcli system syslog reload`;

const UNINSTALL = `# Linux (installed by the script)
curl -O ${AGENTS_REPO}/vmware/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh

# Docker (run from the directory the installer ran in)
docker rm -f openobserve-vmware && rm -f vmware-otelcol.yaml

# Kubernetes
kubectl delete namespace openobserve-vmware`;

// Each platform reuses these same inputs, so a value typed once follows the platform toggle.
const INPUTS: RichCardInput[] = [
  {
    id: "vcenter",
    flag: "--vcenter",
    labelKey: "deviceSources.vmwareVcenterLabel",
    default: "",
    placeholder: raw("https://vcenter.example.com"),
    helpKey: "deviceSources.vmwareVcenterHelp",
  },
  {
    id: "username",
    flag: "--username",
    labelKey: "deviceSources.vmwareUsernameLabel",
    default: "",
    placeholder: raw("monitoring@vsphere.local"),
    helpKey: "deviceSources.vmwareUsernameHelp",
  },
];

export default function vmwareCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const codeFor = (template: string, lang = "bash") => ({
    lang,
    raw: applySubs(template, subs),
    masked: applySubsMasked(template, subs),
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
    linux: "deviceSources.vmwareLinuxInstallNote",
    docker: "deviceSources.vmwareDockerInstallNote",
    kubernetes: "deviceSources.vmwareK8sInstallNote",
  };
  const installCode: Record<string, string> = {
    linux: LINUX_INSTALL,
    docker: DOCKER_INSTALL,
    kubernetes: K8S_INSTALL,
  };
  const requireLogin: RichCardStepVariant["requireAll"] = {
    ids: ["vcenter", "username"],
    messageKey: "deviceSources.vmwareLoginRequired",
  };
  const installVariants: RichCardStepVariantGroup[] = platforms.map((p) => {
    const note = t(installNotes[p.id]);
    return {
      ...p,
      variants: [
        {
          id: `${p.id}-verified`,
          labelKey: "deviceSources.vmwareVerifiedVariant",
          code: codeFor(installCode[p.id]),
          inputs: INPUTS,
          requireAll: requireLogin,
          note,
        },
        {
          id: `${p.id}-selfsigned`,
          labelKey: "deviceSources.vmwareSelfSignedVariant",
          code: codeFor(installCode[p.id].replace("{flags}", " --insecure-skip-verify{flags}")),
          inputs: INPUTS,
          requireAll: requireLogin,
          note: t("deviceSources.vmwareSelfSignedInstallNote", {
            platform: note,
            tls: t("deviceSources.vmwareSelfSignedNote"),
          }),
        },
      ],
    };
  });
  const runVariants: RichCardStepVariant[] = writeConfigVariants("", subs).map((v) => ({
    ...v,
    code: {
      lang: v.id.startsWith("windows") ? "powershell" : "bash",
      raw: v.id.startsWith("windows") ? WINDOWS_RUN : UNIX_RUN,
    },
  }));

  return {
    provider: {
      id: "vmware",
      name: raw("VMware vSphere"),
      tagline: t("deviceSources.vmwareTagline"),
      logo: getImageURL("images/ingestion/vmware.svg"),
      tone: "#607078",
      runtime: t("deviceSources.vmwareRuntime"),
      setupTime: t("ingestion.setupCard.setupTime5Min"),
      metaBadges: [t("common.metrics"), t("common.logs"), t("deviceSources.vmwareDashboardBadge")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "installer",
        mode: "auto",
        titleKey: "deviceSources.vmwareInstallTitle",
        descriptionKey: "deviceSources.vmwareInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variantGroup: "platform",
        variants: installVariants,
        note: t("deviceSources.vmwareManualHint"),
      },
      manualOnly(collectorInstallStep(t)),
      {
        id: "configure",
        mode: "manual",
        titleKey: "deviceSources.vmwareConfigTitle",
        descriptionKey: "deviceSources.vmwareConfigDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        variantGroup: "os",
        variantToggle: false,
        variants: writeConfigVariants(MANUAL_CONFIG, subs),
        note: t("deviceSources.vmwareConfigNote"),
      },
      {
        id: "run",
        mode: "manual",
        titleKey: "ingestion.setupCard.runCollectorTitle",
        descriptionKey: "deviceSources.vmwareRunDesc",
        chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
        completeOn: "copy",
        variantGroup: "os",
        variantToggle: false,
        variants: runVariants,
        note: t("deviceSources.vmwareRunNote"),
      },
      {
        id: "syslog",
        titleKey: "deviceSources.vmwareSyslogTitle",
        descriptionKey: "deviceSources.vmwareSyslogDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        code: { lang: "bash", raw: ESXI_SYSLOG },
        note: t("deviceSources.vmwareSyslogNote"),
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "deviceSources.vmwareVerifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("deviceSources.pillVmwareHostCpu"),
          t("deviceSources.pillVmwareHostMemory"),
          t("deviceSources.pillVmwareVmCpu"),
          t("deviceSources.pillVmwareVmMemory"),
          t("deviceSources.pillVmwareDatastores"),
        ],
        note: t("deviceSources.vmwareVerifyNote"),
        action: {
          id: "open-setup-dashboard",
          label: t("deviceSources.vmwareOpenDashboard"),
          icon: "dashboard",
          showOnDetect: true,
        },
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "vcenter", filter: "" },
    extras: {
      fixTitle: t("deviceSources.vmwareFixTitle"),
      fixBody: t("deviceSources.vmwareFixBody"),
      fixLang: "bash",
      fixSnippet: `# Linux (installed by the script)
sudo systemctl status openobserve-vmware
sudo journalctl -u openobserve-vmware -n 50 --no-pager

# Docker
docker logs --tail 50 openobserve-vmware

# Kubernetes
kubectl -n openobserve-vmware logs deploy/openobserve-vmware --tail=50`,
      troubleshooting: [
        {
          q: t("deviceSources.vmwareTroubleAuthQ"),
          a: t("deviceSources.vmwareTroubleAuthA"),
        },
        {
          q: t("deviceSources.vmwareTroubleCertQ"),
          a: t("deviceSources.vmwareTroubleCertA"),
        },
        {
          q: t("deviceSources.vmwareTroubleSessionsQ"),
          a: t("deviceSources.vmwareTroubleSessionsA"),
        },
        {
          q: t("deviceSources.vmwareTroubleDiskQ"),
          a: t("deviceSources.vmwareTroubleDiskA"),
        },
        {
          q: t("deviceSources.vmwareTroubleSyslogQ"),
          a: t("deviceSources.vmwareTroubleSyslogA"),
        },
      ],
      uninstall: {
        labelKey: "deviceSources.vmwareUninstallLabel",
        code: { lang: "bash", raw: UNINSTALL },
      },
    },
    docUrl: "https://github.com/openobserve/agents/blob/main/vmware/README.md",
  };
}
