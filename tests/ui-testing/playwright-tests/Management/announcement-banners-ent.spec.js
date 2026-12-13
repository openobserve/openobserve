const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { AnnouncementBannersPage: Banners } = require('../../pages/generalPages/announcementBannersPage.js');

test.describe.configure({ mode: 'serial' });

const RUN = Math.random().toString(36).slice(2, 8);
const msg = (label) => `E2E-ANN-${RUN} ${label}`;
const created = new Set();
const track = (message) => {
  created.add(message);
  return message;
};

test.describe('Announcement banners (enterprise)', { tag: ['@enterprise', '@announcementBanners'] }, () => {
  test.skip(process.env['ORGNAME'] === '_meta', 'the strip and the 403 check need a test org other than _meta');

  let pm;
  let banners;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    banners = pm.announcementBannersPage;
  });

  // A live critical hides promotions, so each test removes its banners before the next starts.
  const removeCreated = async (page) => {
    const own = new PageManager(page).announcementBannersPage;
    const messages = [...created];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await own.removeByMessages(messages);
        created.clear();
        return;
      } catch (error) {
        testLogger.error(`announcement cleanup attempt ${attempt} failed: ${error.message}`);
      }
    }
  };

  test.afterEach(async ({ page }) => {
    await removeCreated(page);
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await removeCreated(page);
      const left = [...created];
      expect(left.length ? await new PageManager(page).announcementBannersPage.hasAny(left) : false, `banners left behind: ${left}`).toBe(false);
    } finally {
      await context.close();
    }
  });

  test('an Info banner created in settings shows on a normal org page with its link', {
    tag: ['@P0', '@smoke'],
  }, async () => {
    const message = track(msg('info created in the UI'));
    const url = 'https://example.com/status';

    await banners.openList();
    await banners.openNewEditor();
    await banners.fillMessage(message);
    await banners.addLink(0, 'Status page', url);
    await banners.restrictToTestOrg();
    await banners.save();

    await expect(banners.rowFor(message)).toBeVisible();
    expect((await banners.findByMessage(message)).banner.orgs).toEqual([banners.org]);

    const banner = await banners.activeBanner(message);
    expect(banner.ctas[0].url).toBe(url);

    await banners.openAppPage();
    await expect(banners.stripFor('info', message)).toBeVisible();
    const cta = banners.ctaButton(banner.id, 0);
    await expect(cta).toHaveText('Status page');
    await expect(cta).toHaveAttribute('href', url);
  });

  test('a dismissed banner stays hidden after a reload', {
    tag: ['@P1', '@regression'],
  }, async () => {
    const message = track(msg('dismissible'));
    await banners.seedBanner({ message });
    const banner = await banners.activeBanner(message);

    await banners.openAppPage();
    const strip = banners.stripFor('info', message);
    await expect(strip).toBeVisible();
    await banners.dismissButton(banner.id).click();
    await expect(strip).toHaveCount(0);

    await banners.reload();
    await expect(strip).toHaveCount(0);
    await expect(banners.dismissButton(banner.id)).toHaveCount(0);

    const active = await banners.getActive();
    expect(active.banners.some((b) => b.id === banner.id)).toBe(true);
  });

  test('a critical banner has no dismiss button and suppresses a live promotion', {
    tag: ['@P0', '@smoke'],
  }, async () => {
    const critical = track(msg('critical outage'));
    const promo = track(msg('promotion'));
    await banners.seedBanner({ message: promo, variant: 'promo' });
    await banners.seedBanner({ message: critical, variant: 'critical', dismissible: false });
    const { index: promoIndex } = await banners.findByMessage(promo);
    const criticalBanner = await banners.activeBanner(critical);

    await banners.openList();
    await expect(banners.statusBadge(promoIndex)).toHaveText(/hidden/i);

    await banners.openAppPage();
    await expect(banners.stripFor('critical', critical)).toBeVisible();
    await expect(banners.dismissButton(criticalBanner.id)).toHaveCount(0);
    await expect(banners.stripFor('promo', promo)).toHaveCount(0);
  });

  test('editing then deleting a banner round-trips through the list and the API', {
    tag: ['@P1', '@regression'],
  }, async () => {
    const original = track(msg('before edit'));
    const edited = track(msg('after edit'));
    await banners.seedBanner({ message: original, variant: 'warning' });
    const { banner: before } = await banners.findByMessage(original);

    await banners.openList();
    await banners.openEditorFor(original);
    await banners.fillMessage(edited);
    await banners.save();
    await expect(banners.rowFor(edited)).toBeVisible();
    await expect(banners.rowFor(original)).toHaveCount(0);

    const { banner: after } = await banners.findByMessage(edited);
    expect(after.id).toBe(before.id);
    expect(after.variant).toBe('warning');
    const live = await banners.activeBanner(edited);

    await banners.openAppPage();
    await expect(banners.stripFor('warning', edited)).toBeVisible();
    await banners.openList();
    await banners.deleteRow(edited);
    await banners.expectRemovedEverywhere(edited, live.id);
  });

  test('deleting one banner leaves the other banners untouched', {
    tag: ['@P1', '@regression'],
  }, async () => {
    const doomed = track(msg('to delete'));
    const kept = track(msg('to keep'));
    await banners.seedBanner({ message: doomed });
    await banners.seedBanner({ message: kept, variant: 'warning' });
    const doomedLive = await banners.activeBanner(doomed);
    await banners.activeBanner(kept);

    await banners.openList();
    await banners.deleteRow(doomed);
    await banners.expectRemovedEverywhere(doomed, doomedLive.id);

    await expect(banners.stripFor('warning', kept)).toBeVisible();
    expect((await banners.findByMessage(kept)).banner.variant).toBe('warning');
    await banners.openList();
    await expect(banners.rowFor(kept)).toBeVisible();
  });

  test('each severity paints a distinct, readable strip in light and dark', {
    tag: ['@P2', '@regression'],
  }, async () => {
    const variants = { info: msg('look info'), warning: msg('look warning'), promo: msg('look promo') };
    const critical = msg('look critical');
    Object.values(variants).forEach(track);
    track(critical);
    for (const [variant, message] of Object.entries(variants)) await banners.seedBanner({ message, variant });

    await banners.openAppPage();
    const startedDark = await banners.isDark();
    const seen = { light: {}, dark: {} };
    try {
      for (const mode of ['light', 'dark']) {
        await banners.setTheme(mode);
        for (const [variant, message] of Object.entries(variants)) {
          const strip = banners.stripFor(variant, message);
          await expect(strip).toBeVisible();
          const { bg, fg } = await banners.settledPaint(strip);
          expect(Banners.contrast(bg, fg), `${variant} ${mode} contrast`).toBeGreaterThanOrEqual(4.5);
          seen[mode][variant] = bg;
          await banners.shot(strip, `strip-${variant}-${mode}`);
        }
      }

      await banners.seedBanner({ message: critical, variant: 'critical', dismissible: false });
      await banners.reload();
      for (const mode of ['light', 'dark']) {
        await banners.setTheme(mode);
        const strip = banners.stripFor('critical', critical);
        await expect(strip).toBeVisible();
        const { bg, fg } = await banners.settledPaint(strip);
        expect(Banners.contrast(bg, fg), `critical ${mode} contrast`).toBeGreaterThanOrEqual(4.5);
        seen[mode].critical = bg;
        await banners.shot(strip, `strip-critical-${mode}`);
      }
    } finally {
      await banners.setTheme(startedDark ? 'dark' : 'light');
    }

    const crit = seen.light.critical;
    expect(crit.r > crit.g && crit.r > crit.b, `critical is red-dominant in light mode: ${JSON.stringify(crit)}`).toBe(true);

    for (const mode of ['light', 'dark']) {
      const keys = Object.entries(seen[mode]).map(([v, c]) => `${v}:${c.r},${c.g},${c.b}`);
      expect(new Set(keys.map((k) => k.split(':')[1])).size, `distinct ${mode} backgrounds: ${keys}`).toBe(4);
    }
  });

  test('a custom look applies a preset and per-mode hex colours to the preview and the strip', {
    tag: ['@P2', '@regression'],
  }, async () => {
    const message = track(msg('custom colours'));
    const light = '#7A1FA2';
    const dark = '#0B6E4F';
    const teal = { light: '#CCFBF1', dark: '#134E4A' };

    await banners.openList();
    await banners.openNewEditor();
    await banners.fillMessage(message);
    await banners.chooseStyle('custom');

    await banners.presetSwatch('teal').click();
    for (const [mode, hex] of Object.entries(teal)) {
      await expect.poll(async () => (await banners.paintOf(banners.previewBar(mode))).bg, { message: `preset teal ${mode}` })
        .toMatchObject(Banners.hexToRgb(hex));
    }

    await banners.customColorSwatch.click();
    await banners.colorInput('light').fill(light);
    await banners.colorInput('dark').fill(dark);
    for (const [mode, hex] of Object.entries({ light, dark })) {
      await expect.poll(async () => (await banners.paintOf(banners.previewBar(mode))).bg, { message: `preview ${mode}` })
        .toMatchObject(Banners.hexToRgb(hex));
      const { bg, fg } = await banners.paintOf(banners.previewBar(mode));
      expect(Banners.contrast(bg, fg)).toBeGreaterThanOrEqual(4.5);
    }
    await banners.shot(banners.editorPreview, 'editor-preview-custom');
    await banners.restrictToTestOrg();
    await banners.save();
    await expect(banners.rowFor(message)).toBeVisible();

    const stored = (await banners.findByMessage(message)).banner;
    expect(stored.colors).toEqual({ light: light.toUpperCase(), dark: dark.toUpperCase() });

    await banners.openAppPage();
    const startedDark = await banners.isDark();
    try {
      for (const [mode, hex] of Object.entries({ light, dark })) {
        await banners.setTheme(mode);
        const strip = banners.stripFor('info', message);
        await expect(strip).toBeVisible();
        const { bg, fg } = await banners.settledPaint(strip);
        expect(bg, `strip ${mode}`).toMatchObject(Banners.hexToRgb(hex));
        expect(Banners.contrast(bg, fg), `custom ${mode} contrast`).toBeGreaterThanOrEqual(4.5);
        await banners.shot(strip, `strip-custom-${mode}`);
      }
    } finally {
      await banners.setTheme(startedDark ? 'dark' : 'light');
    }
  });

  test('a javascript: link is rejected by the form and by the API', {
    tag: ['@P0', '@regression'],
  }, async () => {
    const message = track(msg('unsafe link'));

    await banners.openList();
    await banners.openNewEditor();
    await banners.fillMessage(message);
    await banners.addLink(0, 'Click', 'javascript:alert(1)');
    expect(await banners.saveAndReportWrite(), 'the form sent no write').toBe(false);
    await expect(banners.linkError(0)).toBeVisible();
    await banners.expectAbsent(message);

    const response = await banners.updateBanners((list) => [
      ...list,
      banners.scoped({ message, ctas: [{ text: 'Click', url: 'javascript:alert(1)' }] }),
    ]);
    await banners.expectRejection(response, 'http');
    await banners.expectAbsent(message);
  });

  test('raw HTML in a message is not rendered as HTML', {
    tag: ['@P0', '@regression'],
  }, async () => {
    const message = track(msg('html <b id="e2e-ann-bold">bold</b> <img src=x onerror="window.__annXss=1">'));
    await banners.seedBanner({ message });

    await banners.openAppPage();
    const strip = banners.stripFor('info', `E2E-ANN-${RUN} html`);
    await expect(strip).toBeVisible();
    await banners.expectNoRenderedHtml(strip);
  });

  test('the announcements config route is 403 outside the meta org', {
    tag: ['@P0', '@smoke'],
  }, async () => {
    const nonMeta = await banners.apiRequest('get', banners.org, '/config');
    expect(nonMeta.status()).toBe(403);

    const nonMetaWrite = await banners.apiRequest('put', banners.org, '/config', { banners: [] });
    expect(nonMetaWrite.status()).toBe(403);

    const meta = await banners.apiRequest('get', '_meta', '/config');
    expect(meta.status()).toBe(200);
  });

  test('saving with an empty message is blocked in the form and by the API', {
    tag: ['@P1', '@regression'],
  }, async () => {
    await banners.openList();
    await banners.openNewEditor();
    expect(await banners.saveAndReportWrite(), 'the form sent no write').toBe(false);
    await expect(banners.fieldError('Enter the message people will see.')).toBeVisible();

    for (const message of ['', '   ']) {
      await banners.expectRejection(await banners.tryAddBanner({ message }), 'must not be empty');
    }
    await banners.expectAbsent('', '   ');
  });

  test('links to non-http(s) addresses inside the message are rejected', {
    tag: ['@P1', '@regression'],
  }, async () => {
    const base = msg('bad markdown link');
    const forms = ['javascript:alert(1)', 'ftp://example.com/f'].map((target) => track(`${base} [x](${target})`));

    for (const form of forms) {
      await banners.openList();
      await banners.openNewEditor();
      await banners.fillMessage(form);
      expect(await banners.saveAndReportWrite(), 'the form sent no write').toBe(false);
      await expect(banners.fieldError('Links in the message must start with http:// or https://.')).toBeVisible();
    }
    await banners.expectAbsent(...forms, base);

    for (const form of forms) {
      await banners.expectRejection(await banners.tryAddBanner({ message: form }), 'links must start with http:// or https://');
    }
    await banners.expectAbsent(...forms, base);
  });

  test('invalid hex colours are refused by the form and the API, 3-digit hex included', {
    tag: ['@P2', '@regression'],
  }, async () => {
    const message = track(msg('bad colour'));

    for (const bad of ['#12', '#GGGGGG', '#fff']) {
      await banners.openList();
      await banners.openNewEditor();
      await banners.fillMessage(message);
      await banners.chooseStyle('custom');
      await banners.customColorSwatch.click();
      await banners.colorInput('light').fill(bad);
      expect(await banners.saveAndReportWrite(), `the form sent no write for ${bad}`).toBe(false);
      await expect(banners.fieldError('Enter a hex color such as #1D4ED8.')).toBeVisible();
    }
    await banners.expectAbsent(message);

    for (const bad of ['#12', '#GGGGGG', '#fff']) {
      await banners.expectRejection(await banners.tryAddBanner({ message, colors: { light: bad, dark: '#0B6E4F' } }), 'must be a hex colour');
    }
    await banners.expectAbsent(message);
  });

  test('a save based on a stale revision gets 409 and does not overwrite newer content', {
    tag: ['@P1', '@regression'],
  }, async () => {
    const kept = track(msg('newer content'));
    const stale = await banners.getConfig();
    await banners.seedBanner({ message: kept });

    const response = await banners.putConfig({ ...stale, banners: [] });
    expect(response.status()).toBe(409);
    expect((await banners.findByMessage(kept)).index).toBeGreaterThanOrEqual(0);
  });

  test('deleting a banner that was already removed shows a conflict message and drops the row', {
    tag: ['@P2', '@regression'],
  }, async () => {
    const message = track(msg('already gone'));
    const witness = track(msg('bystander'));
    await banners.seedBanner({ message });
    await banners.seedBanner({ message: witness });
    const { index } = await banners.findByMessage(message);

    await banners.openList();
    await expect(banners.rowFor(message)).toBeVisible();
    await banners.removeByMessages([message]);
    await banners.deleteRowAt(message, index);

    await expect(banners.conflictToast).toBeVisible();
    await banners.openList();
    await expect(banners.rowFor(witness)).toBeVisible();
    await expect(banners.rowFor(message)).toHaveCount(0);
  });

  test('an end before the start, and an unreadable duration, are refused', {
    tag: ['@P2', '@regression'],
  }, async () => {
    const message = track(msg('bad schedule'));

    const response = await banners.tryAddBanner({
      message,
      starts_at: '2030-01-02T00:00:00Z',
      ends_at: '2030-01-01T00:00:00Z',
    });
    await banners.expectRejection(response, 'ends before it starts');

    await banners.openList();
    await banners.openNewEditor();
    await banners.fillMessage(message);
    await banners.setEndAfter('soon');
    expect(await banners.saveAndReportWrite(), 'the form sent no write').toBe(false);
    await expect(banners.fieldError('Use a span such as 30m, 2h, 3d or 1w.')).toBeVisible();
    await banners.expectAbsent(message);
  });
});
