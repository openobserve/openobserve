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
import enUS from "@/locales/languages/en-US.json";
import ansibleCard from "./ansible";
import { getDataSourceCard } from "../registry";
import { cicdTokenNote } from "./cicdShared";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => ansibleCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("ansibleCard", () => {
  it("is registered under the ansible slug", () => {
    expect(getDataSourceCard("ansible", SUBS, gt)?.provider.id).toBe("ansible");
  });

  it("offers Automatic first, then Manual", () => {
    expect(card().setupModes!.map((m) => m.id)).toEqual(["auto", "manual"]);
  });

  it("tags the script steps auto and every earlier step manual, leaving verify in both", () => {
    const modes = Object.fromEntries(card().steps.map((s) => [s.id, s.mode]));
    expect(modes).toEqual({
      "quick-install": "auto",
      "load-env": "auto",
      install: "manual",
      configure: "manual",
      environment: "manual",
      verify: undefined,
    });
  });

  it("runs the installer from the agents repo with the URL and token filled in", () => {
    const code = step("quick-install").code!;
    expect(code.raw).toBe(
      `curl -O https://raw.githubusercontent.com/openobserve/agents/main/ansible/install.sh \\\n  && chmod +x install.sh \\\n  && ./install.sh https://o2.example.com/api/acme/ ${SUBS.token}`,
    );
    expect(code.masked).not.toContain(SUBS.token);
    expect(code.raw).not.toMatch(/\{(url|org|token)\}/);
    expect(step("quick-install").note).toContain(String(cicdTokenNote(gt, SUBS)));
  });

  it("loads the credential file the installer writes, and says when CI skips the profile", () => {
    expect(step("load-env").code!.raw).toBe(". ~/.config/openobserve/ansible.env");
    expect(gt("cicdSources.ansible.loadEnvDesc")).toContain("--no-profile");
    expect(gt("cicdSources.ansible.loadEnvDesc")).toContain("inherits the key");
  });

  it("removes the install with the agents repo uninstall script", () => {
    const u = card().extras!.uninstall!;
    expect(u.mode).toBe("auto");
    expect(u.code.raw).toContain(
      `https://raw.githubusercontent.com/openobserve/agents/main/ansible/uninstall.sh`,
    );
    expect(u.code.raw).toContain("./uninstall.sh");
  });

  it("lists the script steps, then the manual ones, and ends on the traces check", () => {
    const c = card();
    expect(c.steps.map((s) => s.id)).toEqual([
      "quick-install",
      "load-env",
      "install",
      "configure",
      "environment",
      "verify",
    ]);
    expect(step("install").note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("verify").completeOn).toBe("detect");
    expect(step("verify").detectionAnchor).toBe(true);
    expect(c.detect).toEqual({
      streamType: "traces",
      streamName: "ansible",
      filter: "trace_id IS NOT NULL",
    });
  });

  it("installs the meta package the plugin imports and the collection", () => {
    expect(step("install").code!.raw).toBe(
      [
        "pip install opentelemetry-api opentelemetry-sdk opentelemetry-exporter-otlp",
        "ansible-galaxy collection install community.general",
      ].join("\n"),
    );
    expect(gt("cicdSources.ansible.installDesc")).toContain("9.0.0");
    expect(gt("cicdSources.ansible.installDesc")).toContain("ansible-core 2.19");
  });

  it("enables the callback and sets the protocol key the plugin reads, as valid INI", () => {
    const code = step("configure").code!;
    expect(code.filename).toBe("ansible.cfg");
    expect(code.raw).toContain("callbacks_enabled = community.general.opentelemetry");
    expect(code.raw).toContain("otel_exporter_otlp_traces_protocol = http/protobuf");
    expect(code.raw).toContain("otel_service_name = ansible");
    expect(code.raw).not.toMatch(/OTEL_EXPORTER_OTLP_PROTOCOL/);
    expect(gt("cicdSources.ansible.configureDesc")).toContain("comma-separated list");
  });

  it("sets the traces endpoint and headers, with the space after Basic as %20", () => {
    const code = step("environment").code!;
    expect(code.raw.split("\n")).toEqual([
      'export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://o2.example.com/api/acme/v1/traces"',
      'export OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Basic%20dGVzdEB0b2tlbg==,stream-name=ansible"',
    ]);
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
    expect(code.masked).toContain("Authorization=Basic%20");
  });

  it("keeps a base64 token with + / = intact in the header", () => {
    const token = btoa("a@b.c:\xfb\xef\xbe\xff\xff\xff?");
    const raw = ansibleCard({ ...SUBS, token }, gt).steps.find((s) => s.id === "environment")!.code!
      .raw;
    expect(raw).toContain(`Authorization=Basic%20${token},`);
    for (const char of ["+", "/", "="]) expect(token).toContain(char);
  });

  it("names the caveats: task data is sent, spans leave when the run ends", () => {
    const configure = gt("cicdSources.ansible.configureNote");
    expect(configure).toContain("hide_task_arguments = true");
    expect(configure).toContain("disable_logs = true");
    expect(configure).toContain("no_log");
    expect(gt("cicdSources.ansible.verifyNote")).toContain("killed or interrupted");
    expect(gt("cicdSources.ansible.verifyDesc")).toContain("does not check");
  });

  it("prints ansible.cfg as two INI sections of key = value lines", () => {
    const sections = step("configure").code!.raw.split("\n\n");
    expect(sections).toHaveLength(2);
    for (const s of sections) {
      const [header, ...rest] = s.split("\n");
      expect(header).toMatch(/^\[[a-z_]+\]$/);
      for (const line of rest) expect(line).toMatch(/^[a-z_]+ = \S+$/);
    }
  });

  it("resolves every string it shows", () => {
    const c = card();
    const texts = [c.provider.tagline, c.extras?.fixTitle, c.extras?.fixBody].map(String);
    texts.push(...c.steps.map((s) => String(s.note ?? "")));
    texts.push(...(c.extras?.troubleshooting ?? []).flatMap((q) => [String(q.q), String(q.a)]));
    for (const text of texts) expect(text).not.toContain("cicdSources.");
  });

  it("resolves every locale key the card has", () => {
    for (const k of Object.keys(enUS.cicdSources.ansible))
      expect(gt(`cicdSources.ansible.${k}`)).not.toContain("cicdSources.");
  });
});
