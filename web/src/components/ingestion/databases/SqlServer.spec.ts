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

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { ref } from "vue";
import SqlServer from "./SqlServer.vue";
import sqlServerCard from "@/components/ingestion/setupCard/content/sqlServer";
import { getDataSourceCard, hasDataSourceCard } from "@/components/ingestion/setupCard/registry";
import { gt } from "@/types/i18n";

// Mock useIngestion so the endpoint is deterministic (no network / URL lookup).
const mockEndpoint = ref({
  url: "https://test.openobserve.ai",
  host: "test.openobserve.ai",
  port: 443,
  protocol: "https",
  tls: true,
});

vi.mock("@/composables/useIngestion", () => ({
  default: vi.fn(() => ({ endpoint: mockEndpoint })),
}));

// Replace the heavy presentational card with a light stub so we can assert the
// content/subs the wrapper hands it without mounting OStepper/useStreamDetect/etc.
vi.mock("@/components/ingestion/setupCard/SetupCardRenderer.vue", () => ({
  default: {
    name: "SetupCardRenderer",
    props: ["content", "subs", "logoUrl", "logoUrlDark"],
    template: '<div data-test="rich-card-stub" />',
  },
}));

const mockStore = createStore({
  state: {
    selectedOrganization: { identifier: "test-org", name: "Test Organization" },
    userInfo: { email: "test@example.com" },
    organizationData: { organizationPasscode: "test-passcode" },
    theme: "light",
  },
});

const mockI18n = createI18n({ locale: "en", messages: { en: {} } });

const SUBS = {
  url: "https://test.openobserve.ai",
  org: "test-org",
  token: "dGVzdEB0b2tlbg==",
};

const configOf = (id = "configure", variant = "linux-amd64") =>
  sqlServerCard(SUBS, gt)
    .steps.find((s) => s.id === id)!
    .variants!.find((v) => v.id === variant)!.code!.raw;

describe("sqlServerCard builder", () => {
  it("builds the SQL Server card metadata", () => {
    const card = sqlServerCard(SUBS, gt);
    expect(card.provider.name).toBe("SQL Server");
    // Logs too: the Database Monitoring receivers ship into the _o2_dbm_server logs stream.
    expect(card.provider.metaBadges).toEqual(["Metrics", "Logs"]);
    expect(card.docUrl).toBe("https://openobserve.ai/blog/monitor-sql-server-with-otel/");
    // The self-hosted tab keeps the bare ids; every other tab suffixes its own.
    const selfHosted = card.steps
      .filter((s) => !s.hostings || s.hostings.includes("self-hosted"))
      .map((s) => s.id);
    expect(selfHosted).toEqual([
      "prepare",
      "check",
      "quick-install",
      "install",
      "configure",
      "run",
      "run-service",
      "verify",
      "verify-dbm",
    ]);
  });

  // Deadlocks are shredded server-side from system_health's XML into the flat rows the parser reads.
  it("ships a Database Monitoring config the ingest parser can read", () => {
    const config = configOf();
    expect(config).toContain("sqlquery/mssql_blocking");
    // The exact recipe tag server_vantage.rs matches on to resolve the engine.
    expect(config).toContain("mssql_blocking_chain");
    expect(config).toContain("blocked_pid");
    expect(config).toContain("blocking_pid");
    expect(config).toContain("blocking_query");
    expect(config).toContain("stream-name: _o2_dbm_server");
    // A processor defined but not listed does nothing, so both halves are asserted.
    expect(config).toContain("filter/dbm:");
    expect(config).toContain("processors: [memory_limiter, filter/dbm, batch]");
    expect(config).toContain("sqlquery/mssql_deadlocks");
    expect(config).toContain("mssql_deadlock");
    expect(config).not.toContain("filelog/");
    // XML methods fail with msg 1934 without QUOTED_IDENTIFIER, while the pipeline looks healthy.
    expect(config).toContain("SET QUOTED_IDENTIFIER ON");
    expect(config).toContain("victim-list/victimProcess");
    expect(config).toContain("mssql_is_victim");
    expect(config).toContain("mssql_spid");
    expect(config).toContain("mssql_query");
    // Without the tracking column every deadlock re-arrives on each 30 s read of the 5-minute window.
    expect(config).toContain("tracking_column: mssql_dl_ts");
  });

  // index_name was once only the body_column and every index row was dropped by the canonicalizer.
  it("rides every stats alias the canonicalizer reads as an attribute", () => {
    const config = configOf();
    const tableAttrs = config.match(
      /body_column: table_name\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "schema_name",
      "total_bytes",
      "heap_bytes",
      "n_live_tup",
      "server_address",
      "o2_recipe",
    ]) {
      expect(tableAttrs, `table alias ${alias} must ride as an attribute`).toContain(alias);
    }
    const indexAttrs = config.match(
      /body_column: index_name\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "index_name",
      "schema_name",
      "table_name",
      "idx_scan",
      "index_bytes",
      "is_unique",
      "server_address",
      "o2_recipe",
    ]) {
      expect(indexAttrs, `index alias ${alias} must ride as an attribute`).toContain(alias);
    }
  });

  // A '#' in the password truncates a sqlserver:// URL at the fragment, and every scrape fails.
  it("uses the key-value DSN with the encryption keys on every receiver, never the URL form", () => {
    const config = configOf();
    const datasources = [...config.matchAll(/^\s*datasource: .+$/gm)].map((m) => m[0]);
    expect(datasources).toHaveLength(6);
    for (const ds of datasources) {
      expect(ds).not.toContain("sqlserver://");
      expect(ds).toContain("server={host};port={port}");
      expect(ds).toContain("encrypt=true;TrustServerCertificate=true");
      expect(ds).toContain("user id=${env:MSSQL_USER};password=${env:MSSQL_PASSWORD}");
    }
  });

  it("ships the receiver's activity, top-query and plan events on, spelled out", () => {
    const config = configOf();
    expect(config).toContain("sqlserver/dbm_events:");
    expect(config).toContain("db.server.query_sample: { enabled: true }");
    expect(config).toContain("db.server.top_query: { enabled: true }");
    // events: nested inside the collection blocks is fatal; upstream ships both default-off.
    expect(config).toMatch(/\n {4}events:\n/);
    const receiver = config.slice(config.indexOf("sqlserver/dbm_events:"));
    const receiverBlock = receiver.slice(0, receiver.indexOf("\nprocessors:"));
    // Only the datasource form carries the encryption keys; server/port alone would not.
    expect(receiverBlock).toMatch(/\n {4}datasource: /);
    expect(receiverBlock).not.toMatch(/\n {4}server:/);
    expect(receiverBlock).not.toMatch(/\n {4}endpoint:/);
    expect(receiverBlock).toContain("top_query_count:");
    expect(receiverBlock).not.toContain("lookback_time:");
    // The events carry no o2_recipe tag, so filter/dbm would drop every one.
    expect(config).toMatch(/logs\/dbm_events:\n\s+receivers: \[sqlserver\/dbm_events\]/);
    const eventsProcessors = config.match(/logs\/dbm_events:[\s\S]*?processors: \[([^\]]+)\]/)![1];
    expect(eventsProcessors).toBe("memory_limiter, batch");
    expect(config).not.toContain("transform/");
  });

  it("states the deadlock-text limits and the QUOTED_IDENTIFIER trap", () => {
    const note = String(sqlServerCard(SUBS, gt).steps.find((s) => s.id === "configure")!.note);
    expect(note).toMatch(/whole batch/i);
    expect(note).toMatch(/EXEC/);
    expect(note).toContain("QUOTED_IDENTIFIER");
  });

  it("writes the config via a shell command with the org's exporter filled in", () => {
    const configure = sqlServerCard(SUBS, gt).steps.find((s) => s.id === "configure")!;
    const unix = configure.variants!.find((v) => v.id === "linux-amd64")!.code!;
    expect(unix.lang).toBe("bash");
    expect(unix.raw).toContain("cat > config.yaml <<'EOF'");
    expect(unix.raw).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(unix.raw).toContain(`Basic ${SUBS.token}`);
    expect(unix.masked).toBeDefined();
    expect(unix.masked).not.toContain(SUBS.token);
    const win = configure.variants!.find((v) => v.id === "windows-amd64")!.code!;
    expect(win.lang).toBe("powershell");
    expect(win.raw).toContain("Set-Content -Path config.yaml");
  });

  it("puts host, port and database inputs on the configure step, referenced via placeholders", () => {
    const configure = sqlServerCard(SUBS, gt).steps.find((s) => s.id === "configure")!;
    expect(configure.inputs?.map((i) => i.id)).toEqual(["host", "port", "database"]);
    const raw = configure.variants!.find((v) => v.id === "linux-amd64")!.code!.raw;
    expect(raw).toContain("server={host};port={port}");
    expect(raw).toContain("database={database};");
  });

  it("offers sqlcmd and a SQL client for the login, each with an icon", () => {
    const prepare = sqlServerCard(SUBS, gt).steps.find((s) => s.id === "prepare")!;
    expect(prepare.code).toBeUndefined();
    expect(prepare.variants?.map((v) => v.id)).toEqual(["sqlcmd", "sql-client"]);
    const sqlcmd = prepare.variants!.find((v) => v.id === "sqlcmd")!.code!.raw;
    expect(sqlcmd).toContain("sqlcmd -S {host},{port} -U {adminUser} -d master -b -C <<'SQL'");
    expect(sqlcmd).toContain("CREATE LOGIN [{user}]");
    const gui = prepare.variants!.find((v) => v.id === "sql-client")!.code!;
    expect(gui.lang).toBe("sql");
    expect(gui.raw).not.toContain("sqlcmd");
    expect(prepare.variants!.every((v) => !!v.icon)).toBe(true);
  });

  // VIEW SERVER PERFORMANCE STATE is a syntax error on SQL Server 2016–2019, so a bare GRANT fails the batch there.
  it("grants VIEW SERVER PERFORMANCE STATE only where the server version has it", () => {
    const gui = sqlServerCard(SUBS, gt)
      .steps.find((s) => s.id === "prepare")!
      .variants!.find((v) => v.id === "sql-client")!.code!.raw;
    expect(gui).toContain("IF CAST(SERVERPROPERTY('ProductMajorVersion') AS int) >= 16");
    expect(gui).toContain("EXEC('GRANT VIEW SERVER PERFORMANCE STATE TO [{user}]')");
    expect(gui).toContain("GRANT VIEW SERVER STATE TO [{user}];");
    expect(gui).not.toMatch(/^GRANT VIEW SERVER PERFORMANCE STATE/m);
  });

  it("uses the login typed on step 1 in the collector's environment", () => {
    const card = sqlServerCard(SUBS, gt);
    const prepare = card.steps.find((s) => s.id === "prepare")!;
    expect(prepare.inputs?.map((i) => i.id)).toEqual(["user"]);
    const run = card.steps
      .find((s) => s.id === "run")!
      .variants!.find((v) => v.id === "linux-amd64")!.code!.raw;
    expect(run).toContain("MSSQL_USER='{user}'");
    expect(run).toContain("MSSQL_PASSWORD='Change-me-1'");
  });

  it("offers OS-specific install variants plus the two collector containers", () => {
    const install = sqlServerCard(SUBS, gt).steps.find((s) => s.id === "install")!;
    expect(install.code).toBeUndefined();
    expect(install.variants?.map((v) => v.id)).toEqual([
      "linux-amd64",
      "linux-arm64",
      "darwin-arm64",
      "darwin-amd64",
      "windows-amd64",
      "docker",
      "kubernetes",
    ]);
    // The OpenObserve collector build bundles no database receivers, so it is contrib, pinned.
    const linux = install.variants!.find((v) => v.id === "linux-amd64")!;
    expect(linux.code!.raw).toContain("otelcol-contrib_0.158.0_linux_amd64.tar.gz");
    const win = install.variants!.find((v) => v.id === "windows-amd64")!;
    expect(win.code!.lang).toBe("powershell");
    expect(win.code!.raw).toContain("windows_amd64");
  });
});

describe("data-source card registry", () => {
  it("resolves the sqlServer slug", () => {
    expect(hasDataSourceCard("sqlServer")).toBe(true);
    expect(getDataSourceCard("sqlServer", SUBS, gt)?.provider.name).toBe("SQL Server");
  });

  it("returns undefined for an unregistered slug", () => {
    expect(hasDataSourceCard("not-a-real-slug")).toBe(false);
    expect(getDataSourceCard("not-a-real-slug", SUBS, gt)).toBeUndefined();
    expect(getDataSourceCard(undefined, SUBS, gt)).toBeUndefined();
  });
});

describe("SqlServer.vue", () => {
  let wrapper: VueWrapper<any>;

  const createWrapper = () =>
    mount(SqlServer, {
      global: { plugins: [mockStore, mockI18n] },
    });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders the shared setup card for the sqlServer slug", () => {
    wrapper = createWrapper();
    expect(wrapper.findComponent({ name: "SetupCardRenderer" }).exists()).toBe(true);
    // Wrapper tags the card with its own data-test (falls through onto the root).
    expect(wrapper.find('[data-test="data-source-setup-card"]').exists()).toBe(true);
  });

  it("passes the per-org substitutions and SQL Server content to the card", () => {
    wrapper = createWrapper();
    const stub = wrapper.findComponent({ name: "SetupCardRenderer" });
    expect(stub.exists()).toBe(true);

    const subs = stub.props("subs") as Record<string, string>;
    expect(subs.url).toBe("https://test.openobserve.ai");
    expect(subs.org).toBe("test-org");
    // token = base64("email:passcode"), non-empty.
    expect(subs.token).toBeTruthy();

    const content = stub.props("content") as any;
    expect(content.provider.name).toBe("SQL Server");
    const configure = content.steps.find((s: any) => s.id === "configure");
    const unix = configure.variants.find((v: any) => v.id === "linux-amd64");
    expect(unix.code.raw).toContain(`Basic ${subs.token}`);
  });
});
