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

import { maskSecret } from "@/composables/useCredentialSnippet";
import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent } from "../types";
import { applySubs, applySubsMasked, shellQuote } from "../subs";
import { cicdTokenNote } from "./cicdShared";
import { DB_SETUP_MODES, manualOnly } from "./dbInstaller";
import { AGENTS_REPO } from "./osAgent";

const TERRAFORM_SCRIPT = `${AGENTS_REPO}/terraform/install.sh`;

const SECRET_NAME = "OPENOBSERVE_TOKEN";

export const RUN_COMMANDS = `set -o pipefail
terraform plan -json -out=tfplan | tee terraform-plan.jsonl &&
terraform apply -json tfplan | tee terraform-apply.jsonl`;

// The glob sends whichever files exist, so a run that stopped after the plan still ships.
const SHIP_COMMAND = `cat terraform-*.jsonl | curl --fail -sS -X POST "{url}/api/{org}/terraform/_multi" \\
  -H "Authorization: Basic {token}" \\
  --data-binary @-`;

export const GITHUB_STEP = `- name: Send Terraform output to OpenObserve
  if: always()
  shell: bash
  env:
    ${SECRET_NAME}: \${{ secrets.${SECRET_NAME} }}
  run: |
    cat terraform-*.jsonl | curl --fail -sS -X POST "{url}/api/{org}/terraform/_multi" \\
      -H "Authorization: Basic $${SECRET_NAME}" \\
      --data-binary @-`;

const WORKSTATION_INSTALL = `curl -O ${TERRAFORM_SCRIPT} \\
  && chmod +x install.sh \\
  && ./install.sh {url}/api/{org}/ {token}`;

// POSIX sh and wget only: the hashicorp/terraform image has no curl or bash.
const CI_INSTALL = `wget -qO install.sh ${TERRAFORM_SCRIPT} \\
  && sh install.sh "$OPENOBSERVE_URL" "$OPENOBSERVE_AUTH"`;

const USE_COMMANDS = `o2-terraform init \\
  && o2-terraform plan -out=tfplan \\
  && o2-terraform apply tfplan`;

const UNINSTALL = `curl -O ${AGENTS_REPO}/terraform/uninstall.sh \\
  && chmod +x uninstall.sh \\
  && ./uninstall.sh`;

const secretCommand = (token: string) => `gh secret set ${SECRET_NAME} --body ${shellQuote(token)}`;

export default function terraformCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  return {
    provider: {
      id: "terraform",
      name: raw("Terraform"),
      tagline: t("cicdSources.terraform.tagline"),
      logo: getImageURL("images/ingestion/terraform.svg"),
      tone: "#7B42BC",
      metaBadges: [t("common.logs")],
    },
    setupModes: DB_SETUP_MODES,
    steps: [
      {
        id: "quick-install",
        mode: "auto",
        titleKey: "cicdSources.terraform.quickInstallTitle",
        descriptionKey: "cicdSources.terraform.quickInstallDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variants: [
          {
            id: "workstation",
            labelKey: "cicdSources.terraform.workstationLabel",
            code: {
              lang: "bash",
              raw: applySubs(WORKSTATION_INSTALL, subs),
              masked: applySubsMasked(WORKSTATION_INSTALL, subs),
            },
            note: t("cicdSources.terraform.workstationNote"),
          },
          {
            id: "ci",
            labelKey: "cicdSources.terraform.ciLabel",
            code: { lang: "bash", raw: CI_INSTALL },
            note: t("cicdSources.terraform.ciNote", {
              url: raw(`${subs.url}/api/${subs.org}/`),
            }),
          },
        ],
        note: cicdTokenNote(t, subs),
      },
      {
        id: "use",
        mode: "auto",
        titleKey: "cicdSources.terraform.useTitle",
        descriptionKey: "cicdSources.terraform.useDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: { lang: "bash", raw: USE_COMMANDS },
        note: t("cicdSources.terraform.shipNote"),
      },
      manualOnly({
        id: "run",
        titleKey: "cicdSources.terraform.runTitle",
        descriptionKey: "cicdSources.terraform.runDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: { lang: "bash", raw: RUN_COMMANDS },
        note: cicdTokenNote(t, subs),
      }),
      manualOnly({
        id: "ship",
        titleKey: "cicdSources.terraform.shipTitle",
        descriptionKey: "cicdSources.terraform.shipDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variants: [
          {
            id: "shell",
            labelKey: "cicdSources.terraform.shellLabel",
            code: {
              lang: "bash",
              raw: applySubs(SHIP_COMMAND, subs),
              masked: applySubsMasked(SHIP_COMMAND, subs),
            },
          },
          {
            id: "github",
            label: raw("GitHub Actions"),
            code: { lang: "yaml", raw: applySubs(GITHUB_STEP, subs) },
            note: t("cicdSources.terraform.githubNote", { secret: SECRET_NAME }),
          },
        ],
        note: t("cicdSources.terraform.shipNote"),
      }),
      manualOnly({
        id: "secret",
        titleKey: "cicdSources.terraform.secretTitle",
        descriptionKey: "cicdSources.terraform.secretDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        code: {
          lang: "bash",
          raw: secretCommand(subs.token),
          masked: secretCommand(maskSecret(subs.token)),
        },
        note: t("cicdSources.terraform.secretNote"),
        collapsed: true,
        notProvenByDetect: true,
      }),
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.terraform.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        note: t("cicdSources.terraform.verifyNote"),
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "logs", streamName: "terraform", filter: "type IS NOT NULL" },
    extras: {
      troubleshooting: [
        {
          q: t("cicdSources.terraform.troubleNoDataQ"),
          a: t("cicdSources.terraform.troubleNoDataA"),
        },
        {
          q: t("cicdSources.terraform.troubleFieldsQ"),
          a: t("cicdSources.terraform.troubleFieldsA"),
        },
      ],
      uninstall: {
        labelKey: "cicdSources.terraform.uninstallLabel",
        descriptionKey: "cicdSources.terraform.uninstallDesc",
        code: { lang: "bash", raw: UNINSTALL },
        mode: "auto",
      },
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/terraform/",
  };
}
