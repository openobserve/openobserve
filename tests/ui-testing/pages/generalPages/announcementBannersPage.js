import { expect } from '@playwright/test';
import { getAuthHeaders } from '../../playwright-tests/utils/cloud-auth.js';

const META_ORG = '_meta';
const TRANSIENT_NETWORK_ERROR = /ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|ECONNREFUSED|EAI_AGAIN/i;

export class AnnouncementBannersPage {
    constructor(page) {
        this.page = page;
        this.org = process.env['ORGNAME'];
        this.navRail = page.locator('[data-test="navbar-main-nav"]');
        this.themeToggle = page.locator('[data-test="navbar-theme-toggle-btn"]');
        this.addButton = page.locator('[data-test="announcement-list-add-btn"]');
        this.listTable = page.locator('[data-test="announcement-list-table"]');
        this.saveButton = page.locator('[data-test="announcement-editor-save"]');
        this.messageInput = page.locator('[data-test="announcement-editor-message-field"] textarea');
        this.addLinkButton = page.locator('[data-test="announcement-editor-add-link"]');
        this.audienceSome = page.locator('[data-test="announcement-editor-audience"]').getByRole('radio', { name: 'Only these organizations' });
        this.orgsSelect = page.locator('[data-test="announcement-editor-orgs"]');
        this.customColorSwatch = page.locator('[data-test="announcement-editor-color-custom"]');
        this.editorPreview = page.locator('[data-test="announcement-editor-preview"]');
        this.confirmDeleteButton = page.getByRole('dialog').locator('[data-test="o-dialog-primary-btn"]');
    }

    // Only a thrown transport error is retried; any HTTP status, 4xx/5xx included, is returned as is.
    async apiRequest(method, org, route, data) {
        const options = { headers: getAuthHeaders() };
        if (data !== undefined) options.data = data;
        const url = `${process.env['ZO_BASE_URL']}/api/${org}/announcements${route}`;
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.page.request[method](url, options);
            } catch (error) {
                if (attempt >= 4 || !TRANSIENT_NETWORK_ERROR.test(String(error?.message))) throw error;
                await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
            }
        }
    }

    async getConfig() {
        const response = await this.apiRequest('get', META_ORG, '/config');
        expect(response.status()).toBe(200);
        return response.json();
    }

    async getActive(org = this.org) {
        const response = await this.apiRequest('get', org, '');
        expect(response.status()).toBe(200);
        return response.json();
    }

    // The wire id of a live banner; seeded banners without an authored id get a derived one.
    async activeBanner(message) {
        let found;
        await expect.poll(async () => {
            found = (await this.getActive()).banners.find((b) => b.message === message);
            return !!found;
        }).toBe(true);
        return found;
    }

    async putConfig(config) {
        return this.apiRequest('put', META_ORG, '/config', config);
    }

    // Read-modify-write; a 409 means another save raced us, so re-read and retry.
    async updateBanners(change) {
        let response;
        for (let attempt = 0; attempt < 4; attempt++) {
            const latest = await this.getConfig();
            response = await this.putConfig({ ...latest, banners: change(latest.banners) });
            if (response.status() !== 409) break;
        }
        return response;
    }

    // Scoped to the test org so a seeded banner never shows to anyone else on the shared env.
    scoped(banner) {
        return { ...banner, orgs: [this.org] };
    }

    async seedBanner(banner) {
        const response = await this.updateBanners((banners) => [...banners, this.scoped(banner)]);
        expect(response.status(), await response.text()).toBe(200);
    }

    async findByMessage(message) {
        const config = await this.getConfig();
        const index = config.banners.findIndex((b) => b.message === message);
        return { index, banner: config.banners[index] };
    }

    async hasAny(messages) {
        const own = new Set(messages);
        return (await this.getConfig()).banners.some((b) => own.has(b.message));
    }

    async removeByMessages(messages) {
        const own = new Set(messages);
        if (!own.size) return;
        const response = await this.updateBanners((banners) => banners.filter((b) => !own.has(b.message)));
        expect(response.status(), await response.text()).toBe(200);
    }

    async openList() {
        const url = `${process.env['ZO_BASE_URL']}/web/settings/announcements?org_identifier=${META_ORG}`;
        await expect(async () => {
            const loaded = this.page.waitForResponse((r) => r.request().method() === 'GET' && /\/_meta\/announcements\/config/.test(r.url()), { timeout: 40000 });
            loaded.catch(() => {});
            await this.page.goto(url, { waitUntil: 'domcontentloaded' });
            await expect(this.page).toHaveURL(/settings\/announcements\?org_identifier=_meta/, { timeout: 10000 });
            await expect(this.addButton).toBeVisible({ timeout: 40000 });
            await loaded;
        }).toPass({ timeout: 90000 });
        // Leaving an editor stores a draft on unload, and its restore dialog would cover the next editor.
        await this.page.evaluate(() => {
            Object.keys(localStorage).filter((k) => k.startsWith('o2_draft:announcement_banner:')).forEach((k) => localStorage.removeItem(k));
        });
    }

    rowFor(message) {
        return this.listTable.getByRole('row').filter({ hasText: message });
    }

    statusBadge(index) {
        return this.page.locator(`[data-test="announcement-list-status-${index}"]`);
    }

    linkRow(position) {
        return this.page.locator(`[data-test="announcement-editor-link-${position}"]`);
    }

    fieldError(text) {
        return this.page.getByText(text, { exact: true });
    }

    get conflictToast() {
        return this.page.locator('[data-test="o-toast-message"]').filter({ hasText: 'This banner was changed by someone else' });
    }

    async setEndAfter(duration) {
        await this.page.locator('[data-test="announcement-editor-end-after"]').click();
        await this.page.locator('[data-test="announcement-editor-duration"] input').fill(duration);
    }

    // One attempt with no 409 retry, for asserting the server's verdict on a banner.
    async tryAddBanner(banner) {
        const latest = await this.getConfig();
        return this.putConfig({ ...latest, banners: [...latest.banners, this.scoped(banner)] });
    }

    async deleteRowAt(message, index) {
        await this.rowFor(message).hover();
        await this.page.locator(`[data-test="announcement-list-delete-${index}"]`).click();
        await this.confirmDeleteButton.click();
    }

    linkError(position) {
        return this.linkRow(position).getByText('The link must start with http:// or https://');
    }

    presetSwatch(key) {
        return this.page.locator(`[data-test="announcement-editor-color-preset-${key}"]`);
    }

    ctaButton(id, position) {
        return this.page.locator(`[data-test="announcement-banner-cta-${id}-${position}"]`);
    }

    bannerBody(id) {
        return this.page.locator(`[data-test="announcement-banner-body-${id}"]`);
    }

    async expectRemovedEverywhere(message, id) {
        await expect(this.rowFor(message)).toHaveCount(0);
        await expect.poll(async () => (await this.findByMessage(message)).index).toBe(-1);
        await expect.poll(async () => (await this.getActive()).banners.some((b) => b.message === message)).toBe(false);
        await this.openAppPage();
        await expect(this.bannerBody(id)).toHaveCount(0);
    }

    dismissButton(id) {
        return this.page.locator(`[data-test="announcement-banner-dismiss-${id}"]`);
    }

    async openNewEditor() {
        await this.addButton.click();
        await expect(this.messageInput).toBeVisible();
    }

    async openEditorFor(message) {
        await this.rowFor(message).locator('[data-test="announcement-list-table-name-link"]').click();
        await expect(this.messageInput).toBeVisible();
    }

    async fillMessage(message) {
        await this.messageInput.fill(message);
    }

    async addLink(position, text, url) {
        await this.addLinkButton.click();
        await this.linkRow(position).locator('[data-test$="-text"] input').fill(text);
        await this.linkRow(position).locator('[data-test$="-url"] input').fill(url);
    }

    async chooseStyle(variant) {
        await this.page.locator(`[data-test="announcement-editor-style-${variant}"]`).click();
    }

    async restrictToTestOrg() {
        await this.audienceSome.click();
        await this.orgsSelect.click();
        // The list is virtualised, so on envs with many orgs the test org is not rendered until filtered.
        await this.page.locator('[data-test="announcement-editor-orgs-search"]').fill(this.org);
        await this.page.getByRole('option', { name: new RegExp(`\\b${this.org}\\b`) }).click();
        await this.page.keyboard.press('Escape');
    }

    async save() {
        await this.saveButton.click();
    }

    // Returns whether the click sent a config write, so a client-side block can be told from a write the server then rejected.
    async saveAndReportWrite() {
        const sent = this.page
            .waitForRequest((r) => r.method() === 'PUT' && /\/announcements\/config/.test(r.url()), { timeout: 2500 })
            .then(() => true, () => false);
        await this.saveButton.click();
        return sent;
    }

    async expectRejection(response, fragment) {
        expect(response.status()).toBe(400);
        expect((await response.json()).message).toContain(fragment);
    }

    async expectAbsent(...messages) {
        for (const message of messages) {
            expect((await this.findByMessage(message)).index, `stored: ${message}`).toBe(-1);
        }
    }

    async deleteRow(message) {
        const { index } = await this.findByMessage(message);
        expect(index).toBeGreaterThanOrEqual(0);
        await this.rowFor(message).hover();
        await this.page.locator(`[data-test="announcement-list-delete-${index}"]`).click();
        await this.confirmDeleteButton.click();
    }

    // The active-banners fetch is the signal that an absence check on the strip is not just a page still loading.
    activeResponse() {
        return this.page.waitForResponse(
            (r) => r.request().method() === 'GET' && new RegExp(`/api/${this.org}/announcements(\\?|$)`).test(r.url()),
            { timeout: 30000 }
        );
    }

    async openAppPage() {
        const url = `${process.env['ZO_BASE_URL']}/web/?org_identifier=${this.org}`;
        await expect(async () => {
            const loaded = this.activeResponse();
            loaded.catch(() => {});
            await this.page.goto(url, { waitUntil: 'domcontentloaded' });
            await expect(this.navRail).toBeVisible({ timeout: 30000 });
            await loaded;
        }).toPass({ timeout: 120000 });
    }

    async reload() {
        await expect(async () => {
            const loaded = this.activeResponse();
            loaded.catch(() => {});
            await this.page.reload({ waitUntil: 'domcontentloaded' });
            await expect(this.navRail).toBeVisible({ timeout: 30000 });
            await loaded;
        }).toPass({ timeout: 120000 });
    }

    // A Custom look still renders as its severity, never as announcement-banner-custom.
    stripFor(variant, message) {
        return this.page
            .locator(`[data-test="announcement-banner-${variant}"]`)
            .filter({ hasText: message });
    }

    async isDark() {
        return this.page.evaluate(() => document.documentElement.classList.contains('dark'));
    }

    async setTheme(mode) {
        const wantDark = mode === 'dark';
        if ((await this.isDark()) === wantDark) return;
        await this.themeToggle.click();
        await this.page.waitForFunction(
            (dark) => document.documentElement.classList.contains('dark') === dark,
            wantDark,
            { timeout: 10000 }
        );
    }

    // Colours are normalised to sRGB through a canvas, since computed styles may be oklch or color-mix.
    async paintOf(locator) {
        return locator.evaluate((el) => {
            const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
            const rgb = (css) => {
                ctx.clearRect(0, 0, 1, 1);
                ctx.fillStyle = '#000';
                ctx.fillStyle = css;
                ctx.fillRect(0, 0, 1, 1);
                const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
                return { r, g, b, a: a / 255 };
            };
            const textEl = el.querySelector('.announcement-message') || el;
            // A soft tint is translucent, so the visible background is the layers stacked up to an opaque one.
            const layers = [];
            for (let node = el; node; node = node.parentElement) {
                const c = rgb(getComputedStyle(node).backgroundColor);
                layers.push(c);
                if (c.a >= 0.999) break;
            }
            const opaque = layers.length && layers[layers.length - 1].a >= 0.999;
            if (!opaque && document.documentElement.classList.contains('dark')) {
                throw new Error('no opaque background ancestor in dark mode');
            }
            let bg = opaque ? layers.pop() : { r: 255, g: 255, b: 255, a: 1 };
            while (layers.length) {
                const top = layers.pop();
                bg = {
                    r: Math.round(top.r * top.a + bg.r * (1 - top.a)),
                    g: Math.round(top.g * top.a + bg.g * (1 - top.a)),
                    b: Math.round(top.b * top.a + bg.b * (1 - top.a)),
                    a: 1,
                };
            }
            return { bg, fg: rgb(getComputedStyle(textEl).color) };
        });
    }

    // The theme switch animates colours, so read until two consecutive reads agree.
    async settledPaint(locator) {
        let previous;
        let current;
        await expect.poll(async () => {
            current = JSON.stringify(await this.paintOf(locator));
            const same = current === previous;
            previous = current;
            return same;
        }, { intervals: [200], timeout: 10000 }).toBe(true);
        return JSON.parse(current);
    }

    static luminance({ r, g, b }) {
        const lin = (v) => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    }

    static contrast(a, b) {
        const [hi, lo] = [AnnouncementBannersPage.luminance(a), AnnouncementBannersPage.luminance(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
    }

    static hexToRgb(hex) {
        const n = parseInt(hex.slice(1), 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }

    previewBar(mode) {
        return this.page.locator(`[data-test="announcement-editor-preview-${mode}"] > :first-child`);
    }

    colorInput(mode) {
        const name = mode === 'light' ? 'colorLight' : 'colorDark';
        return this.page.locator(`[data-test="announcement-editor-color-${mode}"] input[name="${name}"]`);
    }

    async expectNoRenderedHtml(strip) {
        // The sanitizer keeps allowlisted tags like <b> but drops attributes and <img>.
        await expect(strip).toContainText('bold');
        await expect(strip.locator('img')).toHaveCount(0);
        await expect(strip.locator('#e2e-ann-bold')).toHaveCount(0);
        await expect(strip.locator('[onerror]')).toHaveCount(0);
        // onerror fires asynchronously, so wait inside the page before reading the flag.
        const flag = await this.page.evaluate(
            () => new Promise((resolve) => setTimeout(() => resolve(window.__annXss), 1500)),
        );
        expect(flag).toBeUndefined();
    }

    // Set ANN_SHOTS_DIR to keep a PNG for manual review.
    async shot(locator, name) {
        const dir = process.env['ANN_SHOTS_DIR'];
        if (dir) await locator.screenshot({ path: `${dir}/${name}.png` });
    }
}
