import { expect } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');

export class IngestionConfigPage {
    constructor(page) {
        this.page = page;

        // Global ingestion search (moved from Recommended page to Ingestion parent — Ingestion.vue carries this attr)
        this.globalSearchInputSelector = '[data-test="recommended-list-search-input"]';
        this.globalSearchInput = page.locator(this.globalSearchInputSelector);
        // The OInput wrapper renders an inner native input with the -field suffix
        this.globalSearchInputField = page.locator('[data-test="recommended-list-search-input-field"]');

        // Recommended page tabs container
        this.recommendedTabsContainerSelector = '[data-test="data-sources-recommended-tabs"]';
        this.recommendedTabsContainer = page.locator(this.recommendedTabsContainerSelector);

        // Configuration content selectors. Legacy integrations render CredentialCodeBlock
        // (ingestion-<slug>-code-block prefix); migrated data sources (e.g. Postgres, SQL Server)
        // render the rich DataSourceSetupCard with OCodeBlock copy buttons. A page
        // only ever renders one of the two, so the combined selectors are safe.
        this.legacyCodeBlockPre = page.locator('[data-test^="ingestion-"][data-test$="-code-block-pre"]');
        this.copyButton = page
          .locator('[data-test^="ingestion-"][data-test$="-code-block-copy-btn"]')
          .first();
        this.contentText = page
          .locator('[data-test^="ingestion-"][data-test$="-code-block-pre"], [data-test="data-source-setup-card"]')
          .first();

        // Notification selector — OToast variant=success carries the data-test we target.
        // 'o-toast-success' fires for both the Fluentd and Prometheus copy paths.
        this.successToast = page.locator('[data-test-variant="success"]');
        // A copy confirms in place on its control, so either element means success.
        this.successToastMessage = page.locator('[data-test-variant="success"] [data-test="o-toast-message"], [data-test="copy-confirm"]');

        // Top-level Custom-page tabs (Logs / Metrics / Traces)
        this.customMetricsTab = page.locator('[data-test="ingestion-custom-tab-ingestMetrics"]');
        this.customLogsTab = page.locator('[data-test="ingestion-custom-tab-ingestLogs"]');

        // Inner tabs used as page-loaded markers
        this.logsCurlTab = page.locator('[data-test="ingestion-logs-tab-curl"]');
        this.logsFluentdTab = page.locator('[data-test="ingestion-logs-tab-fluentd"]');
        this.metricsPrometheusTab = page.locator('[data-test="ingestion-metrics-tab-prometheus"]');

        // Recommended Kubernetes tab marker (default tab on Recommended page)
        this.recommendedKubernetesTab = page.locator('[data-test="ingestion-recommended-tab-ingestFromKubernetes"]');

        // Recommended → GPU (DCGM Exporter) setup card
        this.recommendedGpuTab = page.locator('[data-test="ingestion-recommended-tab-ingestFromGpu"]');
        this.gpuExporterSwitch = page.locator('[data-test="gpu-setup-exporter-group"]');
        this.gpuExporterDcgm = page.locator('[data-test="gpu-setup-exporter-dcgm"]');

        // Count of integration route tabs in Recommended view (scoped to its container)
        this.recommendedRouteTabs = page.locator('[data-test="data-sources-recommended-tabs"] [data-test^="ingestion-recommended-tab-"]');

        // Org passcode access-control selectors (feature: ingestion-passcode-forbidden).
        // Normal surfaces render when the 200 path applies; the *-forbidden banners
        // render only when GET /{org}/passcode returns 403 (enterprise-only UI state).
        this.dataSourceSetupCard = page.locator('[data-test="data-source-setup-card"]');
        this.dataSourceSetupCardForbidden = page.locator('[data-test="data-source-setup-card-passcode-forbidden"]');

        // Any of these means the integration's card finished loading and its doc links are in the DOM
        this.integrationContentReady = page
          .locator([
            '[data-test^="ingestion-"][data-test$="-code-block-container"]',
            '[data-test^="ingestion-"][data-test$="-code-block-passcode-forbidden"]',
            '[data-test^="ingestion-"][data-test$="-code-block-passcode-unavailable"]',
            '[data-test="data-source-setup-card"]',
            '[data-test="data-source-setup-card-passcode-forbidden"]',
            '[data-test="data-source-setup-card-passcode-unavailable"]',
            '[data-test="ai-integration-card"]',
            '[data-test="ai-integration-card-passcode-forbidden"]',
            '[data-test="ai-rich-setup-card"]',
            '[data-test="ai-integration-detail-passcode-forbidden"]',
          ].join(', '))
          .first();
        this.copyContentForbidden = page.locator('[data-test^="ingestion-"][data-test$="-code-block-passcode-forbidden"]');
        this.rumContentText = this.legacyCodeBlockPre.first();
        // Shared by every link in the test so 429 waits stay well under the test timeout
        this.rateLimitRetryBudgetMs = 60000;
        this.networkErrorRetryBudgetMs = 60000;
    }

    // ==================== Navigation ====================

    async navigateToRecommended(orgId) {
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/ingestion/recommended?org_identifier=${orgId}`);
        await this.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    }

    async navigateToCustom(orgId) {
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/ingestion/custom?org_identifier=${orgId}`);
        await this.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        // Wait for Curl tab to be visible (custom page auto-loads logs/curl)
        await this.logsCurlTab.waitFor({ state: 'visible', timeout: 10000 });
    }

    async navigateToIntegration(integrationPath, orgId) {
        await this.page.goto(`${process.env.ZO_BASE_URL}/web${integrationPath}?org_identifier=${orgId}`);
        await this.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    }

    async navigateToIngestion(orgId) {
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/ingestion?org_identifier=${orgId}`);
        await this.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    }

    // ==================== GPU (DCGM Exporter) ====================

    async openGpuFromRecommended(orgId) {
        await this.navigateToRecommended(orgId);
        await expect(this.recommendedGpuTab).toBeVisible({ timeout: 10000 });
        await this.recommendedGpuTab.click();
        await this.page.waitForURL(/\/ingestion\/recommended\/gpu/, { timeout: 10000 });
    }

    async expectDcgmExporterSelected() {
        await expect(this.gpuExporterSwitch).toBeVisible({ timeout: 10000 });
        await expect(this.gpuExporterDcgm).toHaveAttribute('data-state', 'on');
    }

    /** Picks a platform on a card step's variant toggle (steps in one group follow it). */
    async selectStepVariant(stepId, variantId) {
        await this.page.locator(`[data-test="ai-step-${stepId}"] [data-test="ai-variant-${variantId}"]`).click();
    }

    async getStepCode(stepId) {
        return await this.page.locator(`[data-test="ai-step-${stepId}"] [data-test="ingestion-setup-code-block"]`).first().textContent();
    }

    // eBPF inputs use the -field suffix; requireOneOf gates the warning and code block, so assert their absence.

    async expectStepVisible(stepId) {
        await expect(this.page.locator(`[data-test="ai-step-${stepId}"]`)).toBeVisible({ timeout: 10000 });
    }

    async getStepCodeText(stepId) {
        return await this.page
            .locator(`[data-test="ai-step-${stepId}"] [data-test="ingestion-setup-code-block-pre"]`)
            .first()
            .textContent();
    }

    async fillVariantInput(inputId, value) {
        await this.page.locator(`[data-test="ai-input-${inputId}-field"]`).fill(value);
    }

    async getVariantInputValue(inputId) {
        return await this.page.locator(`[data-test="ai-input-${inputId}-field"]`).inputValue();
    }

    async expectVariantInputAbsent(inputId) {
        await expect(this.page.locator(`[data-test="ai-input-${inputId}-field"]`)).toHaveCount(0, {
            timeout: 10000,
        });
    }

    async expectVariantWarning(stepId, visible = true) {
        const locator = this.page.locator(`[data-test="ai-variant-require-${stepId}"]`);
        if (visible) {
            await expect(locator).toBeVisible({ timeout: 10000 });
        } else {
            await expect(locator).toHaveCount(0, { timeout: 10000 });
        }
    }

    async expectStepCodePresent(stepId, present = true) {
        const locator = this.page.locator(
            `[data-test="ai-step-${stepId}"] [data-test="ingestion-setup-code-block"]`,
        );
        if (present) {
            await expect(locator).toBeVisible({ timeout: 10000 });
        } else {
            await expect(locator).toHaveCount(0, { timeout: 10000 });
        }
    }

    async expectVariantTabsAbsent(stepId) {
        await expect(
            this.page.locator(`[data-test="ai-step-${stepId}"] [data-test="ai-variant-tabs"]`),
        ).toHaveCount(0, { timeout: 10000 });
    }

    async expectSubvariantTabsVisible(stepId) {
        await expect(this.page.locator(`[data-test="ai-subvariant-tabs-${stepId}"]`)).toBeVisible({
            timeout: 10000,
        });
    }

    async expectSubvariantTabsHidden(stepId) {
        await expect(this.page.locator(`[data-test="ai-subvariant-tabs-${stepId}"]`)).toHaveCount(0, {
            timeout: 10000,
        });
    }

    // ==================== Tab Interactions ====================

    async clickMetricsTab() {
        await expect(this.customMetricsTab).toBeVisible({ timeout: 10000 });
        await this.customMetricsTab.click();
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        // Wait for Prometheus tab to be visible (first metrics integration)
        await this.metricsPrometheusTab.waitFor({ state: 'visible', timeout: 5000 });
    }

    // ==================== Copy Functionality ====================

    async clickCopyButton() {
        await this.copyButton.click();
    }

    async getContentText() {
        return await this.contentText.textContent();
    }

    async verifyCopyButtonVisible(timeout = 10000) {
        await expect(this.copyButton).toBeVisible({ timeout });
    }

    async verifyContentVisible() {
        await expect(this.contentText).toBeVisible();
    }

    codeBlock(slug) {
        const prefix = `ingestion-${slug}-code-block`;
        return {
            root: this.page.locator(`[data-test="${prefix}"]`),
            pre: this.page.locator(`[data-test="${prefix}-pre"]`),
            tokenLink: this.page.locator(`[data-test="${prefix}-token-link"]`),
            revealBtn: this.page.locator(`[data-test="${prefix}-reveal-btn"]`),
            copyBtn: this.page.locator(`[data-test="${prefix}-copy-btn"]`),
            // the skeleton the block holds until GET /{org}/passcode lands
            loading: this.page.locator(`[data-test="${prefix}-loading"]`),
        };
    }

    async expectCodeBlockLoading(slug, timeout = 15000) {
        await expect(this.codeBlock(slug).loading).toBeVisible({ timeout });
    }

    async expectCodeBlockNotLoading(slug) {
        await expect(this.codeBlock(slug).loading).toHaveCount(0);
    }

    async expectCodeBlockNotCopyable(slug) {
        await expect(this.codeBlock(slug).copyBtn).toHaveCount(0);
        await expect(this.codeBlock(slug).pre).toHaveCount(0);
    }

    async clickCodeBlockCopyBtn(slug) {
        await this.codeBlock(slug).copyBtn.click();
    }

    async clickCodeBlockRevealBtn(slug) {
        await this.codeBlock(slug).revealBtn.click();
    }

    async expectCodeBlockVisible(slug, timeout = 15000) {
        await expect(this.codeBlock(slug).pre).toBeVisible({ timeout });
    }

    async getCodeBlockText(slug) {
        return (await this.codeBlock(slug).pre.textContent()) ?? '';
    }

    async clickCodeBlock(slug) {
        await this.codeBlock(slug).pre.click();
    }

    async getTokenLinkText(slug) {
        return ((await this.codeBlock(slug).tokenLink.textContent()) ?? '').trim();
    }

    async clickTokenLink(slug) {
        await this.codeBlock(slug).tokenLink.click();
    }

    async expectTokenPickerOpen(timeout = 5000) {
        await expect(this.page.locator('[data-test="ingestion-token-select-option"]').first()).toBeVisible({ timeout });
    }

    async chooseToken(name) {
        await this.page.locator('[data-test="ingestion-token-select-option"]').filter({ hasText: name }).first().click();
    }

    async readClipboard() {
        return await this.page.evaluate(() => navigator.clipboard.readText());
    }

    async expectToastText(text, timeout = 5000) {
        await expect(this.successToastMessage.filter({ hasText: text }).first()).toBeVisible({ timeout });
    }

    // ==================== Org Passcode Access-Control Assertions ====================

    async expectDataSourceSetupCardForbiddenVisible(timeout = 15000) {
        await expect(this.dataSourceSetupCardForbidden).toBeVisible({ timeout });
    }

    async expectDataSourceSetupCardHidden() {
        await expect(this.dataSourceSetupCard).toBeHidden();
    }

    async expectCopyContentForbiddenHidden() {
        await expect(this.copyContentForbidden).toBeHidden();
    }

    async expectRumContentTextVisible(timeout = 15000) {
        await expect(this.rumContentText).toBeVisible({ timeout });
    }

    async getRumContentText() {
        return await this.rumContentText.textContent();
    }

    async verifyNotificationVisible(expectedText = null, timeout = 5000) {
        await expect(this.successToast.first()).toBeVisible({ timeout });

        if (expectedText) {
            const text = await this.successToastMessage.first().textContent();
            expect(text).toContain(expectedText);
        }
    }

    // ==================== Search Functionality ====================

    async getSearchInput() {
        return this.globalSearchInput;
    }

    async verifySearchInputVisible() {
        await expect(this.globalSearchInput).toBeVisible();
    }

    async fillSearchInput(searchText) {
        await this.globalSearchInputField.fill(searchText);
        // Wait for search/navigation to complete
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    async clearSearchInput() {
        await this.globalSearchInputField.clear();
        // Wait for search reset/navigation to complete
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    async waitForRecommendedTabs() {
        // Wait for the first integration tab (Kubernetes) to be visible
        // This ensures the redirect and tab rendering is complete
        await this.recommendedKubernetesTab.waitFor({ state: 'visible', timeout: 10000 });
    }

    async getRouteTabCount() {
        // Ensure tabs are rendered before counting
        await this.waitForRecommendedTabs();
        // Count only the integration tabs within the data-sources-recommended-tabs container
        return await this.recommendedRouteTabs.count();
    }

    // ==================== Assertions ====================

    async expectRecommendedPageLoaded() {
        // Recommended page loads with the sidebar tabs container and Kubernetes as the default tab
        await expect(this.recommendedTabsContainer).toBeVisible({ timeout: 10000 });
        await this.recommendedKubernetesTab.waitFor({ state: 'visible', timeout: 10000 });
    }

    async expectLogsPageLoaded() {
        await expect(this.logsFluentdTab).toBeVisible({ timeout: 10000 });
        await expect(this.logsCurlTab).toBeVisible({ timeout: 5000 });
    }

    async expectMetricsPageLoaded() {
        await expect(this.metricsPrometheusTab).toBeVisible({ timeout: 10000 });
    }

    async expectContentLength(minLength) {
        const content = await this.getContentText();
        expect(content).toBeTruthy();
        expect(content.length).toBeGreaterThan(minLength);
    }

    async expectContentContainsOrgId(orgId) {
        const content = await this.getContentText();
        return content.includes('default') || content.includes(orgId);
    }

    // ==================== Scrolling and Content Display ====================

    async scrollContentToBottom() {
        await this.contentText.evaluate(el => el.scrollTop = el.scrollHeight);
    }

    async getContentScrollHeight() {
        return await this.contentText.evaluate(el => el.scrollHeight);
    }

    async getContentClientHeight() {
        return await this.contentText.evaluate(el => el.clientHeight);
    }

    async isContentScrollable() {
        const scrollHeight = await this.getContentScrollHeight();
        const clientHeight = await this.getContentClientHeight();
        return scrollHeight > clientHeight;
    }

    // ==================== Link Verification ====================

    /**
     * Returns hrefs from all external documentation links via in-page evaluate.
     * Using evaluate(...) is the approved pattern for scraping content the spec needs
     * without exposing element-only Playwright locators ($('a[target="_blank"]')).
     */
    async getDocumentationLinkHrefs() {
        try {
            await this.waitForDocumentationLinksStable();
        } catch (error) {
            // A dropped session sends every later route to login, so the caller must stop instead of waiting out each card
            if (/\/web\/login/.test(this.page.url())) {
                const sessionLost = new Error(`session lost: redirected to ${this.page.url()} (${error.message.split('\n')[0]})`);
                sessionLost.sessionLost = true;
                throw sessionLost;
            }
            throw error;
        }
        return await this.readDocumentationLinkHrefs();
    }

    async readDocumentationLinkHrefs() {
        return await this.page.evaluate(() => {
            const anchors = document.querySelectorAll('a[target="_blank"]');
            return Array.from(anchors)
                .map(a => a.getAttribute('href'))
                .filter(h => !!h);
        });
    }

    async waitForDocumentationLinksStable() {
        // Every integration route renders one of these, so a miss means a dead route or a broken page
        await expect(this.integrationContentReady, `no integration card rendered on ${this.page.url()}`).toBeVisible({ timeout: 10000 });
        let previous = -1;
        await expect.poll(async () => {
            const count = (await this.readDocumentationLinkHrefs()).length;
            const stable = count === previous;
            previous = count;
            return stable;
        }, { timeout: 10000, intervals: [250] }).toBe(true);
    }

    async getDocumentationLinkCount() {
        const hrefs = await this.getDocumentationLinkHrefs();
        return hrefs.length;
    }

    async verifyDocumentationLinksExist() {
        const linkCount = await this.getDocumentationLinkCount();
        expect(linkCount).toBeGreaterThan(0);
        return linkCount;
    }

    async verifyDocumentationLinkHref(index = 0) {
        const hrefs = await this.getDocumentationLinkHrefs();
        if (hrefs.length > index) {
            const href = hrefs[index];
            expect(href).toBeTruthy();
            expect(href).toMatch(/^https?:\/\//); // Verify it's a valid URL
            return href;
        }
        return null;
    }

    async verifyDocumentationLinkAccessible(index = 0) {
        const hrefs = await this.getDocumentationLinkHrefs();
        if (hrefs.length > index) {
            const href = hrefs[index];

            // Make HEAD request to check if link is accessible (5s timeout)
            const response = await this.page.request.head(href, { timeout: 5000 });
            const status = response.status();

            return {
                url: href,
                status: status,
                ok: response.ok()
            };
        }
        return null;
    }

    async getAllDocumentationLinksStatus(skipUrls = [], collectedHrefs = null) {
        const hrefs = collectedHrefs ?? await this.getDocumentationLinkHrefs();
        const results = [];

        for (let i = 0; i < hrefs.length; i++) {
            const href = hrefs[i];

            // Skip URLs that are known to work but cause timeouts
            if (skipUrls.some(skipUrl => href.includes(skipUrl))) {
                results.push({
                    index: i,
                    url: href,
                    status: 'SKIPPED',
                    ok: true,
                    skipped: true
                });
                continue;
            }

            try {
                const response = await this.headWithRateLimitRetry(href);
                const status = response.status();
                if (status === 429) {
                    // A rate limit says nothing about whether the link exists, so it is reported, not failed
                    console.warn(`[doc-links] RATE-LIMITED (429 after retries), not verified: ${href}`);
                    results.push({ index: i, url: href, status, ok: false, rateLimited: true });
                    continue;
                }
                if ([502, 503, 504].includes(status) && await this.githubBlobExistsOnRaw(href)) {
                    testLogger.warn(`[doc-links] GitHub blob page answered ${status}, file confirmed on raw.githubusercontent.com: ${href}`);
                    results.push({ index: i, url: href, status, ok: true, verifiedVia: 'raw' });
                    continue;
                }
                results.push({
                    index: i,
                    url: href,
                    status,
                    ok: response.ok()
                });
            } catch (error) {
                results.push({
                    index: i,
                    url: href,
                    status: 'ERROR',
                    ok: false,
                    error: error.message
                });
            }
        }

        return results;
    }

    // External hosts drop connections or 5xx in bursts that outlast the per-link retries, so those links get one later look
    async recheckTransientlyBrokenLinks(brokenByIntegration, delayMs = 10000) {
        const isTransient = link => link.status === 'ERROR' || (typeof link.status === 'number' && link.status >= 500);
        const transientUrls = [...new Set(brokenByIntegration.flatMap(item => item.brokenLinks.filter(isTransient).map(link => link.url)))];
        if (transientUrls.length === 0) return brokenByIntegration;
        testLogger.warn(`[doc-links] re-checking ${transientUrls.length} link(s) that failed with a network error or 5xx`);
        await this.page.waitForTimeout(delayMs);
        const rechecked = await this.getAllDocumentationLinksStatus([], transientUrls);
        rechecked.filter(r => r.ok).forEach(r => testLogger.warn(`[doc-links] recovered on re-check: ${r.url}`));
        // A 429 says nothing about the link, so like the first pass it is reported as unverified, not broken
        rechecked.filter(r => r.rateLimited).forEach(r => testLogger.warn(`[doc-links] RATE-LIMITED on re-check, not verified: ${r.url}`));
        const stillBrokenByUrl = new Map(rechecked.filter(r => !r.ok && !r.rateLimited).map(r => [r.url, r]));
        return brokenByIntegration
            .map(item => ({
                ...item,
                brokenLinks: item.brokenLinks
                    .filter(link => !isTransient(link) || stillBrokenByUrl.has(link.url))
                    .map(link => (isTransient(link) ? { ...stillBrokenByUrl.get(link.url), index: link.index } : link)),
            }))
            .filter(item => item.brokenLinks.length > 0);
    }

    async headWithRateLimitRetry(href, maxRetries = 2) {
        let response = await this.headWithNetworkErrorRetry(href);
        for (let attempt = 0; attempt < maxRetries && response.status() === 429; attempt++) {
            const retryAfter = Number(response.headers()['retry-after']);
            const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000;
            // A long Retry-After or a spent budget would push the whole test past its timeout
            if (waitMs > 10000 || waitMs > this.rateLimitRetryBudgetMs) break;
            const started = Date.now();
            await this.page.waitForTimeout(waitMs);
            try {
                response = await this.page.request.head(href, { timeout: 5000 });
            } catch (error) {
                console.warn(`[doc-links] retry after 429 failed (${error.message}), keeping the 429: ${href}`);
            }
            this.rateLimitRetryBudgetMs -= Date.now() - started;
        }
        return response;
    }

    // GitHub's blob renderer can 5xx while the file is served fine, so raw.githubusercontent.com is asked once
    async githubBlobExistsOnRaw(href) {
        const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+?)(?:[?#].*)?$/.exec(href);
        if (!match || this.networkErrorRetryBudgetMs < 5000) return false;
        const rawUrl = `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`;
        const started = Date.now();
        try {
            const response = await this.page.request.head(rawUrl, { timeout: Math.min(10000, this.networkErrorRetryBudgetMs) });
            return response.ok();
        } catch (error) {
            testLogger.warn(`[doc-links] raw check failed (${error.message}), keeping the blob status: ${rawUrl}`);
            return false;
        } finally {
            this.networkErrorRetryBudgetMs -= Date.now() - started;
        }
    }

    async headWithNetworkErrorRetry(href, maxRetries = 2) {
        const transientStatuses = [502, 503, 504];
        let timeout = 5000;
        for (let attempt = 0; ; attempt++) {
            const started = Date.now();
            let response = null;
            let failure = null;
            try {
                response = await this.page.request.head(href, { timeout });
            } catch (error) {
                failure = error;
            }
            if (attempt > 0) this.networkErrorRetryBudgetMs -= Date.now() - started;
            if (response && !transientStatuses.includes(response.status())) return response;
            const backoffMs = 1000 * (attempt + 1);
            const remainingMs = this.networkErrorRetryBudgetMs - backoffMs;
            // A spent budget would push the whole test past its timeout, so the real error or status is reported instead
            if (attempt >= maxRetries || remainingMs < 5000) {
                if (failure) throw failure;
                return response;
            }
            const reason = failure ? failure.message : `status ${response.status()}`;
            testLogger.warn(`[doc-links] HEAD failed (${reason}), retry ${attempt + 1}/${maxRetries}: ${href}`);
            await this.page.waitForTimeout(backoffMs);
            this.networkErrorRetryBudgetMs -= backoffMs;
            // Slow-but-alive hosts (GitHub, CDN edges) need longer than the 5s first try to answer
            timeout = Math.min(15000, remainingMs);
        }
    }
}
