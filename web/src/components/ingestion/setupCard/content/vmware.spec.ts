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
import { gt } from "@/types/i18n";
import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import vmwareCard, {
  ESXI_SYSLOG,
  MANUAL_CONFIG,
  VMWARE_K8S_MANIFEST,
  VMWARE_SCRIPT,
} from "./vmware";
import { COLLECTOR_VERSION } from "./otelShared";
import { getDataSourceCard } from "../registry";
import { shellQuote } from "../subs";
import type { RichCardStepVariant, RichCardStepVariantGroup } from "../types";
import {
  SETUP_DASHBOARD_BY_SLUG,
  VMWARE_VSPHERE_DASHBOARD,
} from "@/composables/useSetupDashboardImport";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "acme-ingest-token-0001" };
const card = () => vmwareCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const leaf = (platform: string, kind: "verified" | "selfsigned") =>
  (
    step("installer").variants!.find((v) => v.id === platform) as RichCardStepVariantGroup
  ).variants.find((v) => v.id === `${platform}-${kind}`)!;
/** Expands `{flags}` as the renderer does: ` <flag> '<value>'` per non-blank input, in order. */
const fill = (variant: RichCardStepVariant, values: Record<string, string>) =>
  variant.code.raw.replaceAll("{flags}", () =>
    (variant.inputs ?? [])
      .map((i) => {
        const v = (values[i.id] ?? i.default).trim();
        return i.flag && v ? ` ${i.flag} ${shellQuote(v)}` : "";
      })
      .join(""),
  );

const URL_TOKEN = "https://o2.example.com/api/acme/ acme-ingest-token-0001";
const LOGIN = { vcenter: "https://vc.example.com", username: "ro@vsphere.local" };
const LOGIN_FLAGS = " --vcenter 'https://vc.example.com' --username 'ro@vsphere.local'";

describe("vmwareCard", () => {
  it("is registered under the vmware slug", () => {
    expect(getDataSourceCard("vmware", SUBS, gt)?.provider.id).toBe("vmware");
  });

  it("offers the installer first, then the manual path, with syslog and verify in both", () => {
    const c = card();
    expect(c.setupModes!.map((m) => m.id)).toEqual(["auto", "manual"]);
    expect(c.steps.map((s) => [s.id, s.mode])).toEqual([
      ["installer", "auto"],
      ["install", "manual"],
      ["configure", "manual"],
      ["run", "manual"],
      ["syslog", undefined],
      ["verify", undefined],
    ]);
  });

  it("toggles Linux / Docker / Kubernetes, each with trusted and self-signed certificates", () => {
    const install = step("installer");
    expect(install.variantGroup).toBe("platform");
    expect(install.variants!.map((v) => v.id)).toEqual(["linux", "docker", "kubernetes"]);
    for (const p of install.variants as RichCardStepVariantGroup[])
      expect(p.variants.map((v) => v.id)).toEqual([`${p.id}-verified`, `${p.id}-selfsigned`]);
  });

  it("asks for the vCenter address and user, and never takes the password as a flag", () => {
    for (const p of ["linux", "docker", "kubernetes"])
      for (const kind of ["verified", "selfsigned"] as const) {
        const v = leaf(p, kind);
        expect(v.inputs!.map((i) => i.flag)).toEqual(["--vcenter", "--username"]);
        expect(v.requireAll!.ids).toEqual(["vcenter", "username"]);
        expect(v.requireOneOf).toBeUndefined();
        expect(v.code.raw).not.toMatch(/--password|VCENTER_PASSWORD=/);
      }
  });

  it("verifies TLS by default and skips it only in the self-signed variant", () => {
    for (const p of ["linux", "docker", "kubernetes"]) {
      expect(leaf(p, "verified").code.raw).not.toContain("--insecure-skip-verify");
      expect(leaf(p, "selfsigned").code.raw.match(/--insecure-skip-verify/g)).toHaveLength(1);
      expect(leaf(p, "selfsigned").note).toContain("Skips verifying the vCenter TLS certificate");
      expect(leaf(p, "verified").note).not.toContain("Skips verifying");
    }
  });

  it("builds the Linux and Docker commands from the contract", () => {
    expect(fill(leaf("linux", "verified"), LOGIN)).toBe(
      `curl -O ${VMWARE_SCRIPT} \\\n  && chmod +x install.sh \\\n  && sudo ./install.sh ${URL_TOKEN}${LOGIN_FLAGS}`,
    );
    expect(fill(leaf("docker", "selfsigned"), LOGIN)).toBe(
      `curl -O ${VMWARE_SCRIPT} \\\n  && chmod +x install.sh \\\n  && ./install.sh ${URL_TOKEN} --docker --insecure-skip-verify${LOGIN_FLAGS}`,
    );
  });

  it("quotes a user name with a single quote and drops a blank user", () => {
    expect(fill(leaf("linux", "verified"), { ...LOGIN, username: "a'b" })).toMatch(
      /--username 'a'\\''b'$/,
    );
    expect(fill(leaf("linux", "verified"), { vcenter: "https://vc" })).not.toContain("--username");
  });

  it("generates the config privately, applies the secret and restarts on Kubernetes", () => {
    expect(fill(leaf("kubernetes", "verified"), LOGIN)).toBe(
      `curl -O ${VMWARE_SCRIPT} \\\n` +
        "  && (VMWARE_CFG=$(mktemp -d) && trap 'rm -rf \"$VMWARE_CFG\"' EXIT \\\n" +
        `  && (umask 077 && bash install.sh ${URL_TOKEN} --config-only${LOGIN_FLAGS} > "$VMWARE_CFG/config.yaml") \\\n` +
        "  && kubectl create namespace openobserve-vmware --dry-run=client -o yaml | kubectl apply -f - \\\n" +
        '  && kubectl -n openobserve-vmware create secret generic openobserve-vmware --from-file=config.yaml="$VMWARE_CFG/config.yaml" \\\n' +
        "    --dry-run=client -o yaml | kubectl apply --server-side -f - \\\n" +
        `  && kubectl apply -f ${VMWARE_K8S_MANIFEST} \\\n` +
        "  && kubectl -n openobserve-vmware rollout restart deploy/openobserve-vmware)",
    );
  });

  it("masks the token on screen but copies the real one", () => {
    const code = leaf("linux", "verified").code;
    expect(code.raw).toContain("acme-ingest-token-0001");
    expect(code.masked).not.toContain("acme-ingest-token-0001");
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
  });

  describe("manual mode", () => {
    it("installs the shared collector at the pinned version", () => {
      expect(COLLECTOR_VERSION).toBe("0.166.0");
      const first = step("install").variants![0] as RichCardStepVariant;
      expect(first.code.raw).toContain(`otelcol-contrib_${COLLECTOR_VERSION}_linux_amd64`);
      expect(step("install").mode).toBe("manual");
    });

    it("writes a config that reads the password from the environment, never inline", () => {
      expect(MANUAL_CONFIG).toContain("password: ${env:VCENTER_PASSWORD}");
      expect(MANUAL_CONFIG).toContain("vcenter:");
      expect(MANUAL_CONFIG).toContain("protocol: rfc5424");
      expect(MANUAL_CONFIG).toContain("enable_octet_counting: true");
      expect(MANUAL_CONFIG).toContain("stream-name: vmware_syslog");
      expect(MANUAL_CONFIG).not.toContain("otlphttp");
      expect(MANUAL_CONFIG).toContain("exporters: [otlp_http/metrics]");
      expect(MANUAL_CONFIG).toContain('- delete_key(log.attributes, "message")');
      expect(MANUAL_CONFIG).toContain("processors: [transform/syslog]");
      expect(MANUAL_CONFIG).toContain("receivers: [vcenter]\n      exporters:");
      expect(MANUAL_CONFIG).toContain(
        'set(log.body, log.attributes["message"]) where log.attributes["message"] != nil',
      );
      const written = step("configure").variants!.map((v) => (v as RichCardStepVariant).code.raw);
      expect(written).toHaveLength(5);
      for (const w of written) expect(w).toContain("Authorization: Basic acme-ingest-token-0001");
    });

    it("batches syslog in a queue limited in bytes", () => {
      const exporter = MANUAL_CONFIG.split("  otlp_http/syslog:\n")[1].split("\nservice:")[0];
      expect(exporter).toContain(
        "    sending_queue:\n      sizer: bytes\n      queue_size: 33554432\n      batch:\n        sizer: items",
      );
    });

    it("keeps the install, configure and run steps on one OS selection", () => {
      const ids = (id: string) => step(id).variants!.map((v) => v.id);
      expect(ids("configure")).toEqual(ids("install"));
      expect(ids("run")).toEqual(ids("install"));
      expect(step("run").variantGroup).toBe("os");
    });

    it("prompts for the password before starting the collector", () => {
      const run = (id: string) =>
        (step("run").variants!.find((v) => v.id === id) as RichCardStepVariant).code;
      expect(run("linux-amd64").raw).toContain("read -rs VCENTER_PASSWORD");
      expect(run("linux-amd64").raw).toContain("otelcol-contrib --config ./config.yaml");
      expect(run("windows-amd64")).toMatchObject({ lang: "powershell" });
      expect(run("windows-amd64").raw).toContain("Read-Host -AsSecureString");
    });
  });

  it("gives the esxcli syslog commands from the contract, quoting the loghost", () => {
    expect(step("syslog").code!.raw).toBe(ESXI_SYSLOG);
    expect(ESXI_SYSLOG).toContain(
      "--loghost='tcp://<collector>:1514?formatter=RFC_5424&framing=octet_counting'",
    );
    expect(ESXI_SYSLOG).toContain("esxcli network firewall ruleset set -r syslog -e true");
    expect(ESXI_SYSLOG).toContain("esxcli system syslog reload");
    expect(i18n.global.t("deviceSources.vmwareSyslogNote")).toContain("ESXi 8.0 or later");
    const desc = i18n.global.t("deviceSources.vmwareSyslogDesc");
    expect(desc).toContain("esxcli system syslog config get");
    expect(desc).toContain("comma-separated");
    expect(desc).toContain("ESXi 8.0 U2b or later");
  });

  it("detects any vcenter metric stream", () => {
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "vcenter",
      filter: "",
    });
    expect(step("verify").detectionAnchor).toBe(true);
  });

  it("offers the VMware vSphere dashboard from the verify step once data lands", () => {
    expect(SETUP_DASHBOARD_BY_SLUG.vmware).toBe(VMWARE_VSPHERE_DASHBOARD);
    expect(step("verify").action).toMatchObject({ id: "open-setup-dashboard", showOnDetect: true });
  });

  it("states the verified facts: read-only role, collector version, statistics levels", () => {
    const t = (k: string) => i18n.global.t(`deviceSources.${k}`);
    expect(t("vmwareConfigNote")).toContain("0.166.0 or later");
    for (const k of ["vmwareLinuxInstallNote", "vmwareDockerInstallNote", "vmwareK8sInstallNote"])
      expect(t(k), k).toMatch(/collector 0\.166\.0 /);
    expect(t("vmwareUsernameHelp")).toContain("Read-only");
    expect(t("vmwareVerifyNote")).toContain("statistics level");
    expect(t("vmwareTroubleSessionsA")).toContain("0.166.0");
  });

  it("shows each runtime's log command, removes each install and links the README", () => {
    const c = card();
    expect(c.extras!.fixSnippet).toContain("journalctl -u openobserve-vmware");
    expect(c.extras!.fixSnippet).toContain("docker logs --tail 50 openobserve-vmware");
    expect(c.extras!.fixSnippet).toContain(
      "kubectl -n openobserve-vmware logs deploy/openobserve-vmware --tail=50",
    );
    const raw = c.extras!.uninstall!.code.raw;
    expect(raw).toContain("vmware/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh");
    expect(raw).toContain("docker rm -f openobserve-vmware && rm -f vmware-otelcol.yaml");
    expect(raw).toContain("run from the directory the installer ran in");
    expect(raw).toContain("kubectl delete namespace openobserve-vmware");
    expect(c.docUrl).toBe("https://github.com/openobserve/agents/blob/main/vmware/README.md");
  });

  it("renders every VMware string in full (no vue-i18n special characters truncating it)", () => {
    const sc = (enUS as any).deviceSources as Record<string, string>;
    const keys = Object.keys(sc).filter(
      (k) => /^(vmware|pillVmware)/.test(k) && k !== "vmwareSelfSignedInstallNote",
    );
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(i18n.global.t(`deviceSources.${k}`), k).toBe(sc[k]);
  });
});
