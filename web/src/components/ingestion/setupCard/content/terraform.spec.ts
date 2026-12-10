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

import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { gt } from "@/types/i18n";
import enUS from "@/locales/languages/en-US.json";
import terraformCard, { GITHUB_STEP, RUN_COMMANDS } from "./terraform";
import { getDataSourceCard } from "../registry";
import type { RichCardStepVariant } from "../types";

const SUBS = {
  url: "https://o2.example.com",
  org: "acme",
  token: btoa("dev@acme.io:o2oi_secret+/="),
};
const card = () => terraformCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const variant = (id: string) =>
  (step("ship").variants as RichCardStepVariant[]).find((v) => v.id === id)!;
const installVariant = (id: string) =>
  (step("quick-install").variants as RichCardStepVariant[]).find((v) => v.id === id)!;

describe("terraformCard", () => {
  it("is registered under the terraform slug", () => {
    expect(getDataSourceCard("terraform", SUBS, gt)?.provider.id).toBe("terraform");
  });

  it("offers Automatic first, then Manual", () => {
    expect(card().setupModes!.map((m) => m.id)).toEqual(["auto", "manual"]);
  });

  it("tags the script steps auto and every earlier step manual, leaving verify in both", () => {
    const modes = Object.fromEntries(card().steps.map((s) => [s.id, s.mode]));
    expect(modes).toEqual({
      "quick-install": "auto",
      use: "auto",
      run: "manual",
      ship: "manual",
      secret: "manual",
      verify: undefined,
    });
  });

  it("installs the wrapper from the agents repo, on a workstation or in the Terraform image", () => {
    const ws = installVariant("workstation").code!;
    expect(ws.raw).toBe(
      `curl -O https://raw.githubusercontent.com/openobserve/agents/main/terraform/install.sh \\\n  && chmod +x install.sh \\\n  && ./install.sh https://o2.example.com/api/acme/ ${SUBS.token}`,
    );
    expect(ws.masked).not.toContain(SUBS.token);
    expect(ws.raw).not.toMatch(/\{(url|org|token)\}/);
    const ci = installVariant("ci").code!;
    expect(ci.raw).toBe(
      `wget -qO install.sh https://raw.githubusercontent.com/openobserve/agents/main/terraform/install.sh \\\n  && sh install.sh "$OPENOBSERVE_URL" "$OPENOBSERVE_AUTH"`,
    );
    expect(ci.raw).not.toContain(SUBS.token);
    expect(installVariant("ci").note).toContain("https://o2.example.com/api/acme/");
    expect(installVariant("ci").note).toContain("no `curl`");
    expect(installVariant("ci").note).toContain("delete that file at the end of the job");
    expect(installVariant("ci").note).toContain(
      "command line while it runs, and without `curl` it is on `wget`",
    );
    expect(installVariant("ci").note).not.toContain(SUBS.token);
    expect(step("quick-install").note).toContain("ingestion token");
  });

  it("runs Terraform through o2-terraform with a saved plan", () => {
    expect(step("use").code!.raw).toBe(
      "o2-terraform init \\\n  && o2-terraform plan -out=tfplan \\\n  && o2-terraform apply tfplan",
    );
  });

  it("removes the wrapper with the agents repo uninstall script", () => {
    const u = card().extras!.uninstall!;
    expect(u.mode).toBe("auto");
    expect(u.code.raw).toContain(
      `https://raw.githubusercontent.com/openobserve/agents/main/terraform/uninstall.sh`,
    );
    expect(u.code.raw).toContain("./uninstall.sh");
  });

  it("runs Terraform, ships the files, stores the secret and ends with the check", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "quick-install",
      "use",
      "run",
      "ship",
      "secret",
      "verify",
    ]);
    expect(
      card()
        .steps.filter((s) => s.detectionAnchor)
        .map((s) => s.id),
    ).toEqual(["verify"]);
    expect(step("verify").completeOn).toBe("detect");
  });

  it("puts the ingestion-token note on the first step", () => {
    expect(step("run").note).toContain("ingestion token");
  });

  it("warns about the personal passcode when the token is not an org ingestion token", () => {
    const passcode = terraformCard({ ...SUBS, token: btoa("dev@acme.io:plainpasscode") }, gt);
    expect(passcode.steps.find((s) => s.id === "quick-install")!.note).toContain(
      "personal passcode",
    );
    expect(passcode.steps.find((s) => s.id === "run")!.note).toContain("personal passcode");
  });

  it("saves plan and apply as JSON lines, with a saved plan so apply -json is allowed", () => {
    const code = step("run").code!.raw;
    expect(code).toBe(RUN_COMMANDS);
    expect(code).toContain("set -o pipefail");
    expect(code).toContain(
      "terraform plan -json -out=tfplan | tee terraform-plan.jsonl &&\nterraform apply",
    );
    expect(code).toContain("terraform apply -json tfplan | tee terraform-apply.jsonl");
  });

  it("posts the files to the _multi endpoint, masking the token on screen", () => {
    const code = variant("shell").code;
    expect(code.raw).toContain('"https://o2.example.com/api/acme/terraform/_multi"');
    expect(code.raw).toContain("cat terraform-*.jsonl | curl --fail -sS -X POST");
    expect(code.raw).toContain(`Authorization: Basic ${SUBS.token}`);
    expect(code.raw).toContain("--data-binary @-");
    expect(code.masked).not.toContain(SUBS.token);
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
  });

  it("sends from GitHub Actions with if: always() and a secret, never the token", () => {
    const code = variant("github").code;
    const [job] = parse(code.raw);
    expect(job.if).toBe("always()");
    expect(job.shell).toBe("bash");
    expect(job.env.OPENOBSERVE_TOKEN).toBe("${{ secrets.OPENOBSERVE_TOKEN }}");
    expect(job.run).toContain("https://o2.example.com/api/acme/terraform/_multi");
    expect(job.run).toContain("Authorization: Basic $OPENOBSERVE_TOKEN");
    expect(code.raw).not.toContain(SUBS.token);
    expect(GITHUB_STEP).toContain("{url}/api/{org}/terraform/_multi");
  });

  it("stores the token as a repository secret, quoted and masked on screen", () => {
    const code = step("secret").code!;
    expect(code.raw).toBe(`gh secret set OPENOBSERVE_TOKEN --body '${SUBS.token}'`);
    expect(code.masked).not.toContain(SUBS.token);
    expect(step("secret").collapsed).toBe(true);
  });

  it("checks the terraform logs stream and says what it leaves out", () => {
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "terraform",
      filter: "type IS NOT NULL",
    });
    const desc = gt(step("verify").descriptionKey!);
    expect(desc).toContain("`terraform` logs stream");
    expect(desc).toContain("does not check runs on HCP Terraform");
    expect(step("verify").note).toContain("apply_errored");
  });

  it("states the scope and what the events contain", () => {
    const run = gt(step("run").descriptionKey!);
    for (const word of ["HCP Terraform", "Terraform Enterprise", "cloud"])
      expect(run).toContain(word);
    const note = step("ship").note!;
    for (const word of ["diagnostics", "attribute values", "Sensitive outputs"])
      expect(note).toContain(word);
  });

  it("writes the Terraform field names with their @ intact", () => {
    expect(gt("cicdSources.terraform.troubleFieldsA")).toContain("`@level`");
    expect(gt("cicdSources.terraform.troubleFieldsA")).toContain("`@timestamp` into `_timestamp`");
  });

  it("resolves every locale key the card uses", () => {
    for (const k of Object.keys(enUS.cicdSources.terraform))
      expect(gt(`cicdSources.terraform.${k}`)).not.toContain("cicdSources.");
  });
});
