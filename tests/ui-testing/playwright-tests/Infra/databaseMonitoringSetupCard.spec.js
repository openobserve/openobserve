// databaseMonitoringSetupCard.spec.js
// E2E tests for the hosting-aware Postgres setup card
// (Data sources -> Databases -> Postgres), the DBM onboarding entry point.
//
// WHAT THESE COVER, AND WHY THESE
// -------------------------------
//   P0 tabs       One tab per hosting, the first selected. A card that opens on
//                 nothing, or drops a tab, sends every user down the wrong path.
//   P0 log steps  Deadlock and auto_explain capture read the server log file.
//                 Managed hostings (RDS, Aurora, Cloud SQL, AlloyDB, Azure)
//                 expose no file, so those steps MUST NOT render there — a user
//                 who follows them gets a collector that reports healthy and
//                 ingests nothing. Self-hosted must still show them.
//   P0 installer  Kubernetes-hosted Postgres has no one-command path (the
//                 installer cannot run in a cluster), so the Auto/Manual toggle
//                 hides and the manual steps are what the user sees.
//   P1 deep link  `?hosting=<id>` pre-selects a tab, so docs and support can
//                 link straight to a hosting.
//   P1 inputs     The endpoint typed on a managed tab flows into the psql
//                 command, and the role name typed on step 1 into every later
//                 command; a stale command is the most-copied wrong thing.
//   P1 links      The last step opens the DBM pages it names, in the same org.
//   P0 machine    "Where will the collector run?" is asked once, at the top.
//                 install.sh only runs on Linux/macOS, so picking Windows must
//                 disable the Automatic path and show the Windows install
//                 command; a Kubernetes-hosted database pre-selects the
//                 in-cluster collector.
//
// DATA DEPENDENCY: none. The card is static content; nothing is ingested.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { PG_HOSTINGS } = require('../../pages/dbmPages/dbmSetupCardPage.js');

test.describe('Database Monitoring — Postgres setup card', () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let card;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    card = pm.dbmSetupCardPage;
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('P0: renders one tab per hosting, with the first selected and described', {
    tag: ['@dbm', '@ingestion', '@smoke', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    for (const id of PG_HOSTINGS) {
      await expect(card.hostingTab(id)).toBeVisible();
    }
    await card.expectHostingSelected(PG_HOSTINGS[0]);
    await expect(card.hostingDesc).not.toBeEmpty();
  });

  test('P0: the Azure tab separates the collector from the ARM-template pipeline with sections', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate({ query: { hosting: 'azure' } });
    await card.expectHostingSelected('azure');
    // Automatic is the default, so the collector section opens on the one-command installer.
    const sections = card.sections();
    await expect(sections).toHaveCount(4);
    const ids = await sections.evaluateAll((els) => els.map((el) => el.getAttribute('data-test')));
    expect(ids).toEqual([
      'ai-step-section-prepare-azure',
      'ai-step-section-quick-install-azure',
      'ai-step-section-azure-logs-params',
      'ai-step-section-verify-dbm',
    ]);
    await expect(sections.nth(2)).toContainText('no collector needed');
  });

  test('P0: self-hosted shows the log-file steps and the Auto/Manual toggle', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await card.expectHostingSelected('self-hosted');
    await expect(card.modeToggle).toBeVisible();
    await expect(card.autoExplainStep).toBeVisible();
    await expect(card.checkStep('self-hosted')).toBeVisible();
    await expect(card.stepCode('self-hosted', 'check')).toContainText('log_directory');
  });

  test('P0: RDS hides the log-file steps and says why', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await card.selectHosting('rds');
    await expect(card.autoExplainStep).toHaveCount(0);
    await expect(card.checkStep('self-hosted')).toHaveCount(0);
    await expect(card.checkStep('rds')).toBeVisible();
    await expect(card.stepCode('rds', 'check')).not.toContainText('log_line_prefix');
    await expect(card.hostingDesc).toContainText('log file');
  });

  test('P0: Kubernetes has no installer path, so the mode toggle is hidden', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await card.selectHosting('kubernetes');
    await expect(card.modeToggle).toHaveCount(0);
    await expect(card.step('kubernetes', 'quick-install')).toHaveCount(0);
    await expect(card.step('kubernetes', 'install')).toBeVisible();
  });

  test('P1: ?hosting= opens the card on that tab', {
    tag: ['@dbm', '@ingestion', '@P1', '@all'],
  }, async () => {
    await card.navigate({ query: { hosting: 'rds' } });
    await card.expectHostingSelected('rds');
    await expect(card.checkStep('rds')).toBeVisible();
  });

  test('P0: picking Windows disables Automatic and shows the Windows install command', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await expect(card.machines).toBeVisible();
    await expect(card.placementHint).not.toBeEmpty();
    await card.selectMachine('windows-amd64');
    await expect(card.modeAuto).toBeDisabled();
    await expect(card.step('self-hosted', 'install')).toBeVisible();
    await expect(card.stepCode('self-hosted', 'install')).toContainText('windows');
  });

  test('P0: a Docker-hosted database pre-selects the Docker collector and offers no Kubernetes one', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await card.selectHosting('docker');
    await card.expectMachineSelected('docker');
    await expect(card.machine('kubernetes')).toHaveCount(0);
    await expect(card.modeAuto).toBeDisabled();
  });

  test('P0: a Kubernetes-hosted database pre-selects the in-cluster collector', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate({ query: { hosting: 'kubernetes' } });
    await card.expectMachineSelected('kubernetes');
    await expect(card.placementHint).toContainText('cluster');
    await expect(card.stepCode('kubernetes', 'install')).toContainText('kubectl');
  });

  test('P1: the RDS endpoint typed into the role step flows into its psql command', {
    tag: ['@dbm', '@ingestion', '@P1', '@all'],
  }, async () => {
    await card.navigate({ query: { hosting: 'rds' } });
    const endpoint = 'orders.abc123.eu-west-1.rds.amazonaws.com';
    await card.inputField('rds', 'prepare', 'rdsHost').fill(endpoint);
    const code = card.stepCode('rds', 'prepare');
    await expect(code).toContainText(`host=${endpoint}`);
    await expect(code).toContainText('sslmode=require');
  });

  test('P1: the monitoring role typed on step 1 becomes PGUSER in the run command', {
    tag: ['@dbm', '@ingestion', '@P1', '@all'],
  }, async () => {
    await card.navigate();
    await card.modeManual.click();
    await card.inputField('self-hosted', 'prepare', 'user').fill('o2_monitor');
    await expect(card.stepCode('self-hosted', 'prepare')).toContainText('CREATE ROLE o2_monitor');
    await expect(card.stepCode('self-hosted', 'run')).toContainText("PGUSER='o2_monitor'");
    await expect(card.stepCode('self-hosted', 'check')).toContainText("rolname = 'o2_monitor'");
  });

  test('P0: the coverage row says which signals each hosting collects', {
    tag: ['@dbm', '@ingestion', '@P0', '@all'],
  }, async () => {
    await card.navigate();
    await expect(card.coverage).toBeVisible();
    await expect(card.coverageChip('deadlocks')).toHaveAttribute('data-state', 'yes');
    await card.selectHosting('rds');
    await expect(card.coverageChip('deadlocks')).toHaveAttribute('data-state', 'no');
    await expect(card.coverageChip('activity')).toHaveAttribute('data-state', 'yes');
  });

  test('P1: the last step links to the Activity page and keeps the org', {
    tag: ['@dbm', '@ingestion', '@P1', '@all'],
  }, async ({ page }) => {
    await card.navigate();
    const link = card.stepLink('activity');
    await link.scrollIntoViewIfNeeded();
    await link.click();
    await expect(page).toHaveURL(/\/web\/infra\/databases\/activity\?org_identifier=/);
  });
});
