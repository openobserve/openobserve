// databaseMonitoringSetupCards.spec.js
// E2E tests for the hosting-aware MySQL, SQL Server and MongoDB setup cards
// (Data sources -> Databases -> MySQL / SQL Server / MongoDB). The Postgres card
// has its own spec (databaseMonitoringSetupCard.spec.js); these share its page object.
//
// WHAT THESE COVER, AND WHY THESE
// -------------------------------
//   P0 tabs       One tab per hosting, the first selected and described.
//   P0 machines   Each tab offers only the machines that can run its collector,
//                 and pre-selects the one it names (Docker, in-cluster, Windows
//                 for a self-hosted SQL Server).
//   P0 coverage   The chip row says what a hosting cannot deliver before the user
//                 picks it: no deadlocks on MySQL RDS (no error log) or Azure SQL
//                 Database (no system_health), no activity on any MongoDB tab.
//   P0 Windows    install.sh runs only on Linux/macOS, so a Windows collector
//                 disables the Automatic path.
//   P1 inputs     The monitoring login typed on the prepare step reaches the run
//                 command, and the collector name the Docker run command.
//   P1 installer  A managed MySQL tab installs with --log-path=none, so the
//                 installer never tails another server's error log.
//   P1 links      The verify step opens the page it names, in the same org.
//
// DATA DEPENDENCY: none. The cards are static content; nothing is ingested.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  MYSQL_HOSTINGS,
  MSSQL_HOSTINGS,
  MONGO_HOSTINGS,
} = require('../../pages/dbmPages/dbmSetupCardPage.js');

const DESKTOP = ['linux-amd64', 'linux-arm64', 'darwin-arm64', 'darwin-amd64', 'windows-amd64'];

const CARDS = [
  {
    db: 'mysql',
    name: 'MySQL',
    hostings: MYSQL_HOSTINGS,
    userEnv: 'MYSQL_USER',
    link: { id: 'activity', url: /\/web\/infra\/databases\/activity\?org_identifier=/ },
    linkTab: 'self-hosted',
    chips: [
      ['self-hosted', 'deadlocks', 'yes'],
      ['rds', 'deadlocks', 'no'],
      ['rds', 'activity', 'yes'],
    ],
  },
  {
    db: 'sqlserver',
    name: 'SQL Server',
    hostings: MSSQL_HOSTINGS,
    userEnv: 'MSSQL_USER',
    link: { id: 'activity', url: /\/web\/infra\/databases\/activity\?org_identifier=/ },
    linkTab: 'self-hosted',
    chips: [
      ['self-hosted', 'deadlocks', 'yes'],
      ['azure-sql-database', 'deadlocks', 'no'],
      ['azure-managed-instance', 'deadlocks', 'yes'],
    ],
  },
  {
    db: 'mongodb',
    name: 'MongoDB',
    hostings: MONGO_HOSTINGS,
    userEnv: 'MONGODB_USER',
    link: { id: 'metrics', url: /\/web\/metrics\?.*org_identifier=/ },
    linkTab: 'self-hosted',
    chips: MONGO_HOSTINGS.map((tab) => [tab, 'activity', 'no']),
  },
];

// Machines per tab: self-hosted offers every desktop OS plus Docker, a Docker tab leads with Docker,
// a Kubernetes tab offers the cluster and Linux, and a managed tab every machine.
const MACHINES = {
  'self-hosted': { ids: [...DESKTOP, 'docker'] },
  docker: { ids: ['docker', ...DESKTOP], selected: 'docker' },
  kubernetes: { ids: ['kubernetes', 'linux-amd64', 'linux-arm64'], selected: 'kubernetes' },
  managed: { ids: [...DESKTOP, 'docker', 'kubernetes'] },
};
const machinesFor = (db, tab) => {
  if (db === 'sqlserver' && tab === 'self-hosted') return { ...MACHINES[tab], selected: 'windows-amd64' };
  return MACHINES[tab] ?? MACHINES.managed;
};

for (const c of CARDS) {
  test.describe(`Database Monitoring — ${c.name} setup card`, () => {
    test.describe.configure({ mode: 'parallel' });
    let card;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      card = new PageManager(page).dbmSetupCardPage;
    });

    test.afterEach(async ({}, testInfo) => {
      testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test(`P0: ${c.db} renders one tab per hosting, with the first selected and described`, {
      tag: ['@dbm', '@ingestion', '@smoke', '@P0', '@all'],
    }, async () => {
      await card.navigate({ db: c.db });
      for (const id of c.hostings) await expect(card.hostingTab(id)).toBeVisible();
      await card.expectHostingSelected(c.hostings[0]);
      await expect(card.hostingDesc).not.toBeEmpty();
    });

    test(`P0: ${c.db} offers each tab's machines and pre-selects its default`, {
      tag: ['@dbm', '@ingestion', '@P0', '@all'],
    }, async () => {
      await card.navigate({ db: c.db });
      for (const tab of c.hostings) {
        await card.selectHosting(tab);
        const want = machinesFor(c.db, tab);
        await expect.poll(() => card.machineIds()).toEqual(want.ids);
        if (want.selected) await card.expectMachineSelected(want.selected);
      }
    });

    test(`P0: ${c.db} coverage chips say what each hosting cannot collect`, {
      tag: ['@dbm', '@ingestion', '@P0', '@all'],
    }, async () => {
      await card.navigate({ db: c.db });
      for (const [tab, chip, state] of c.chips) {
        await card.selectHosting(tab);
        await expect(card.coverageChip(chip)).toHaveAttribute('data-state', state);
      }
    });

    test(`P0: ${c.db} disables Automatic for a Windows collector`, {
      tag: ['@dbm', '@ingestion', '@P0', '@all'],
    }, async () => {
      await card.navigate({ db: c.db });
      await card.selectMachine('linux-amd64');
      await expect(card.modeAuto).toBeEnabled();
      await card.selectMachine('windows-amd64');
      await expect(card.modeAuto).toBeDisabled();
    });

    test(`P1: ${c.db} carries the monitoring login from the prepare step into the run command`, {
      tag: ['@dbm', '@ingestion', '@P1', '@all'],
    }, async () => {
      await card.navigate({ db: c.db });
      await card.selectMachine('linux-amd64');
      await card.modeManual.click();
      await card.inputField('self-hosted', 'prepare', 'user').fill('o2_monitor');
      await expect(card.stepCode('self-hosted', 'run')).toContainText(`${c.userEnv}='o2_monitor'`);
    });

    test(`P1: ${c.db} names the Docker collector from its input`, {
      tag: ['@dbm', '@ingestion', '@P1', '@all'],
    }, async () => {
      await card.navigate({ db: c.db, query: { hosting: 'docker' } });
      await card.expectMachineSelected('docker');
      const code = card.stepCode('docker', 'run');
      await expect(code).toContainText(`--name o2-${c.db}-collector`);
      await card.inputField('docker', 'run', 'collectorName').fill('orders-collector');
      await expect(code).toContainText('--name orders-collector');
    });

    test(`P1: ${c.db} verify link opens its page in the same org`, {
      tag: ['@dbm', '@ingestion', '@P1', '@all'],
    }, async ({ page }) => {
      await card.navigate({ db: c.db, query: { hosting: c.linkTab } });
      const link = card.stepLink(c.link.id).first();
      await link.scrollIntoViewIfNeeded();
      await link.click();
      await expect(page).toHaveURL(c.link.url);
    });
  });
}

test.describe('Database Monitoring — MySQL installer on a managed host', () => {
  test('P1: the RDS installer tails no log, the self-hosted one keeps its log path', {
    tag: ['@dbm', '@ingestion', '@P1', '@all'],
  }, async ({ page }) => {
    const card = new PageManager(page).dbmSetupCardPage;
    await card.navigate({ db: 'mysql' });
    await card.selectMachine('linux-amd64');
    await expect(card.stepCode('self-hosted', 'quick-install')).toContainText('--log-path=');
    await expect(card.stepCode('self-hosted', 'quick-install')).not.toContainText('--log-path=none');
    await card.selectHosting('rds');
    await expect(card.stepCode('rds', 'quick-install')).toContainText('--log-path=none');
  });
});
