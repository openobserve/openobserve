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

// Enterprise only: the catalog route answers 403 on OSS, so every spec using this page guards on it.

import { expect } from '@playwright/test';
const packStrings = require('../../../../web/src/locales/languages/en-US.json').starterPacks;

// Under the specs' 5-minute test cap, which waitForOutcome's two waits must fit in.
const SETUP_TIMEOUT = 120_000;
const PACK_WRITE_URL = /\/(kv|dashboards|alerts|folders|savedviews)\b/;
const OBJECT_CREATE_URL = /\/(dashboards|alerts)\b/;
const KV_URL = /\/kv\//;
const API_URL = /\/api\//;
const ALERT_CREATE_URL = /\/api\/v2\/[^/]+\/alerts(\?|$)/;
const ALERT_FOLDERS_URL = /\/api\/v2\/[^/]+\/folders\/alerts/;
const CATALOG_URL = '**/starter_packs/catalog';
const ALERT_DETAIL_URL = /\/alerts\/detail\/[^/?]+/;
const dashboardViewUrl = (dashId) => new RegExp(`/dashboards/view\\?.*dashboard=${dashId}`);
const packClaimUrl = (packId) => new RegExp(`/kv/starter_pack\\.${packId}\\.`);

export class StarterPacksPage {
  constructor(page) {
    this.page = page;
    this.chip = page.locator('[data-test="header-starter-packs-btn"]');
    this.chipCount = this.chip.locator('[data-test="header-starter-packs-count"]');
    this.popup = page.locator('[data-test="starter-pack-popup"]');
    this.popupCloseBtn = page.locator('[data-test="starter-pack-popup-close-btn"]');
    this.primaryBtn = page.locator('[data-test="starter-pack-list-primary-btn"]');
    this.listStreamChips = page.locator('[data-test="starter-pack-list-stream-chip"]');
    this.listEmpty = page.locator('[data-test="starter-pack-list-empty"]');
    this.railRows = page.locator('[data-test="starter-pack-list-rail"] [role="option"]');
    this.drawer = page.locator('[data-test="starter-pack-drawer"]');
    this.drawerSummary = page.locator('[data-test="starter-pack-drawer-summary"]');
    this.viewRowsFailed = page.locator('[data-test="starter-pack-view-row-failed"]');
    this.submitBtn = page.locator('[data-test="starter-pack-drawer-submit-btn"]');
    this.readyTitle = page.locator('[data-test="starter-pack-ready-title"]');
    this.retryBtn = page.locator('[data-test="starter-pack-progress-retry-btn"]');
    this.finishBtn = page.locator('[data-test="starter-pack-progress-finish-btn"]');
    this.runningBtn = page.locator('[data-test="starter-pack-progress-running-btn"]');
    this.openDashboardBtn = page.locator('[data-test="starter-pack-drawer-open-btn"]');
    this.viewGroupTitle = page.locator('[data-test="starter-pack-view-group-title"]');
    this.viewDashboardGroup = page.locator('[data-test="starter-pack-view-group-dashboard"]');
    this.viewDashboardOpen = this.viewDashboardGroup.locator('[data-test="starter-pack-view-group-open"]');
    this.viewGroupAlert = page.locator('[data-test="starter-pack-view-group-alert"]');
    this.viewAlertRows = page.locator('[data-test="starter-pack-view-alert-row"]');
    this.viewRowNames = this.viewAlertRows.locator('span.font-medium');
    this.viewOrdinaryNote = page.locator('[data-test="starter-pack-view-ordinary"]');
    this.useAllBtn = page.locator('[data-test="starter-pack-repair-use-all-btn"]');
    // Packs no longer offer Undo or Remove, so any such control is a regression.
    this.undoOrRemove = page.locator('[data-test^="starter-pack"][data-test*="undo"], [data-test^="starter-pack"][data-test*="remove"]')
      .or(this.drawer.getByRole('button', { name: /^(Undo|Remove)\b/i }));
    this.accessNotice = page.locator('[data-test="access-action-error"]');
    this.homeAskAdminBanner = page.locator('[data-test="home-pack-ask-admin"]');
    this.homeTabBar = page.locator('[data-test="home-tab-bar"]');
    this.overviewTab = page.getByRole('tab', { name: 'Overview' });
    this.aiTab = page.locator('[data-test="home-tab-ai"]');
    this.homePackSection = page.locator('[data-test="home-pack-section"]');
    this.aiHome = page.locator('[data-test="assistant-home-tab"]');
    this.aiOfferLoading = this.aiHome.locator('[data-test="assistant-pack-offer-loading"]');
    this.aiReviewCards = this.aiHome.locator('button[data-test^="assistant-home-pack-"]:not([data-test^="assistant-home-pack-offer"])');
    this.profileIcon = page.locator('[data-test="header-my-account-profile-icon"]');
    this.logoutItem = page.locator('[data-test="menu-link-logout-item"]');
    this.loginForm = page.locator('[data-test="login-user-id-field"], [data-test="login-as-internal-user"]');
    this.body = page.locator('body');
  }

  /** Every pack-related write this page sends from now on, with its status once answered. */
  recordWrites() {
    const writes = [];
    this.page.on('request', (req) => {
      if (req.method() === 'GET' || !PACK_WRITE_URL.test(req.url())) return;
      const w = { method: req.method(), url: req.url(), status: null };
      writes.push(w);
      req.response().then((r) => { w.status = r?.status() ?? null; }, () => {});
    });
    return writes;
  }

  /** The dashboard and alert creates among `writes`. */
  objectCreates(writes) {
    return writes.filter((w) => w.method === 'POST' && OBJECT_CREATE_URL.test(w.url));
  }

  /** The writes in `writes` that are not KV record writes. */
  nonKvWrites(writes) {
    return writes.filter((w) => !KV_URL.test(w.url));
  }

  /** The setup claims for `packId` among `writes`. */
  packClaims(writes, packId) {
    return writes.filter((w) => w.method === 'POST' && packClaimUrl(packId).test(w.url));
  }

  packClaimUrl(packId) {
    return packClaimUrl(packId);
  }

  async expectDashboardViewUrl(dashId) {
    await expect(this.page).toHaveURL(dashboardViewUrl(dashId), { timeout: 30_000 });
  }

  /** Waits for an alert detail page and returns the alert id from its URL. */
  async openedAlertId() {
    await expect(this.page).toHaveURL(ALERT_DETAIL_URL, { timeout: 30_000 });
    return new URL(this.page.url()).pathname.split('/').pop();
  }

  /** Routing turns off the HTTP cache, which would otherwise answer the next user's catalog read with this user's 5-minute copy. */
  async bypassCatalogCache() {
    await this.page.context().route(CATALOG_URL, (r) => r.continue());
  }

  /** This browser's saved Starter Packs keys for `email`. */
  async starterPackStorageKeys(email) {
    return this.page.evaluate((e) => Object.keys(localStorage).filter((k) => k.startsWith('o2.starterPacks.') && k.includes(e)), email);
  }

  /** Those of `keys` that still hold data. */
  async nonEmptyStorageKeys(keys) {
    return this.page.evaluate((ks) => ks.filter((k) => localStorage.getItem(k) && localStorage.getItem(k) !== '[]'), keys);
  }

  /** Fails every alert-folder create with a 500 until the returned unblock() is called. */
  async failFolderCreate() {
    let block = true;
    await this.page.route(ALERT_FOLDERS_URL, (route) => (
      block && route.request().method() === 'POST'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 500, message: 'injected folder failure' }) })
        : route.continue()
    ));
    return () => { block = false; };
  }

  /** Holds this page's first alert create until release(), so its run stays in progress; `reached` settles once it is held, or rejects after 60s. */
  async holdFirstAlertCreate() {
    let release;
    let reach;
    const released = new Promise((res) => { release = res; });
    const reached = new Promise((res, rej) => {
      reach = res;
      setTimeout(() => rej(new Error('No alert create was sent within 60s, so the setup run never reached the held step')), 60_000);
    });
    reached.catch(() => {});
    let held = false;
    await this.page.route(ALERT_CREATE_URL, async (route) => {
      if (held || route.request().method() !== 'POST') return route.continue();
      held = true;
      reach();
      await released;
      return route.continue();
    });
    return { reached, release };
  }

  /** The names on View Pack's alert rows. */
  async viewAlertNames() {
    return (await this.viewRowNames.allInnerTexts()).map((t) => t.trim());
  }
  /** Keeps every API error this page sees, for a run that stops without saying why. */
  watchApiErrors() {
    if (this.apiErrors) return;
    this.apiErrors = [];
    this.page.on('response', (r) => {
      if (API_URL.test(r.url()) && r.status() >= 400) {
        this.apiErrors.push(`${r.request().method()} ${r.status()} ${r.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 140)}`);
      }
    });
    this.page.on('requestfailed', (r) => {
      if (API_URL.test(r.url())) this.apiErrors.push(`${r.method()} FAILED(${r.failure()?.errorText}) ${r.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 140)}`);
    });
  }

  row(packId) {
    return this.page.locator(`[data-test="starter-pack-list-row-${packId}"]`);
  }

  adaptedQuestion(text) {
    return this.page.locator('[data-test="starter-pack-adapted-question"]', { hasText: text });
  }

  async chooseAdapted(text) {
    await this.adaptedQuestion(text).locator('[data-test="starter-pack-adapted-choose-btn"]').click();
  }

  homeUrl(org, tab) {
    return `${process.env.ZO_BASE_URL.replace(/\/$/, '')}/web/?org_identifier=${org}${tab ? `&tab=${tab}` : ''}`;
  }

  /** Opened on Overview by URL, since Home may otherwise land on, or switch an untouched Overview to, the AI tab. */
  async gotoHome(org) {
    const tab = this.overviewTab;
    this.watchApiErrors();
    await this.page.goto(this.homeUrl(org, 'overview'), { waitUntil: 'domcontentloaded' });
    // A slow shared env can leave Home on its skeleton; one reload is the recovery.
    if (!(await tab.waitFor({ state: 'visible', timeout: 90_000 }).then(() => true, () => false))) {
      await this.page.reload({ waitUntil: 'domcontentloaded' });
    }
    await tab.click({ timeout: 90_000 });
  }

  /** Opens Home's AI tab; false when this build has no usable assistant, so the tab never shows. */
  async gotoAiHome(org) {
    this.watchApiErrors();
    await this.page.goto(this.homeUrl(org, 'ai'), { waitUntil: 'domcontentloaded' });
    await this.homeTabBar.waitFor({ state: 'visible', timeout: 90_000 });
    return this.aiHome.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
  }

  /** Switches an open Home to its AI tab without reloading, so the AI offer reads the answer Overview already had. */
  async switchToAiTab() {
    await this.aiTab.click();
    await this.aiHome.waitFor({ state: 'visible', timeout: 30_000 });
  }

  /** The clickable card only; a pack this user may not set up renders an inert card with the same id. */
  aiPackCard(packId) {
    return this.aiHome.locator(`button[data-test="assistant-home-pack-${packId}"]`);
  }

  /** Either card for the pack, clickable or inert, for checks that it is not shown at all. */
  aiPackAny(packId) {
    return this.aiHome.locator(`[data-test="assistant-home-pack-${packId}"]`);
  }

  aiAskAdmin(packId) {
    return this.aiHome.locator(`[data-test="assistant-pack-offer-ask-admin-${packId}"]`);
  }

  async expectDashboardTitle(title) {
    await expect(this.page.getByText(title, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  }

  async waitForChip(timeout = 90_000) {
    if (await this.chip.waitFor({ state: 'visible', timeout }).then(() => true, () => false)) return;
    const home = await this.homePackSection.count();
    throw new Error(`Starter Packs chip not shown (home-pack-section=${home}); API errors: ${(this.apiErrors ?? []).join(' ; ') || 'none'}`);
  }

  async chipNumber() {
    const text = (await this.chipCount.innerText().catch(() => '')).trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  }

  /** The chip count once two reads a second apart agree, so a count still loading is never taken. */
  async settledChipNumber(timeout = 30_000) {
    let last = null;
    let settled = null;
    await expect.poll(async () => {
      const n = await this.chipNumber();
      if (n !== null && n === last) settled = n;
      last = n;
      return settled;
    }, { timeout, intervals: [1_000] }).not.toBeNull();
    return settled;
  }

  async openPopup() {
    await this.waitForChip();
    if (!(await this.popup.isVisible().catch(() => false))) await this.chip.click();
    await this.popup.waitFor({ state: 'visible', timeout: 20_000 });
  }

  async closePopup() {
    await this.popupCloseBtn.first().click().catch(() => {});
    await this.page.keyboard.press('Escape').catch(() => {});
    await this.popup.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
  }

  async signOut() {
    await this.profileIcon.click();
    await this.logoutItem.click();
    await this.loginForm.first().waitFor({ state: 'visible', timeout: 60_000 });
  }

  async selectPack(packId) {
    await this.row(packId).click();
    await expect(this.primaryBtn).toBeVisible();
  }

  /** Popup → pack → Review Pack, waiting until Set up is clickable. */
  async openReview(org, packId, { navigate = true } = {}) {
    this.watchApiErrors();
    if (navigate) await this.gotoHome(org);
    await this.openPopup();
    await this.selectPack(packId);
    await expect(this.primaryBtn).toHaveText(/Review/i);
    await this.primaryBtn.click();
    await expect(this.submitBtn).toBeEnabled({ timeout: 90_000 });
  }

  /** Popup → pack → its installed view (View Pack, or Finish for a stopped one). */
  async openPack(org, packId, { navigate = true } = {}) {
    if (navigate) await this.gotoHome(org);
    await this.openPopup();
    await this.selectPack(packId);
    await this.primaryBtn.click();
    await this.drawer.waitFor({ state: 'visible', timeout: 30_000 });
  }

  /** Clicks Set up and waits for the run to end; see waitForOutcome. */
  async setUp() {
    await this.submitBtn.click();
    return this.waitForOutcome();
  }

  /** 'ready' (all created), 'failed' (Retry offered) or 'stopped' (Finish offered). */
  async waitForOutcome(timeout = SETUP_TIMEOUT) {
    await this.readyTitle.or(this.retryBtn).or(this.finishBtn).first().waitFor({ state: 'visible', timeout });
    await expect(this.runningBtn).toBeHidden({ timeout });
    if (await this.retryBtn.isVisible()) return 'failed';
    if (await this.finishBtn.isVisible()) return 'stopped';
    return 'ready';
  }

  /** Sets up and fails unless every item was made, naming the API errors seen. */
  async setUpExpectReady() {
    const outcome = await this.setUp();
    expect(outcome, `setup outcome; API errors: ${(this.apiErrors ?? []).join(' ; ') || 'none'}`.slice(0, 2000)).toBe('ready');
    return outcome;
  }

  /** Opens the pack's Review and sets it up; see setUpExpectReady. */
  async setUpPack(org, packId) {
    await this.openReview(org, packId);
    return this.setUpExpectReady();
  }

  /** Clicks Retry (or Finish) and waits for that run to end. */
  async retry() {
    const btn = (await this.retryBtn.isVisible()) ? this.retryBtn : this.finishBtn;
    await btn.click();
    await expect(btn).toBeHidden({ timeout: 30_000 });
    return this.waitForOutcome();
  }

  /** The drawer status line, from the en-US locale, for a setup this user is running in another tab. */
  busyYouText() {
    return packStrings.busyYou;
  }

  /** The drawer status line, from the en-US locale, for a setup another user is running now. */
  busyByText(who) {
    return packStrings.busyBy.replace('{who}', who);
  }

  /** The drawer status line, from the en-US locale, for an unfinished setup another user started. */
  startedByText(who) {
    return packStrings.startedBy.replace('{who}', who);
  }

  /** The drawer status line, from the en-US locale, for a stopped setup this tab can finish; counts match any number. */
  interruptedText() {
    const escaped = packStrings.progress.interrupted.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    return new RegExp(`^${escaped.replace(/\{(made|total)\}/g, '\\d+')}$`);
  }

  async drawerText() {
    return (await this.drawer.innerText().catch(() => '')).replace(/\s+/g, ' ');
  }

  async pageText() {
    return (await this.body.innerText()).replace(/\s+/g, ' ');
  }
}
