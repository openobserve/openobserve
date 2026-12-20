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

import { raw, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent } from "../types";
import { applySubs, applySubsMasked } from "../subs";
import { cicdTokenNote } from "./cicdShared";
import { DB_SETUP_MODES, manualOnly } from "./dbInstaller";
import { AGENTS_REPO } from "./osAgent";

const ANSIBLE_SCRIPT = `${AGENTS_REPO}/ansible/install.sh`;

const AUTO_INSTALL = `curl -O ${ANSIBLE_SCRIPT} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token}`;

const LOAD_ENV = ". ~/.config/openobserve/ansible.env";

const UNINSTALL = `curl -O ${AGENTS_REPO}/ansible/uninstall.sh \\
  && chmod +x uninstall.sh \\
  && ./uninstall.sh`;

const INSTALL = `pip install opentelemetry-api opentelemetry-sdk opentelemetry-exporter-otlp
ansible-galaxy collection install community.general`;

const ANSIBLE_CFG = `[defaults]
callbacks_enabled = community.general.opentelemetry

[callback_opentelemetry]
otel_service_name = ansible
otel_exporter_otlp_traces_protocol = http/protobuf`;

// Headers cannot go in ansible.cfg. The header value is W3C Baggage, so the space after Basic is %20.
const ENVIRONMENT = `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="{url}/api/{org}/v1/traces"
export OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Basic%20{token},stream-name=ansible"`;

export default function ansibleCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  return {
    provider: {
      id: "ansible",
      name: raw("Ansible"),
      tagline: t("cicdSources.ansible.tagline"),
      logo: getImageURL("images/ingestion/ansible.svg"),
      tone: "#EE0000",
      metaBadges: [t("common.traces")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "quick-install",
        mode: "auto",
        titleKey: "cicdSources.ansible.quickInstallTitle",
        descriptionKey: "cicdSources.ansible.quickInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: {
          lang: "bash",
          raw: applySubs(AUTO_INSTALL, subs),
          masked: applySubsMasked(AUTO_INSTALL, subs),
        },
        note: raw(`${cicdTokenNote(t, subs)} ${t("cicdSources.ansible.quickInstallNote")}`),
      },
      {
        id: "load-env",
        mode: "auto",
        titleKey: "cicdSources.ansible.loadEnvTitle",
        descriptionKey: "cicdSources.ansible.loadEnvDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: { lang: "bash", raw: LOAD_ENV },
      },
      manualOnly({
        id: "install",
        titleKey: "cicdSources.ansible.installTitle",
        descriptionKey: "cicdSources.ansible.installDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: { lang: "bash", raw: INSTALL },
        note: cicdTokenNote(t, subs),
      }),
      manualOnly({
        id: "configure",
        titleKey: "cicdSources.ansible.configureTitle",
        descriptionKey: "cicdSources.ansible.configureDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: { lang: "ini", raw: ANSIBLE_CFG, filename: "ansible.cfg" },
        note: t("cicdSources.ansible.configureNote"),
      }),
      manualOnly({
        id: "environment",
        titleKey: "cicdSources.ansible.environmentTitle",
        descriptionKey: "cicdSources.ansible.environmentDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: {
          lang: "bash",
          raw: applySubs(ENVIRONMENT, subs),
          masked: applySubsMasked(ENVIRONMENT, subs),
        },
        note: t("cicdSources.ansible.environmentNote"),
      }),
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.ansible.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          raw("ansible_task_module"),
          raw("ansible_task_host_name"),
          raw("ansible_task_host_status"),
        ],
        note: t("cicdSources.ansible.verifyNote"),
      },
    ],
    detect: { streamType: "traces", streamName: "ansible", filter: "trace_id IS NOT NULL" },
    extras: {
      fixTitle: t("cicdSources.ansible.fixTitle"),
      fixBody: t("cicdSources.ansible.fixBody"),
      fixLang: "bash",
      fixSnippet: `ansible-galaxy collection list community.general
ansible-config dump --only-changed`,
      troubleshooting: [
        {
          q: t("cicdSources.ansible.troubleNoTracesQ"),
          a: t("cicdSources.ansible.troubleNoTracesA"),
        },
        {
          q: t("cicdSources.ansible.troubleCfgQ"),
          a: t("cicdSources.ansible.troubleCfgA"),
        },
        {
          q: t("cicdSources.ansible.troubleAuthQ"),
          a: t("cicdSources.ansible.troubleAuthA"),
        },
      ],
      uninstall: {
        labelKey: "cicdSources.ansible.uninstallLabel",
        descriptionKey: "cicdSources.ansible.uninstallDesc",
        code: { lang: "bash", raw: UNINSTALL },
        mode: "auto",
      },
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/ansible/",
  };
}
