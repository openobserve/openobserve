// dbmSetupCardPage.js
// Page object for the hosting-aware Database Monitoring setup cards
// (Data sources -> Databases -> Postgres, MySQL, SQL Server, MongoDB).
//
// Selectors verified against:
//   web/src/components/ingestion/setupCard/SetupCardRenderer.vue  (tab bar, steps, inputs)
//   web/src/components/ingestion/setupCard/content/{postgres,mysql,sqlServer,mongodb}.ts (tab ids, step ids, input ids)
//
// Strict selector policy: data-test only; all locators live in the constructor.
//
// Step ids are the base id on `self-hosted` and `<base>-<tab>` on every other
// tab (see `sid` in content/postgres.spec.ts), which is why `stepFor()` builds
// the id rather than hardcoding one per tab.

import { expect } from '@playwright/test';

/** Hosting tab ids, in the order the card renders them. */
export const PG_HOSTINGS = [
  'self-hosted',
  'docker',
  'kubernetes',
  'rds',
  'aurora',
  'cloud-sql',
  'alloydb',
  'azure',
];

export const MYSQL_HOSTINGS = ['self-hosted', 'docker', 'kubernetes', 'rds', 'aurora', 'cloud-sql', 'azure'];

export const MSSQL_HOSTINGS = [
  'self-hosted',
  'docker',
  'kubernetes',
  'rds',
  'azure-sql-database',
  'azure-managed-instance',
  'cloud-sql',
];

export const MONGO_HOSTINGS = ['self-hosted', 'docker', 'kubernetes', 'atlas'];
export const CLICKHOUSE_HOSTINGS = ['self-hosted', 'docker', 'kubernetes', 'cloud'];
// DocumentDB's tabs are where the collector runs, so its first tab, the one with bare step ids, is ec2.
export const DOCUMENTDB_HOSTINGS = ['ec2', 'docker', 'kubernetes'];

const CODE_BLOCK = 'ingestion-setup-code-block';

export class DbmSetupCardPage {
  constructor(page) {
    this.page = page;

    this.card = page.locator('[data-test="data-source-setup-card"]');
    this.hostingTabs = page.locator('[data-test="setup-card-hosting-tabs"]');
    this.hostingDesc = page.locator('[data-test="setup-card-hosting-desc"]');
    this.coverage = page.locator('[data-test="setup-card-coverage"]');
    this.modeToggle = page.locator('[data-test="ai-setup-mode-tabs"]');
    this.modeManual = page.locator('[data-test="ai-setup-mode-manual"]');
    this.modeAuto = page.locator('[data-test="ai-setup-mode-auto"]');
    // "Where will the collector run?" — one card-level picker that drives the "os" variants below.
    this.machines = page.locator('[data-test="setup-card-machines"]');
    this.placementHint = page.locator('[data-test="setup-card-placement-hint"]');

    // Log-file steps: only the tabs where a collector can tail the server log.
    this.autoExplainStep = page.locator('[data-test="ai-step-dbm-auto-explain"]');
  }

  /** A link button the last step renders to a DBM page. */
  stepLink(id) {
    return this.page.locator(`[data-test="ai-step-link-${id}"]`);
  }

  /** Every section divider on the card, in document order; each carries the id of the step it precedes. */
  sections() {
    return this.page.locator('[data-test^="ai-step-section-"]');
  }

  /** The check step carries per-tab ids like every other step; its first variant is the hosting's shell. */
  checkStep(tab) {
    return this.step(tab, 'check');
  }

  hostingTab(id) {
    return this.page.locator(`[data-test="setup-card-hosting-${id}"]`);
  }

  /** One chip of the "what this hosting collects" row; its data-state is yes | no | optional. */
  coverageChip(id) {
    return this.page.locator(`[data-test="setup-card-coverage-${id}"]`);
  }

  /** Every machine the picker offers on the current tab, in display order. */
  async machineIds() {
    return this.machines
      .locator('[data-test^="setup-card-machine-"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-test').replace('setup-card-machine-', '')));
  }

  machine(id) {
    return this.page.locator(`[data-test="setup-card-machine-${id}"]`);
  }

  async selectMachine(id) {
    await this.machine(id).click();
    await this.expectMachineSelected(id);
  }

  // The machine picker is a toggle group, so its pressed state is aria-pressed, not the tab bar's data-state.
  async expectMachineSelected(id) {
    await expect(this.machine(id)).toHaveAttribute('aria-pressed', 'true');
  }

  /** Step id for `base` on `tab` — the base id alone on the card's first tab (self-hosted unless given). */
  static stepId(tab, base, firstTab = 'self-hosted') {
    return tab === firstTab ? base : `${base}-${tab}`;
  }

  step(tab, base, firstTab) {
    return this.page.locator(`[data-test="ai-step-${DbmSetupCardPage.stepId(tab, base, firstTab)}"]`);
  }

  /**
   * The native input behind an OInput inside one step — the wrapper carries the
   * id, the field the `-field` suffix. Scoped to a step because the managed
   * tabs render the same endpoint input on both the role and installer steps.
   */
  inputField(tab, base, id) {
    return this.step(tab, base).locator(`[data-test="ai-input-${id}-field"]`);
  }

  /** The rendered code of a step's code block. */
  stepCode(tab, base) {
    return this.step(tab, base).locator(`[data-test="${CODE_BLOCK}-pre"]`);
  }

  /** `db` is the card's route under /web/ingestion/databases/. */
  async navigate({ org, db = 'postgres', query = {} } = {}) {
    const orgId = org || process.env['ORGNAME'] || 'default';
    const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
    const params = new URLSearchParams({ org_identifier: orgId, ...query });
    await this.page.goto(`${baseUrl}/web/ingestion/databases/${db}?${params}`, {
      timeout: 60000,
    });
    // `load`, never `networkidle` — the SPA holds sockets open.
    await this.page.waitForLoadState('load', { timeout: 20000 });
    await this.hostingTabs.waitFor({ state: 'visible', timeout: 30000 });
  }

  async selectHosting(id) {
    await this.hostingTab(id).click();
    await this.expectHostingSelected(id);
  }

  async expectHostingSelected(id) {
    await expect(this.hostingTab(id)).toHaveAttribute('data-state', 'active');
  }
}
