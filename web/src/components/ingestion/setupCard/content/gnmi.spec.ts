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
import gnmiCard, { GNMI_K8S_MANIFEST, GNMI_SCRIPT, MANUAL_CONFIG } from "./gnmi";
import { getDataSourceCard } from "../registry";
import { shellQuote } from "../subs";
import type { RichCardStepVariant, RichCardStepVariantGroup } from "../types";
import {
  GNMI_DEVICES_DASHBOARD,
  SETUP_DASHBOARD_BY_SLUG,
} from "@/composables/useSetupDashboardImport";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "ZGV2QGFjbWUuaW86c2VjcmV0" };
const card = () => gnmiCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const PLATFORMS = ["linux", "docker", "kubernetes"];
const TLS_MODES = ["tls", "selfsigned", "notls"] as const;
const leaf = (platform: string, mode: (typeof TLS_MODES)[number] | "file") =>
  (
    step("install").variants!.find((v) => v.id === platform) as RichCardStepVariantGroup
  ).variants.find((v) => v.id === `${platform}-${mode}`)!;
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
const VALUES = { devices: "10.0.0.1:6030,10.0.0.2:57400", username: "mon", password: "a'b" };
const FLAGS = ` --devices '10.0.0.1:6030,10.0.0.2:57400' --username 'mon' --password 'a'\\''b'`;
const GENERATE = `(umask 077 && bash install.sh ${URL_TOKEN} --config-only --ca-dir "$GNMI_CFG"`;

describe("gnmiCard", () => {
  it("is registered under the gnmi slug", () => {
    expect(getDataSourceCard("gnmi", SUBS, gt)?.provider.id).toBe("gnmi");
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

  it("toggles Linux / Docker / Kubernetes, each with TLS, self-signed, no TLS and a devices file", () => {
    const install = step("install");
    expect(install.variantGroup).toBe("platform");
    expect(install.variants!.map((v) => v.id)).toEqual(PLATFORMS);
    for (const p of install.variants as RichCardStepVariantGroup[]) {
      expect(p.icon).toMatch(/linux|docker|kubernetes/);
      expect(p.variants.map((v) => v.id)).toEqual(
        [...TLS_MODES, "file"].map((m) => `${p.id}-${m}`),
      );
    }
    expect(step("run").variantGroup).toBe("platform");
    expect(step("run").variants!.map((v) => v.id)).toEqual(PLATFORMS);
  });

  it("asks for devices, username and password, and hides every command until a device is entered", () => {
    for (const p of PLATFORMS)
      for (const m of TLS_MODES) {
        expect(leaf(p, m).inputs!.map((i) => i.id)).toEqual(["devices", "username", "password"]);
        expect(leaf(p, m).requireOneOf!.ids).toEqual(["devices"]);
      }
  });

  it("builds the Linux install command from the contract", () => {
    expect(fill(leaf("linux", "tls"), VALUES)).toBe(
      `curl -O ${GNMI_SCRIPT} \\\n  && chmod +x install.sh \\\n  && sudo ./install.sh ${URL_TOKEN}${FLAGS}`,
    );
  });

  it("pins the TLS mode with a fixed flag, never both, and none for verified TLS", () => {
    for (const p of PLATFORMS) {
      expect(leaf(p, "tls").code.raw).not.toMatch(/--insecure-skip-verify|--no-tls/);
      expect(leaf(p, "selfsigned").code.raw).toContain(" --insecure-skip-verify{flags}");
      expect(leaf(p, "selfsigned").code.raw).not.toContain("--no-tls");
      expect(leaf(p, "notls").code.raw).toContain(" --no-tls{flags}");
      expect(leaf(p, "notls").code.raw).not.toContain("--insecure-skip-verify");
    }
  });

  it("drops blank values instead of passing empty flags", () => {
    const cmd = fill(leaf("linux", "tls"), { devices: "10.0.0.1:6030" });
    expect(cmd).toMatch(/--devices '10\.0\.0\.1:6030'$/);
    expect(cmd).not.toContain("--username");
  });

  it("hands the whole Docker install to the script's --docker mode", () => {
    expect(fill(leaf("docker", "tls"), VALUES)).toBe(
      `curl -O ${GNMI_SCRIPT} \\\n` +
        "  && chmod +x install.sh \\\n" +
        `  && ./install.sh ${URL_TOKEN} --docker${FLAGS}`,
    );
    for (const m of [...TLS_MODES, "file"] as const) {
      const raw = leaf("docker", m).code.raw;
      expect(raw).not.toMatch(/docker (pull|run|rm)|--config-only|telegraf\.conf\.new|sudo/);
    }
  });

  it("chains generate, apply and restart on Kubernetes, then deletes the local config", () => {
    expect(fill(leaf("kubernetes", "tls"), VALUES)).toBe(
      `curl -O ${GNMI_SCRIPT} \\\n` +
        "  && GNMI_CFG=$(mktemp -d) \\\n" +
        `  && ${GENERATE}${FLAGS} > "$GNMI_CFG/telegraf.conf") \\\n` +
        "  && kubectl create namespace openobserve-gnmi --dry-run=client -o yaml | kubectl apply -f - \\\n" +
        '  && kubectl -n openobserve-gnmi create secret generic openobserve-gnmi --from-file="$GNMI_CFG" \\\n' +
        "    --dry-run=client -o yaml | kubectl apply --server-side -f - \\\n" +
        `  && kubectl apply -f ${GNMI_K8S_MANIFEST} \\\n` +
        "  && kubectl -n openobserve-gnmi rollout restart deploy/openobserve-gnmi \\\n" +
        '  && rm -rf "$GNMI_CFG"',
    );
  });

  it("masks the token on screen but copies the real one", () => {
    const code = leaf("linux", "tls").code;
    expect(code.raw).toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
  });

  it("joins the platform note and the TLS note into each install note", () => {
    const note = leaf("linux", "tls").note as string;
    expect(note).toBe(
      `${i18n.global.t("deviceSources.gnmiLinuxInstallNote")} ${i18n.global.t("deviceSources.gnmiTlsNote")}`,
    );
  });

  it("explains each TLS mode and publishes no port anywhere", () => {
    for (const p of PLATFORMS) {
      expect(leaf(p, "tls").note).toContain("system trust store");
      expect(leaf(p, "selfsigned").note).toContain("not verified");
      expect(leaf(p, "notls").note).toContain("clear text");
    }
    expect(leaf("docker", "tls").note).toContain("publishes no ports");
    const all = [
      ...(step("install").variants as RichCardStepVariantGroup[]).flatMap((g) =>
        g.variants.map((v) => v.code.raw),
      ),
      ...step("run").variants!.map((v) => v.code!.raw),
    ].join("\n");
    expect(all).not.toMatch(/ -p |--network host|162|LoadBalancer/);
  });

  describe("manual config", () => {
    const cfg = () => step("configure").code!;

    it("is a gnmi-telegraf.conf with the org's endpoint and the real token on copy", () => {
      expect(cfg()).toMatchObject({ lang: "toml", filename: "gnmi-telegraf.conf" });
      expect(cfg().raw).toContain(
        'url = "https://o2.example.com/api/acme/prometheus/api/v1/write"',
      );
      expect(cfg().raw).toContain('Authorization = "Basic ZGV2QGFjbWUuaW86c2VjcmV0"');
      expect(cfg().masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    });

    it("subscribes to the interface leaves, then the host name and LLDP in blocks of their own", () => {
      const paths = (b: string) => [...b.matchAll(/path = "([^"]+)"/g)].map((m) => m[1]);
      const blocks = MANUAL_CONFIG.split("\n[[inputs.gnmi]]\n")
        .slice(1)
        .map((b) => ({
          alias: b.match(/^ {2}alias = "([^"]+)"$/m)?.[1],
          redial: b.match(/^ {2}redial = "([^"]+)"$/m)?.[1],
          paths: paths(b),
        }));
      expect(blocks).toEqual([
        {
          alias: undefined,
          redial: "10s",
          paths: [
            "counters/in-octets",
            "counters/out-octets",
            "counters/in-errors",
            "counters/out-errors",
            "counters/in-discards",
            "counters/out-discards",
            "oper-status",
            "admin-status",
          ].map((l) => `/interfaces/interface/state/${l}`),
        },
        { alias: "system", redial: "5m", paths: ["/system/state/hostname"] },
        {
          alias: "lldp",
          redial: "5m",
          paths: ["/lldp/state/chassis-id", "/lldp/interfaces/interface/neighbors/neighbor/state"],
        },
      ]);
      expect(MANUAL_CONFIG.match(/subscription_mode = "sample"/g)).toHaveLength(11);
      expect(MANUAL_CONFIG.match(/name = "gnmi_interface"/g)).toHaveLength(8);
      expect(MANUAL_CONFIG).toContain('namepass = ["gnmi_interface"]');
    });

    it("adds the host name and LLDP labels in a Starlark processor before the status mapping", () => {
      expect(MANUAL_CONFIG).toContain(
        '[[processors.starlark]]\n  namepass = ["gnmi_interface", "gnmi_device", "gnmi_lldp_neighbor"]',
      );
      expect(MANUAL_CONFIG.indexOf("[[processors.starlark]]")).toBeLessThan(
        MANUAL_CONFIG.indexOf("[[processors.enum]]"),
      );
      // Starlark needs a backslash-n here; a real newline would break its string literal.
      expect(MANUAL_CONFIG).toContain('src + "\\n" + metric.tags.get("name", "")');
      expect(MANUAL_CONFIG).not.toContain('src + "\n"');
    });

    it("verifies certificates by default and maps status names to the numbers the dashboard reads", () => {
      expect(MANUAL_CONFIG).toContain("tls_enable = true");
      expect(MANUAL_CONFIG).toContain("# insecure_skip_verify = true");
      expect(MANUAL_CONFIG).not.toMatch(/^insecure_skip_verify/m);
      expect(MANUAL_CONFIG).toContain("UP = 1\n      DOWN = 2");
      expect(MANUAL_CONFIG).toContain('fields = ["oper_status"]');
      expect(MANUAL_CONFIG).toContain('fields = ["admin_status"]');
    });

    it("installs the file as the main config on Linux and keeps it on Docker / Kubernetes", () => {
      const run = (id: string) => step("run").variants!.find((v) => v.id === id)!.code!.raw;
      expect(run("linux")).toContain(
        "sudo install -m 640 -g telegraf gnmi-telegraf.conf /etc/telegraf/telegraf.conf",
      );
      expect(run("linux")).not.toContain("AmbientCapabilities");
      // The edited config is tested before the running collector is removed.
      expect(run("docker")).toMatch(
        /^docker pull telegraf:1\.40\.4 \\\n {2}&& docker run --rm .*--test >\/dev\/null \\\n {2}&& \(docker rm -f /s,
      );
      expect(run("docker")).toContain('--user "$(id -u):$(id -g)"');
      expect(run("docker")).toContain(
        '-v "$PWD/gnmi-telegraf.conf:/etc/telegraf/telegraf.conf:ro"',
      );
      expect(run("kubernetes")).toContain("--from-file=telegraf.conf=gnmi-telegraf.conf ");
      // The manifest mounts the secret at /etc/openobserve-gnmi, where the sample's tls_ca points.
      expect(run("kubernetes")).toContain("$([ -f ca.pem ] && echo --from-file=ca.pem)");
      expect(MANUAL_CONFIG).toContain('# tls_ca = "/etc/openobserve-gnmi/ca.pem"');
      expect(run("kubernetes")).toMatch(/rollout restart deploy\/openobserve-gnmi$/);
      for (const id of ["docker", "kubernetes"]) {
        expect(run(id)).not.toContain("rm gnmi-telegraf.conf");
        expect(run(id)).not.toContain("install.sh");
      }
    });
  });

  it("detects the gnmi_interface_oper_status metric stream", () => {
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "gnmi_interface_oper_status",
      filter: "",
    });
    expect(step("verify").detectionAnchor).toBe(true);
  });

  it("offers the gNMI devices dashboard from the verify step once data lands", () => {
    expect(SETUP_DASHBOARD_BY_SLUG.gnmi).toBe(GNMI_DEVICES_DASHBOARD);
    expect(step("verify").action).toMatchObject({ id: "open-setup-dashboard", showOnDetect: true });
  });

  it("shows each runtime's log command in the fix box and links the gNMI README", () => {
    const c = card();
    expect(c.extras!.fixSnippet).toContain("journalctl -u openobserve-gnmi");
    expect(c.extras!.fixSnippet).toContain("docker logs --tail 50 openobserve-gnmi");
    expect(c.extras!.fixSnippet).toContain(
      "kubectl -n openobserve-gnmi logs deploy/openobserve-gnmi --tail=50",
    );
    expect(c.docUrl).toBe("https://github.com/openobserve/agents/blob/main/gnmi/README.md");
  });

  describe("devices file variant", () => {
    const run: Record<string, string> = {
      linux: `  curl -O ${GNMI_SCRIPT} \\\n    && chmod +x install.sh \\\n    && sudo ./install.sh ${URL_TOKEN} --devices-file gnmi-devices.conf\nfi`,
      docker: `    && ./install.sh ${URL_TOKEN} --docker --devices-file gnmi-devices.conf\nfi`,
      kubernetes: `    && ${GENERATE} --devices-file gnmi-devices.conf > "$GNMI_CFG/telegraf.conf") \\`,
    };
    const split = (raw: string) => {
      const [first, rest] = raw.split("\nelse\n");
      return { first, rest };
    };

    it("first run only writes a private example file; later runs only install from it", () => {
      for (const p of PLATFORMS) {
        const v = leaf(p, "file");
        expect(v.inputs ?? []).toEqual([]);
        expect(v.requireOneOf).toBeUndefined();
        const { first, rest } = split(v.code.raw);
        expect(
          first.startsWith(
            "if [ ! -f gnmi-devices.conf ]; then\n  (umask 077 && cat > gnmi-devices.conf <<'EOF'\n[profile default]",
          ),
        ).toBe(true);
        for (const line of [
          "\n10.0.0.1:6030\n",
          "\n10.0.0.2:57400         lab\n",
          "\n[2001:db8::1]:6030     lab\nEOF\n",
        ])
          expect(first).toContain(line);
        expect(first).toMatch(/\n {2}\) && echo "Created gnmi-devices\.conf\. [^"]+"$/);
        expect(first).not.toMatch(/install\.sh|docker|kubectl/);
        expect(rest).toContain(run[p]);
        expect(rest.endsWith("\nfi")).toBe(true);
        expect(rest).not.toContain("gnmi-devices.conf <<");
        expect(v.code.raw).not.toContain("{flags}");
        expect(v.code.raw).not.toContain("--devices '");
        expect(v.note).toBe(i18n.global.t("deviceSources.gnmiDevicesFileNote"));
      }
    });

    it("points long device lists at the devices file and says the port is required", () => {
      expect(i18n.global.t("deviceSources.gnmiDevicesHelp")).toContain("Devices file");
      expect(i18n.global.t("deviceSources.gnmiDevicesHelp")).toContain("port is required");
    });
  });

  it("removes each runtime's install in the uninstall section", () => {
    const raw = card().extras!.uninstall!.code.raw;
    expect(raw).toContain("gnmi/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh");
    expect(raw).toContain("docker rm -f openobserve-gnmi");
    expect(raw).toContain("kubectl delete namespace openobserve-gnmi");
  });

  it("renders every gNMI string in full (no vue-i18n special characters truncating it)", () => {
    const sc = (enUS as any).deviceSources as Record<string, string>;
    const keys = Object.keys(sc).filter(
      (k) => /^(gnmi|pillGnmi)/.test(k) && k !== "gnmiInstallNote",
    );
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(i18n.global.t(`deviceSources.${k}`), k).toBe(sc[k]);
  });
});
