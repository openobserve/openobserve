// Starter Packs: what each real role can see and do, and what one user leaves for the next.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const sp = require('../utils/starter-packs-api.js');
const testLogger = require('../utils/test-logger.js');

test.describe('Starter Packs · permissions', { tag: ['@enterprise', '@starterPacks'] }, () => {
  // Users and the hosts org are shared, and each test leaves no hosts record behind.
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  const tracker = sp.makeTracker();
  const tag = sp.runTag();
  let org;
  let r2Org;
  const users = {};

  test.beforeAll(async ({ request }) => {
    await sp.expectCatalogAvailable(test, request);

    org = await sp.createOrg(request, `sp_e2e_pm_${tag}`);
    await sp.ingestMetricsTracked(request, tracker, org, sp.hostRows());
    await sp.waitForStreams(request, org, 'metrics', ['system_cpu_time', 'system_memory_usage']);

    for (const [key, role] of [['admin', 'admin'], ['editor', 'editor'], ['viewer', 'viewer'], ['user', 'user'], ['alertonly', 'user']]) {
      users[key] = await sp.createMember(request, tracker, org, `sp_e2e_pm_${key}_${tag}`, role);
    }
    const ro = ['AllowList', 'AllowGet'];
    await sp.createRole(request, org, tracker.roles(org, `sp_e2e_pm_alertonly_${tag}`), [
      ['kv', 'AllowAll'], ['stream', ro], ['summary', 'AllowList'], ['savedviews', 'AllowAll'],
      ['destination', ro], ['template', 'AllowList'], ['metadata', 'AllowList'],
      ['alert', 'AllowAll'], ['afolder', 'AllowAll'], ['dashboard', ro], ['dfolder', ro],
    ], [users.alertonly.email]);

    r2Org = await sp.createOrg(request, `sp_e2e_pr_${tag}`);
    await sp.ingestLogs(request, r2Org, 'default', sp.plainLogs());
    tracker.streams(r2Org, { name: 'default', type: 'logs' });
    await sp.ingestMetricsTracked(request, tracker, r2Org, [sp.metric('k8s_pod_cpu_usage', 'gauge', { k8s_cluster: 'c1', k8s_pod_name: 'x' }, 1, Date.now() * 1000)]);
    await sp.waitForStreams(request, r2Org, 'metrics', ['k8s_pod_cpu_usage']);
    users.r2user = await sp.createMember(request, tracker, r2Org, `sp_e2e_pm_r2user_${tag}`, 'user');
    testLogger.info('Permissions orgs and users ready', { org, r2Org });
  });

  test.afterAll(async ({ request }) => {
    for (const o of [org, r2Org].filter(Boolean)) await sp.trackPackObjects(request, tracker, o);
    if (org) {
      for (const d of await sp.listDashboards(request, org)) {
        if (d.title === 'Host Metrics') tracker.dashboards(org, { id: d.id, folder: 'default' });
      }
    }
    await tracker.cleanup(request);
  });

  test('A setup an alerts-only role could not finish stops with its dashboard not made, and an admin can finish it', { tag: ['@P1'] }, async ({ browser, request }) => {
    testLogger.info('Alerts-only member starts the Hosts setup');
    const starter = await sp.packSession(browser, users.alertonly);
    let stopped;
    try {
      await starter.packs.gotoHome(org);
      await expect(starter.packs.chip, 'the member is offered starter packs').toBeVisible({ timeout: 90_000 });
      await starter.packs.openReview(org, 'hosts', { navigate: false });
      await starter.packs.submitBtn.click();
      stopped = await sp.waitForRecordTracked(request, tracker, org, 'hosts', 'incomplete', 120_000);
    } finally {
      await starter.context.close();
    }
    const created = stopped.items.filter((i) => i.status === 'created');
    expect(created.some((i) => i.kind === 'alert'), `alerts made before the stop: ${JSON.stringify(stopped.items.map((i) => [i.kind, i.status]))}`).toBe(true);
    const stoppedDash = stopped.items.find((i) => i.kind === 'dashboard');
    expect(stoppedDash, 'dashboard item in the stopped record').toBeTruthy();
    expect(['failed', 'pending']).toContain(stoppedDash.status);

    testLogger.info('Admin finishes the stopped setup');
    const admin = await sp.packSession(browser, users.admin);
    try {
      await admin.packs.openPack(org, 'hosts');
      await expect(admin.packs.retryBtn.or(admin.packs.finishBtn).first()).toBeVisible({ timeout: 60_000 });
      expect(await admin.packs.retry()).toBe('ready');
    } finally {
      await admin.context.close();
    }
    const done = await sp.waitForRecordTracked(request, tracker, org, 'hosts');
    expect(done.installId).toBe(stopped.installId);
    const dash = done.items.find((i) => i.kind === 'dashboard');
    expect(dash?.status).toBe('created');
    expect((await sp.getDashboard(request, org, dash.id, dash.folderId)).status).toBe(200);
    await sp.disposePack(request, org, 'hosts');
  });

  test('Two users setting up at once: the second is told who is setting it up, and one dashboard is made', { tag: ['@P1'] }, async ({ browser, request }) => {
    const before = (await sp.listDashboards(request, org)).filter((d) => d.title === 'Host Metrics').length;
    const admin = await sp.packSession(browser, users.admin);
    const editor = await sp.packSession(browser, users.editor);
    try {
      await admin.packs.openReview(org, 'hosts');
      await editor.packs.openReview(org, 'hosts');

      const editorWrites = editor.packs.recordWrites();
      const hold = await admin.packs.holdFirstAlertCreate();
      await admin.packs.submitBtn.click();
      await hold.reached;
      testLogger.info('Admin run held; editor presses Set up');
      await editor.packs.submitBtn.click();
      await expect(editor.packs.drawerSummary, 'the editor is told the admin is setting it up').toHaveText(editor.packs.busyByText(users.admin.email), { timeout: 30_000 });
      await expect(editor.packs.runningBtn).toHaveCount(0);
      hold.release();
      expect(await admin.packs.waitForOutcome()).toBe('ready');
      expect(editor.packs.objectCreates(editorWrites)).toEqual([]);
    } finally {
      await admin.context.close();
      await editor.context.close();
    }

    const made = (await sp.listDashboards(request, org)).filter((d) => d.title === 'Host Metrics');
    made.forEach((d) => tracker.dashboards(org, { id: d.id, folder: 'default' }));
    expect(made.length - before).toBe(1);
    await expect.poll(async () => (await sp.packRecords(request, org, 'hosts')).length, { timeout: 30_000 }).toBe(1);
    await sp.disposePackTracked(request, tracker, org, 'hosts');
  });

  test('An install record with a future updatedAt does not lock the pack for an admin', { tag: ['@P1'] }, async ({ browser, request }) => {
    const installId = sp.randomUUID();
    const key = tracker.kv(org, sp.recordKey('hosts', installId));
    const now = Date.now() * 1000;
    const record = {
      packId: 'hosts', installId, runId: sp.randomUUID(), status: 'installing', installedBy: users.editor.email, version: '1.1.0',
      installedAt: now, updatedAt: now + 24 * 3600 * 1_000_000,
      items: [{ kind: 'folder', itemId: 'alerts', status: 'pending', attempted: false }],
    };
    expect((await sp.kvPut(request, org, key, record, users.editor)).status).toBe(200);
    testLogger.info('Seeded a future-dated install record', { installId });

    const admin = await sp.packSession(browser, users.admin);
    try {
      await admin.packs.openPack(org, 'hosts');
      await expect(admin.packs.finishBtn).toBeVisible({ timeout: 30_000 });
      await expect(admin.packs.drawerSummary).toHaveText(admin.packs.startedByText(users.editor.email));
    } finally {
      await admin.context.close();
      await sp.kvDelete(request, org, key);
    }
  });

  test('After an admin signs out, the next user in the same browser sees none of their packs or streams', { tag: ['@P0'] }, async ({ browser, request }) => {
    const { context, page, packs } = await sp.packSession(browser, users.admin);
    try {
      await packs.bypassCatalogCache();
      await packs.gotoHome(org);
      await packs.openPopup();
      await expect(packs.listStreamChips.first()).toBeVisible({ timeout: 30_000 });
      const adminStreams = (await packs.listStreamChips.allInnerTexts()).map((t) => t.trim().split(/\s+/)[0]).filter(Boolean);
      expect(adminStreams.length).toBeGreaterThan(0);
      const adminKeys = await packs.starterPackStorageKeys(users.admin.email);
      expect(adminKeys.length).toBeGreaterThan(0);

      testLogger.info('Admin signs out; next user signs in', { adminKeys: adminKeys.length });
      await packs.closePopup();
      await packs.signOut();
      expect(await packs.nonEmptyStorageKeys(adminKeys)).toEqual([]);

      await sp.signIn(page, users.user);
      await packs.gotoHome(org);
      // The banner shows only once Home has answered for this user, so the text check never reads a skeleton.
      await expect(packs.homeAskAdminBanner).toBeVisible({ timeout: 60_000 });
      await expect(packs.chip).toBeVisible();
      await packs.openPopup();
      await expect(packs.railRows.first()).toBeVisible({ timeout: 30_000 });
      const visible = await packs.pageText();
      for (const stream of adminStreams) expect(visible, `admin stream ${stream} shown to the next user`).not.toContain(stream);
    } finally {
      await context.close();
    }
  });

  test('A Viewer pressing Set up gets the access notice at once, and nothing is created', { tag: ['@P0'] }, async ({ browser, request }) => {
    const viewer = await sp.packSession(browser, users.viewer);
    try {
      await viewer.packs.openReview(org, 'hosts');
      testLogger.info('Viewer presses Set up');
      const writes = viewer.packs.recordWrites();
      await viewer.packs.submitBtn.click();
      // The claim is the first write, so the refusal does not wait for the planning reads.
      await expect(viewer.packs.accessNotice).toBeVisible({ timeout: 10_000 });
      await expect(viewer.packs.submitBtn).toBeVisible();
      await expect(viewer.packs.runningBtn).toHaveCount(0);
      expect(writes[0]).toMatchObject({ method: 'POST', status: 403 });
      expect(writes[0].url).toMatch(viewer.packs.packClaimUrl('hosts'));
      expect(viewer.packs.nonKvWrites(writes)).toEqual([]);
    } finally {
      await viewer.context.close();
    }
    expect(await sp.packRecords(request, org, 'hosts')).toEqual([]);
  });

  test('A member with no permissions is told on Home that they have no access', { tag: ['@P1'] }, async ({ browser, request }) => {
    const user = await sp.packSession(browser, users.r2user);
    try {
      testLogger.info('No-permission member opens Home');
      await user.packs.gotoHome(r2Org);
      await expect(user.packs.homeAskAdminBanner).toBeVisible({ timeout: 60_000 });
      await expect(user.packs.homeAskAdminBanner).toContainText(/Ask an admin/);
    } finally {
      await user.context.close();
    }
  });

  test('Root is offered the one pack the second org\'s streams match', { tag: ['@P0'] }, async ({ browser }) => {
    const root = await sp.packSession(browser);
    try {
      await root.packs.gotoHome(r2Org);
      await root.packs.waitForChip();
      testLogger.info('Root sees the chip; reading its count');
      await expect.poll(() => root.packs.chipNumber(), { timeout: 30_000 }).toBe(1);
    } finally {
      await root.context.close();
    }
  });

  test('A member with no permissions is not offered packs whose match was refused', { tag: ['@P1'] }, async ({ browser, request }) => {
    const user = await sp.packSession(browser, users.r2user);
    try {
      await user.packs.gotoHome(r2Org);
      await expect(user.packs.chip, 'the member is offered starter packs').toBeVisible({ timeout: 90_000 });
      const userCount = await user.packs.settledChipNumber();
      await user.packs.openPopup();
      await expect(user.packs.railRows.first()).toBeVisible({ timeout: 30_000 });
      const hostsRows = await user.packs.row('hosts').count();
      testLogger.info('Offer seen by the no-permission member', { userCount, hostsRows });
      // useHomePacks.ts saves a 'forbidden' pack among the offered sources the chip counts.
      test.fail(true, 'o2-enterprise#3718 item 2');
      expect({ userCount, hostsRows }).toEqual({ userCount: 1, hostsRows: 0 });
    } finally {
      await user.context.close();
    }
  });

  test('On the AI Home tab, a member with no permissions is offered no pack to set up', { tag: ['@P1'] }, async ({ browser, request }) => {
    const user = await sp.packSession(browser, users.r2user);
    try {
      sp.skipOrFail(test, !(await user.packs.gotoAiHome(r2Org)), sp.AI_TAB_ABSENT);
      sp.skipOrFail(test, !(await sp.waitForStreamStats(request, r2Org, 'metrics', ['k8s_pod_cpu_usage'])), sp.NO_STREAM_STATS);
      await user.packs.gotoHome(r2Org);
      // Overview's ask-admin banner proves Home has answered for this user, so the AI checks below never read an offer not yet rendered.
      await expect(user.packs.homeAskAdminBanner).toBeVisible({ timeout: 90_000 });
      testLogger.info('Home answered; switching to the AI tab');
      await user.packs.switchToAiTab();
      await expect(user.packs.aiOfferLoading).toHaveCount(0, { timeout: 60_000 });
      await expect(user.packs.aiPackAny('kubernetes')).toHaveCount(0);
      await expect(user.packs.aiReviewCards).toHaveCount(0);
    } finally {
      await user.context.close();
    }
  });

  // o2-enterprise#3645: a Viewer is offered Set up, but must be refused at once with nothing written.
  test('On the AI Home tab, a Viewer is offered Set up, is refused at once, and nothing is written', { tag: ['@P0'] }, async ({ browser, request }) => {
    const recordsBefore = (await sp.packRecords(request, org, 'hosts')).length;
    const viewer = await sp.packSession(browser, users.viewer);
    const writes = viewer.packs.recordWrites();
    try {
      sp.skipOrFail(test, !(await viewer.packs.gotoAiHome(org)), sp.AI_TAB_ABSENT);
      sp.skipOrFail(test, !(await sp.waitForStreamStats(request, org, 'metrics', ['system_cpu_time'])), sp.NO_STREAM_STATS);
      await viewer.packs.gotoAiHome(org);
      const card = viewer.packs.aiPackCard('hosts');
      await expect(card, 'the Viewer is offered the Hosts card').toBeVisible({ timeout: 60_000 });
      await expect(viewer.packs.aiAskAdmin('hosts')).toHaveCount(0);
      await card.click();
      await expect(viewer.packs.submitBtn).toBeEnabled({ timeout: 90_000 });
      testLogger.info('Viewer presses Set up from the AI Home card');
      await viewer.packs.submitBtn.click();
      await expect(viewer.packs.accessNotice).toBeVisible({ timeout: 10_000 });
      await expect(viewer.packs.runningBtn).toHaveCount(0);
      const claims = viewer.packs.packClaims(writes, 'hosts');
      expect(claims.filter((w) => w.status < 400), 'setup claims that succeeded for the Viewer').toEqual([]);
      expect(viewer.packs.nonKvWrites(writes), 'objects the Viewer tried to create').toEqual([]);
    } finally {
      await viewer.context.close();
    }
    expect((await sp.packRecords(request, org, 'hosts')).length).toBe(recordsBefore);
  });
});
