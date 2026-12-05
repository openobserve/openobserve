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
import snmpCard, { MANUAL_CONFIG, SNMP_K8S_MANIFEST, SNMP_SCRIPT } from "./snmp";
import { getDataSourceCard } from "../registry";
import { shellQuote } from "../subs";
import type { RichCardStepVariant, RichCardStepVariantGroup } from "../types";
import {
  SETUP_DASHBOARD_BY_SLUG,
  SNMP_DEVICES_DASHBOARD,
} from "@/composables/useSetupDashboardImport";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "ZGV2QGFjbWUuaW86c2VjcmV0" };
const card = () => snmpCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const leaf = (platform: string, version: "v2c" | "v3" | "file") =>
  (
    step("install").variants!.find((v) => v.id === platform) as RichCardStepVariantGroup
  ).variants.find((v) => v.id === `${platform}-${version}`)!;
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
const CONFIG_ONLY = `curl -O ${SNMP_SCRIPT} \\\n  && (umask 077 && rm -f snmp-telegraf.conf.new && bash install.sh ${URL_TOKEN} --config-only`;

describe("snmpCard", () => {
  it("is registered under the snmp slug", () => {
    expect(getDataSourceCard("snmp", SUBS, gt)?.provider.id).toBe("snmp");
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

  it("toggles Linux / Docker / Kubernetes, each with SNMP v2c, v3 and a devices file, sharing the platform group", () => {
    const install = step("install");
    expect(install.variantGroup).toBe("platform");
    expect(install.variants!.map((v) => v.id)).toEqual(["linux", "docker", "kubernetes"]);
    for (const p of install.variants as RichCardStepVariantGroup[]) {
      expect(p.icon).toMatch(/linux|docker|kubernetes/);
      expect(p.variants.map((v) => v.id)).toEqual([`${p.id}-v2c`, `${p.id}-v3`, `${p.id}-file`]);
    }
    expect(step("run").variantGroup).toBe("platform");
    expect(step("run").variants!.map((v) => v.id)).toEqual(["linux", "docker", "kubernetes"]);
  });

  it("shows community for v2c and the v3 credentials only for v3", () => {
    expect(leaf("linux", "v2c").inputs!.map((i) => i.id)).toEqual(["devices", "community"]);
    expect(leaf("linux", "v3").inputs!.map((i) => i.id)).toEqual([
      "devices",
      "v3User",
      "v3AuthPass",
      "v3PrivPass",
    ]);
  });

  it("hides every command until a device is entered", () => {
    for (const p of ["linux", "docker", "kubernetes"])
      for (const v of ["v2c", "v3"] as const)
        expect(leaf(p, v).requireOneOf!.ids).toEqual(["devices"]);
  });

  it("builds the Linux install command from the contract", () => {
    expect(fill(leaf("linux", "v2c"), { devices: "10.0.0.1,10.0.0.2", community: "public" })).toBe(
      `curl -O ${SNMP_SCRIPT} \\\n  && chmod +x install.sh \\\n  && sudo ./install.sh ${URL_TOKEN}` +
        ` --devices '10.0.0.1,10.0.0.2' --community 'public'`,
    );
  });

  it("drops a blank community so the script defaults to public", () => {
    const cmd = fill(leaf("linux", "v2c"), { devices: "10.0.0.1" });
    expect(cmd).toMatch(/--devices '10\.0\.0\.1'$/);
    expect(cmd).not.toContain("--community");
  });

  it("passes the v3 credentials and never the community on v3", () => {
    const cmd = fill(leaf("linux", "v3"), {
      devices: "10.0.0.1:1161",
      community: "ignored",
      v3User: "mon",
      v3AuthPass: "a'b",
      v3PrivPass: "cd",
    });
    expect(cmd).toMatch(
      /--devices '10\.0\.0\.1:1161' --v3-user 'mon' --v3-auth-pass 'a'\\''b' --v3-priv-pass 'cd'$/,
    );
    expect(cmd).not.toContain("--community");
  });

  it("hands the whole Docker install to the script's --docker mode", () => {
    expect(fill(leaf("docker", "v2c"), { devices: "10.0.0.1" })).toBe(
      `curl -O ${SNMP_SCRIPT} \\\n` +
        "  && chmod +x install.sh \\\n" +
        `  && ./install.sh ${URL_TOKEN} --docker --devices '10.0.0.1'`,
    );
    expect(leaf("docker", "v3").code.raw).toContain(
      `./install.sh ${URL_TOKEN} --docker --snmp-version 3{flags}`,
    );
    for (const v of ["v2c", "v3", "file"] as const) {
      const raw = leaf("docker", v).code.raw;
      expect(raw).not.toMatch(/docker (pull|run|rm)|--config-only|telegraf\.conf\.new|sudo/);
    }
  });

  it("chains generate, apply and restart on Kubernetes, then deletes the local config", () => {
    expect(fill(leaf("kubernetes", "v2c"), { devices: "10.0.0.1" })).toBe(
      `${CONFIG_ONLY} --devices '10.0.0.1' > snmp-telegraf.conf.new) \\\n` +
        "  && mv snmp-telegraf.conf.new snmp-telegraf.conf \\\n" +
        "  && kubectl create namespace openobserve-snmp --dry-run=client -o yaml | kubectl apply -f - \\\n" +
        "  && kubectl -n openobserve-snmp create secret generic openobserve-snmp --from-file=telegraf.conf=snmp-telegraf.conf \\\n" +
        "    --dry-run=client -o yaml | kubectl apply --server-side -f - \\\n" +
        `  && kubectl apply -f ${SNMP_K8S_MANIFEST} \\\n` +
        "  && kubectl -n openobserve-snmp rollout restart deploy/openobserve-snmp \\\n" +
        "  && rm snmp-telegraf.conf",
    );
  });

  it("masks the token on screen but copies the real one", () => {
    const code = leaf("linux", "v2c").code;
    expect(code.raw).toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
  });

  it("notes the trap port and --no-traps on every platform", () => {
    for (const p of ["linux", "docker", "kubernetes"]) {
      expect(leaf(p, "v2c").note).toContain("--no-traps");
      expect(leaf(p, "v3").note).toContain("UDP 162");
      // No v3 trap security is configured, so v3 users are told traps stay v1/v2c.
      expect(leaf(p, "v3").note).toContain("SNMP v1/v2c only");
      expect(leaf(p, "v2c").note).not.toContain("v1/v2c only");
    }
    expect(leaf("kubernetes", "v2c").note).toContain("externalTrafficPolicy: Local");
  });

  it("pins --snmp-version 3 in v3 commands only, so blank v3 fields fail instead of falling back", () => {
    for (const p of ["linux", "docker", "kubernetes"]) {
      expect(leaf(p, "v3").code.raw).toContain(" --snmp-version 3{flags}");
      expect(leaf(p, "v3").code.raw.match(/--snmp-version/g)).toHaveLength(1);
      for (const v of ["v2c", "file"] as const)
        expect(leaf(p, v).code.raw).not.toContain("--snmp-version");
    }
  });

  it("never advises host networking for traps in any note", () => {
    const notes = [
      ...(step("install").variants as RichCardStepVariantGroup[]).flatMap((g) =>
        g.variants.map((v) => v.note),
      ),
      ...step("run").variants!.map((v) => v.note),
    ];
    for (const note of notes) expect(String(note)).not.toContain("--network host");
    expect(leaf("docker", "v2c").note).toContain("run the Linux script on the host instead");
    expect(leaf("docker", "v3").note).toContain("run the Linux script on the host instead");
  });

  describe("manual config", () => {
    const cfg = () => step("configure").code!;

    it("is a snmp-telegraf.conf with the org's endpoints and the real token on copy", () => {
      expect(cfg()).toMatchObject({ lang: "toml", filename: "snmp-telegraf.conf" });
      expect(cfg().raw).toContain(
        'url = "https://o2.example.com/api/acme/prometheus/api/v1/write"',
      );
      expect(cfg().raw).toContain('url = "https://o2.example.com/api/acme/snmp_traps/_json"');
      expect(cfg().raw).toContain('Authorization = "Basic ZGV2QGFjbWUuaW86c2VjcmV0"');
      expect(cfg().masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
    });

    it("matches the verified settings: gosmi, numeric OIDs, namepass, one trap per request", () => {
      expect(MANUAL_CONFIG).toContain('snmp_translator = "gosmi"');
      expect(MANUAL_CONFIG).toContain('namepass = ["snmp", "interface"]');
      expect(MANUAL_CONFIG).toContain('namepass = ["snmp_trap"]');
      expect(MANUAL_CONFIG).toContain("use_batch_format = false");
      expect(MANUAL_CONFIG).toContain('service_address = "udp://:162"');
      expect(MANUAL_CONFIG).not.toContain("namedrop");
      expect(MANUAL_CONFIG).not.toMatch(/oid = "[A-Za-z]/);
      // A table oid makes Telegraf walk every column wherever MIBs exist, including the string ifName.
      expect(MANUAL_CONFIG).not.toContain('oid = ".1.3.6.1.2.1.31.1.1"\n');
    });

    it("gives every trap the same columns, with the varbinds in one JSON string", () => {
      expect(cfg().raw).toContain(
        [
          "  use_batch_format = false",
          "  ## One fixed set of columns per trap; the varbinds go into one JSON string.",
          "  json_transformation = '''",
          "    {",
          '      "trap_oid": tags.oid,',
          '      "trap_name": tags.name,',
          '      "mib": tags.mib,',
          '      "source": tags.source,',
          '      "version": tags.version,',
          '      "varbinds": $string(fields)',
          "    }",
          "  '''",
          "  [outputs.http.headers]",
          '    Content-Type = "application/json"',
          '    Authorization = "Basic ZGV2QGFjbWUuaW86c2VjcmV0"',
        ].join("\n"),
      );
    });

    it("polls two example v2c devices and ships the v3 block commented out", () => {
      expect(MANUAL_CONFIG).toContain('agents = ["udp://10.0.0.1:161", "udp://10.0.0.2:161"]');
      const live = MANUAL_CONFIG.split("\n").filter((l) => !l.startsWith("#"));
      expect(live.filter((l) => l === "[[inputs.snmp]]")).toHaveLength(1);
      expect(MANUAL_CONFIG).toContain('#   sec_level = "authPriv"');
      // The v3 block polls the same OIDs, so its devices fill the same streams.
      expect(MANUAL_CONFIG.match(/ifHCInOctets/g)).toHaveLength(2);
      const order = ["ifHighSpeed", "ifOperStatus", "ifAdminStatus", "ifInErrors", "ifOutErrors"];
      const pos = order.map((f) => MANUAL_CONFIG.indexOf(`name = "${f}"`));
      expect(pos).toEqual([...pos].sort((a, b) => a - b));
      // The dashboard's "interfaces down" panels skip ports an admin switched off.
      expect(MANUAL_CONFIG.match(/oid = "\.1\.3\.6\.1\.2\.1\.2\.2\.1\.7"/g)).toHaveLength(2);
      expect(MANUAL_CONFIG.match(/agent_host_tag = "agent_host"/g)).toHaveLength(2);
    });

    it("installs the file as the main config on Linux and keeps it on Docker / Kubernetes", () => {
      const run = (id: string) => step("run").variants!.find((v) => v.id === id)!.code!.raw;
      expect(run("linux")).toContain(
        "sudo install -m 640 -g telegraf snmp-telegraf.conf /etc/telegraf/telegraf.conf",
      );
      expect(run("linux")).not.toContain("telegraf.d");
      // The edited config is tested before the running collector is removed.
      expect(run("docker")).toMatch(
        /^docker pull telegraf:1\.40\.4 \\\n {2}&& docker run --rm .*--test >\/dev\/null \\\n {2}&& \(docker rm -f /s,
      );
      expect(run("docker")).toContain('--user "$(id -u):$(id -g)"');
      expect(run("docker")).toContain(
        '-v "$PWD/snmp-telegraf.conf:/etc/telegraf/telegraf.conf:ro"',
      );
      expect(run("kubernetes")).toContain("--from-file=telegraf.conf=snmp-telegraf.conf ");
      expect(run("kubernetes")).toMatch(/rollout restart deploy\/openobserve-snmp$/);
      // The user's hand-written file is the only copy, so the manual path never deletes it.
      for (const id of ["docker", "kubernetes"]) {
        expect(run(id)).not.toContain("rm snmp-telegraf.conf");
        expect(run(id)).not.toContain("install.sh");
        if (id === "kubernetes") expect(fill(leaf(id, "v2c"), { devices: "x" })).toContain(run(id));
      }
    });
  });

  it("detects the snmp_uptime metric stream, so traps never gate success", () => {
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "snmp_uptime",
      filter: "",
    });
    expect(step("verify").detectionAnchor).toBe(true);
  });

  it("offers the SNMP devices dashboard from the verify step once data lands", () => {
    expect(SETUP_DASHBOARD_BY_SLUG.snmp).toBe(SNMP_DEVICES_DASHBOARD);
    expect(step("verify").action).toMatchObject({ id: "open-setup-dashboard", showOnDetect: true });
  });

  it("shows each runtime's log command in the fix box and links the SNMP README", () => {
    const c = card();
    expect(c.extras!.fixSnippet).toContain("journalctl -u openobserve-snmp");
    expect(c.extras!.fixSnippet).toContain("docker logs --tail 50 openobserve-snmp");
    expect(c.extras!.fixSnippet).toContain(
      "kubectl -n openobserve-snmp logs deploy/openobserve-snmp --tail=50",
    );
    expect(c.docUrl).toBe("https://github.com/openobserve/agents/blob/main/snmp/README.md");
  });

  describe("devices file variant", () => {
    const run: Record<string, string> = {
      linux: `  curl -O ${SNMP_SCRIPT} \\\n    && chmod +x install.sh \\\n    && sudo ./install.sh ${URL_TOKEN} --devices-file snmp-devices.conf\nfi`,
      docker: `    && ./install.sh ${URL_TOKEN} --docker --devices-file snmp-devices.conf\nfi`,
      kubernetes: `    && (umask 077 && rm -f snmp-telegraf.conf.new && bash install.sh ${URL_TOKEN} --config-only --devices-file snmp-devices.conf > snmp-telegraf.conf.new) \\`,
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
            "if [ ! -f snmp-devices.conf ]; then\n  (umask 077 && cat > snmp-devices.conf <<'EOF'\n[profile default]",
          ),
        ).toBe(true);
        for (const line of [
          "\n10.0.0.2:1161\n",
          "\n10.0.1.0/28            core-v3\n",
          "\n[2001:db8::1]          core-v3\nEOF\n",
        ])
          expect(first).toContain(line);
        expect(first).toMatch(/\n {2}\) && echo "Created snmp-devices\.conf\. [^"]+"$/);
        expect(first).not.toMatch(/install\.sh|docker|kubectl/);
        expect(rest).toContain(run[p]);
        expect(rest.endsWith("\nfi")).toBe(true);
        expect(rest).not.toContain("snmp-devices.conf <<");
        expect(v.code.raw).not.toContain("chmod 600");
        if (p === "kubernetes")
          expect(rest).toContain("(umask 077 && rm -f snmp-telegraf.conf.new && bash install.sh");
        expect(v.code.raw).not.toContain("{flags}");
        expect(v.code.raw).not.toContain("--devices '");
        expect(v.note).toBe(i18n.global.t("ingestion.setupCard.snmpDevicesFileNote"));
      }
    });

    it("points long device lists at the devices file", () => {
      expect(i18n.global.t("ingestion.setupCard.snmpDevicesHelp")).toContain("Devices file");
    });
  });

  it("tells v3 users the installer's 8-character password minimum", () => {
    for (const id of ["v3AuthPass", "v3PrivPass"])
      expect(leaf("linux", "v3").inputs!.find((i) => i.id === id)!.helpKey).toBe(
        "ingestion.setupCard.snmpV3PassHelp",
      );
  });

  it("removes each runtime's install in the uninstall section", () => {
    const raw = card().extras!.uninstall!.code.raw;
    expect(raw).toContain("snmp/uninstall.sh && chmod +x uninstall.sh && sudo ./uninstall.sh");
    expect(raw).toContain("docker rm -f openobserve-snmp");
    expect(raw).toContain("kubectl delete namespace openobserve-snmp");
  });

  it("renders every SNMP string in full (no vue-i18n special characters truncating it)", () => {
    const sc = (enUS as any).ingestion.setupCard as Record<string, string>;
    const keys = Object.keys(sc).filter((k) => /^(snmp|pillSnmp)/.test(k));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(i18n.global.t(`ingestion.setupCard.${k}`), k).toBe(sc[k]);
  });
});
