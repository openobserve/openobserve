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
import redfishCard, { MANUAL_CONFIG, REDFISH_K8S_MANIFEST, REDFISH_SCRIPT } from "./redfish";
import { getDataSourceCard } from "../registry";
import { shellQuote } from "../subs";
import type { RichCardStepVariant, RichCardStepVariantGroup } from "../types";
import {
  REDFISH_SERVERS_DASHBOARD,
  SETUP_DASHBOARD_BY_SLUG,
} from "@/composables/useSetupDashboardImport";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "ZGV2QGFjbWUuaW86c2VjcmV0" };
const card = () => redfishCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const leaf = (platform: string, kind: "verified" | "selfsigned" | "file") =>
  (
    step("install").variants!.find((v) => v.id === platform) as RichCardStepVariantGroup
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

const URL_TOKEN = "https://o2.example.com/api/acme/ ZGV2QGFjbWUuaW86c2VjcmV0";
const CONFIG_ONLY = `curl -O ${REDFISH_SCRIPT} \\\n  && (umask 077 && rm -f redfish-telegraf.conf.new && bash install.sh ${URL_TOKEN} --config-only`;
const LOGIN = { devices: "10.0.0.11,10.0.0.12", username: "mon", password: "pw", systemId: "1" };
const LOGIN_FLAGS =
  " --devices '10.0.0.11,10.0.0.12' --username 'mon' --password 'pw' --system-id '1'";

describe("redfishCard", () => {
  it("is registered under the redfish slug", () => {
    expect(getDataSourceCard("redfish", SUBS, gt)?.provider.id).toBe("redfish");
  });

  it("offers the script first, then a manual path, with verify in both", () => {
    const c = card();
    expect(c.setupModes!.map((m) => m.id)).toEqual(["auto", "manual"]);
    expect(c.steps.map((s) => [s.id, s.mode])).toEqual([
      ["install", "auto"],
      ["configure", "manual"],
      ["run", "manual"],
      ["verify", undefined],
    ]);
  });

  it("toggles Linux / Docker / Kubernetes, each with trusted, self-signed and a devices file", () => {
    const install = step("install");
    expect(install.variantGroup).toBe("platform");
    expect(install.variants!.map((v) => v.id)).toEqual(["linux", "docker", "kubernetes"]);
    for (const p of install.variants as RichCardStepVariantGroup[]) {
      expect(p.icon).toMatch(/linux|docker|kubernetes/);
      expect(p.variants.map((v) => v.id)).toEqual([
        `${p.id}-verified`,
        `${p.id}-selfsigned`,
        `${p.id}-file`,
      ]);
    }
    expect(step("run").variantGroup).toBe("platform");
    expect(step("run").variants!.map((v) => v.id)).toEqual(["linux", "docker", "kubernetes"]);
  });

  it("asks for the BMCs, the login and the system id", () => {
    for (const kind of ["verified", "selfsigned"] as const)
      expect(leaf("linux", kind).inputs!.map((i) => i.id)).toEqual([
        "devices",
        "username",
        "password",
        "systemId",
      ]);
  });

  it("hides every command until a BMC is entered", () => {
    for (const p of ["linux", "docker", "kubernetes"])
      for (const kind of ["verified", "selfsigned"] as const)
        expect(leaf(p, kind).requireOneOf!.ids).toEqual(["devices"]);
  });

  it("verifies TLS by default and skips it only in the self-signed variant", () => {
    for (const p of ["linux", "docker", "kubernetes"]) {
      expect(leaf(p, "verified").code.raw).not.toContain("--insecure-skip-verify");
      expect(leaf(p, "selfsigned").code.raw).toContain(" --insecure-skip-verify{flags}");
      expect(leaf(p, "selfsigned").code.raw.match(/--insecure-skip-verify/g)).toHaveLength(1);
      expect(leaf(p, "file").code.raw).not.toContain("--insecure-skip-verify");
      expect(leaf(p, "selfsigned").note).toContain("Skips verifying the BMC's TLS certificate");
      expect(leaf(p, "verified").note).not.toContain("Skips verifying");
    }
  });

  it("builds the Linux install command from the contract", () => {
    expect(fill(leaf("linux", "verified"), LOGIN)).toBe(
      `curl -O ${REDFISH_SCRIPT} \\\n  && chmod +x install.sh \\\n  && sudo ./install.sh ${URL_TOKEN}${LOGIN_FLAGS}`,
    );
    expect(fill(leaf("linux", "selfsigned"), LOGIN)).toBe(
      `curl -O ${REDFISH_SCRIPT} \\\n  && chmod +x install.sh \\\n  && sudo ./install.sh ${URL_TOKEN} --insecure-skip-verify${LOGIN_FLAGS}`,
    );
  });

  it("quotes a password with a single quote and drops blank fields", () => {
    const cmd = fill(leaf("linux", "verified"), { ...LOGIN, password: "a'b", systemId: "" });
    expect(cmd).toMatch(/--username 'mon' --password 'a'\\''b'$/);
    expect(cmd).not.toContain("--system-id");
  });

  it("hands the whole Docker install to the script's --docker mode", () => {
    expect(fill(leaf("docker", "verified"), LOGIN)).toBe(
      `curl -O ${REDFISH_SCRIPT} \\\n` +
        "  && chmod +x install.sh \\\n" +
        `  && ./install.sh ${URL_TOKEN} --docker${LOGIN_FLAGS}`,
    );
    for (const kind of ["verified", "selfsigned", "file"] as const) {
      const raw = leaf("docker", kind).code.raw;
      expect(raw).not.toMatch(/docker (pull|run|rm)|--config-only|telegraf\.conf\.new|sudo/);
    }
  });

  it("chains generate, apply and restart on Kubernetes, then deletes the local config", () => {
    expect(fill(leaf("kubernetes", "verified"), LOGIN)).toBe(
      `${CONFIG_ONLY}${LOGIN_FLAGS} > redfish-telegraf.conf.new) \\\n` +
        "  && mv redfish-telegraf.conf.new redfish-telegraf.conf \\\n" +
        "  && kubectl create namespace openobserve-redfish --dry-run=client -o yaml | kubectl apply -f - \\\n" +
        "  && kubectl -n openobserve-redfish create secret generic openobserve-redfish --from-file=telegraf.conf=redfish-telegraf.conf \\\n" +
        "    --dry-run=client -o yaml | kubectl apply --server-side -f - \\\n" +
        `  && kubectl apply -f ${REDFISH_K8S_MANIFEST} \\\n` +
        "  && kubectl -n openobserve-redfish rollout restart deploy/openobserve-redfish \\\n" +
        "  && rm redfish-telegraf.conf",
    );
  });

  it("masks the token on screen but copies the real one", () => {
    const code = leaf("linux", "verified").code;
    expect(code.raw).toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
  });

  it("never mentions ports, since the collector only makes outgoing connections", () => {
    const raws = [
      ...(step("install").variants as RichCardStepVariantGroup[]).flatMap((g) =>
        g.variants.map((v) => v.code.raw),
      ),
      ...step("run").variants!.map((v) => v.code!.raw),
    ];
    for (const r of raws) expect(r).not.toMatch(/ -p |--network|ports:|UDP/);
  });

  describe("manual config", () => {
    const cfg = () => step("configure").code!;

    it("is a redfish-telegraf.conf with the org's endpoint and the real token on copy", () => {
      expect(cfg()).toMatchObject({ lang: "toml", filename: "redfish-telegraf.conf" });
      expect(cfg().raw).toContain(
        'url = "https://o2.example.com/api/acme/prometheus/api/v1/write"',
      );
      expect(cfg().raw).toContain('Authorization = "Basic ZGV2QGFjbWUuaW86c2VjcmV0"');
      expect(cfg().masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    });

    it("has one block per BMC, each with its own system id, and sends only redfish metrics", () => {
      expect(MANUAL_CONFIG.match(/^\[\[inputs\.redfish\]\]$/gm)).toHaveLength(2);
      expect(MANUAL_CONFIG.match(/computer_system_id = /g)).toHaveLength(2);
      expect(MANUAL_CONFIG).toContain('namepass = ["redfish_*"]');
      expect(MANUAL_CONFIG).toContain("omit_hostname = true");
    });

    it("installs the file as the main config on Linux and keeps it on Docker / Kubernetes", () => {
      const run = (id: string) => step("run").variants!.find((v) => v.id === id)!.code!.raw;
      expect(run("linux")).toContain(
        "sudo install -m 640 -g telegraf redfish-telegraf.conf /etc/telegraf/telegraf.conf",
      );
      // The edited config is tested before the running collector is removed.
      expect(run("docker")).toMatch(
        /^docker pull telegraf:1\.40\.4 \\\n {2}&& docker run --rm .*--test >\/dev\/null \\\n {2}&& \(docker rm -f /s,
      );
      expect(run("docker")).toContain('--user "$(id -u):$(id -g)"');
      expect(run("docker")).toContain(
        '-v "$PWD/redfish-telegraf.conf:/etc/telegraf/telegraf.conf:ro"',
      );
      expect(run("kubernetes")).toContain("--from-file=telegraf.conf=redfish-telegraf.conf ");
      expect(run("kubernetes")).toMatch(/rollout restart deploy\/openobserve-redfish$/);
      // The user's hand-written file is the only copy, so the manual path never deletes it.
      for (const id of ["docker", "kubernetes"]) {
        expect(run(id)).not.toContain("rm redfish-telegraf.conf");
        expect(run(id)).not.toContain("install.sh");
        if (id === "kubernetes")
          expect(fill(leaf(id, "verified"), { devices: "x" })).toContain(run(id));
      }
    });
  });

  it("detects the temperature metric stream every BMC reports", () => {
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "redfish_thermal_temperatures_reading_celsius",
      filter: "",
    });
    expect(step("verify").detectionAnchor).toBe(true);
  });

  it("offers the Redfish servers dashboard from the verify step once data lands", () => {
    expect(SETUP_DASHBOARD_BY_SLUG.redfish).toBe(REDFISH_SERVERS_DASHBOARD);
    expect(step("verify").action).toMatchObject({ id: "open-setup-dashboard", showOnDetect: true });
  });

  it("shows each runtime's log command in the fix box and links the Redfish README", () => {
    const c = card();
    expect(c.extras!.fixSnippet).toContain("journalctl -u openobserve-redfish");
    expect(c.extras!.fixSnippet).toContain("docker logs --tail 50 openobserve-redfish");
    expect(c.extras!.fixSnippet).toContain(
      "kubectl -n openobserve-redfish logs deploy/openobserve-redfish --tail=50",
    );
    expect(c.docUrl).toBe("https://github.com/openobserve/agents/blob/main/redfish/README.md");
  });

  describe("devices file variant", () => {
    const run: Record<string, string> = {
      linux: `  curl -O ${REDFISH_SCRIPT} \\\n    && chmod +x install.sh \\\n    && sudo ./install.sh ${URL_TOKEN} --devices-file redfish-devices.conf\nfi`,
      docker: `    && ./install.sh ${URL_TOKEN} --docker --devices-file redfish-devices.conf\nfi`,
      kubernetes: `    && (umask 077 && rm -f redfish-telegraf.conf.new && bash install.sh ${URL_TOKEN} --config-only --devices-file redfish-devices.conf > redfish-telegraf.conf.new) \\`,
    };
    const split = (raw: string) => {
      const [first, rest] = raw.split("\nelse\n");
      return { first, rest };
    };

    it("first run only writes a private example file; later runs only install from it", () => {
      for (const p of ["linux", "docker", "kubernetes"]) {
        const v = leaf(p, "file");
        expect(v.inputs ?? []).toEqual([]);
        expect(v.requireOneOf).toBeUndefined();
        const { first, rest } = split(v.code.raw);
        expect(
          first.startsWith(
            "if [ ! -f redfish-devices.conf ]; then\n  (umask 077 && cat > redfish-devices.conf <<'EOF'\n[profile default]",
          ),
        ).toBe(true);
        for (const line of [
          "\nsystem_id = System.Embedded.1\n",
          "\n10.0.0.12:8443\n",
          "\n[2001:db8::1]          other-model\nEOF\n",
        ])
          expect(first).toContain(line);
        expect(first).toMatch(/\n {2}\) && echo "Created redfish-devices\.conf\. [^"]+"$/);
        expect(first).not.toMatch(/install\.sh|docker|kubectl/);
        expect(rest).toContain(run[p]);
        expect(rest.endsWith("\nfi")).toBe(true);
        expect(rest).not.toContain("redfish-devices.conf <<");
        expect(v.code.raw).not.toContain("{flags}");
        expect(v.code.raw).not.toContain("--devices '");
        expect(v.note).toBe(i18n.global.t("ingestion.setupCard.redfishDevicesFileNote"));
      }
    });

    it("points long device lists at the devices file", () => {
      expect(i18n.global.t("ingestion.setupCard.redfishDevicesHelp")).toContain("Devices file");
    });
  });

  it("explains how to find the system id", () => {
    const input = leaf("linux", "verified").inputs!.find((i) => i.id === "systemId")!;
    expect(input.helpKey).toBe("ingestion.setupCard.redfishSystemIdHelp");
    expect(i18n.global.t("ingestion.setupCard.redfishSystemIdHelp")).toContain(
      "/redfish/v1/Systems",
    );
    // Help text is plain text, so markdown backticks would show literally.
    expect(i18n.global.t("ingestion.setupCard.redfishSystemIdHelp")).not.toContain("`");
  });

  it("removes each runtime's install in the uninstall section", () => {
    const raw = card().extras!.uninstall!.code.raw;
    expect(raw).toContain("redfish/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh");
    expect(raw).toContain("docker rm -f openobserve-redfish");
    expect(raw).toContain("kubectl delete namespace openobserve-redfish");
  });

  it("renders every Redfish string in full (no vue-i18n special characters truncating it)", () => {
    const sc = (enUS as any).ingestion.setupCard as Record<string, string>;
    const keys = Object.keys(sc).filter((k) => /^(redfish|pillRedfish)/.test(k));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(i18n.global.t(`ingestion.setupCard.${k}`), k).toBe(sc[k]);
  });
});
