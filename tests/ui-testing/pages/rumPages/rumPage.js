// rumPage.js
import { expect } from '@playwright/test';

/** Escape all regex metacharacters (incl. backslash) so a literal string is safe inside RegExp. */
function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class RumPage {
    constructor(page) {
        this.page = page;
        this.rumPageMenu = page.locator('[data-test="menu-link-\\/rum-item"]');

        // Error Tracking selectors
        this.dateTimeDropdown = '[data-test="logs-search-bar-date-time-dropdown"]';
        this.runQueryButton = '[data-test="errors-run-query-button"]';
        this.errorTrackingTab = 'text=Error Tracking';
        this.errorsTab = 'text=Errors';
        this.appTableContainer = '[data-test="rum-app-errors-table"]';
        this.tableBody = '[data-test="o2-table-body"]';
        this.tableRow = '[data-test^="o2-table-row-"]';
        // #12764 (scoped scss styles removal) moved this from a `.error-viewer-container`
        // class to a data-test attribute; the `.error-stacks` class below still exists.
        this.errorViewerContainer = '[data-test="error-viewer-container"]';
        this.errorStacksSection = '.error-stacks';

        // Error detail — stack trace tabs (Raw / Pretty)
        this.rawTab = page.getByRole('tab', { name: 'Raw' });
        this.prettyTab = page.getByRole('tab', { name: 'Pretty' });
        this.prettyUnavailableState = page.locator('[data-test="rum-pretty-stack-trace-unavailable"]');
        this.prettyErrorState = page.locator('[data-test="rum-pretty-stack-trace-error"]');
        this.prettyLoadingText = page.getByText('Translating stack trace with source maps...');
        this.prettyUnavailableText = page.getByText('Source Maps Not Available');
        this.prettyTranslateFailedText = page.getByText(/Unable to translate stack trace/i);
        this.prettyMobileUnsupportedState = page.locator('[data-test="rum-pretty-stack-trace-mobile-unsupported"]');
        this.prettyUploadSourceMapsBtn = this.prettyUnavailableState.getByRole('button', { name: 'Upload Source Maps' });
        this.anyUploadSourceMapsBtn = page.getByRole('button', { name: 'Upload Source Maps' });

        this.traceCard = page.locator('[data-test="error-viewer-trace-correlation"]');
        this.traceCardViewDetailsBtn = page.locator('[data-test="trace-correlation-card-view-details-btn"]');
        this.traceCardNotAvailable = page.locator('[data-test="trace-correlation-card-not-available"]');

        // Store first error data from query response
        this.firstErrorId = null;
        this.firstErrorTimestamp = null;
    }

    async gotoRumPage() {
        // The sidebar click can be swallowed by the nav flyout under load, so retry until the RUM route loads.
        await expect(async () => {
            await this.rumPageMenu.click();
            // RUM redirects to /rum/performance/overview, which a `**/rum**` glob never matches.
            await expect(this.page).toHaveURL(/\/web\/rum(\/|\?|$)/, { timeout: 5000 });
        }).toPass({ timeout: 30000, intervals: [500, 1000, 2000] });
    }

    onboardingHeading() {
        return this.page.getByRole('heading', { level: 1, name: 'Monitor your users with Real User Monitoring' });
    }

    pageHeadings() {
        return this.page.getByRole('heading', { level: 1 });
    }

    async rumPageDefaultOrg() {
        await this.page.locator('[data-test="navbar-organizations-select"]').getByText('arrow_drop_down').click();
        await this.page.getByText('default', { exact: true }).first().click();
    }

    async rumPageDefaultMultiOrg() {
        await this.page.locator('[data-test="navbar-organizations-select"]').getByText('arrow_drop_down').click();
        await this.page.getByRole('option', { name: 'defaulttestmulti' }).locator('div').nth(2).click();
    }

    async rumPageURLValidation() {
        // TODO: Fix this test
        // await expect(this.page).not.toHaveURL(/default/);
    }

    async rumURLValidation() {
        await expect(this.page).toHaveURL(/rum/);
    }

    // ===== ERROR TRACKING PAGE METHODS =====

    async navigateToErrorTracking() {
        await this.page.locator(this.errorTrackingTab).or(this.page.locator(this.errorsTab)).first().click();
        await this.page.waitForTimeout(2000);
    }

    async expectErrorTrackingPageLoaded() {
        await expect(this.page.locator(this.dateTimeDropdown)).toBeVisible({ timeout: 10000 });
        await expect(this.page.locator(this.runQueryButton)).toBeVisible({ timeout: 5000 });
    }

    async openDateTimePicker() {
        await this.page.locator(this.dateTimeDropdown).click();
        await this.page.waitForTimeout(500);
    }

    async selectPastOneHour() {
        // Shared DateTime component relative-range button (pattern:
        // date-time-relative-{value}-{unit}-btn) — label text is not stable.
        await this.page.locator('[data-test="date-time-relative-1-h-btn"]').click();
        await this.page.waitForTimeout(1000);
        await this.closeDateTimePickerIfOpen();
    }

    /** The auto-apply picker stays open after a pick, and its popover covers the run-query button beside it. */
    async closeDateTimePickerIfOpen() {
        const panel = this.page.locator('#date-time-menu');
        if (!(await panel.isVisible().catch(() => false))) return;
        await this.page.keyboard.press('Escape');
        const closed = await panel.waitFor({ state: 'hidden', timeout: 2000 }).then(() => true).catch(() => false);
        if (!closed) await this.page.locator(this.dateTimeDropdown).click();
        await expect(panel).toBeHidden({ timeout: 5000 });
    }

    async clickRunQuery() {
        // The errors page (useErrorIssuesData.fetchAll) fans out FIVE parallel
        // RUM `_search` requests — issues list, histogram, KPIs, denominators
        // and deploys — so matching URL alone is a race and usually captures the
        // wrong response. Only the issues-list query aliases `latest_error_id`
        // (buildIssuesSql), so we key the predicate on that field to lock onto
        // the correct response regardless of which returns first.
        const responsePromise = this.page.waitForResponse(
            async response => {
                if (!response.url().includes('/_search') ||
                    !response.url().includes('search_type=RUM') ||
                    response.status() !== 200) {
                    return false;
                }
                try {
                    const data = await response.json();
                    return Boolean(data?.hits?.[0]?.latest_error_id);
                } catch {
                    return false;
                }
            },
            { timeout: 30000 }
        ).catch(() => null);

        // Click run query
        await this.page.locator(this.runQueryButton).click();

        // Extract first error ID and timestamp from the issues-list response
        const response = await responsePromise;
        if (response) {
            try {
                const firstHit = (await response.json()).hits[0];
                this.firstErrorId = firstHit.latest_error_id;
                this.firstErrorTimestamp = firstHit.zo_sql_timestamp;
            } catch (e) {
                // Ignore JSON parse errors
            }
        }
    }

    async waitForQueryExecution() {
        // Explicit readiness signal: the results table body renders once the
        // RUM search response lands (networkidle is unreliable with streaming).
        await this.page.waitForSelector(this.tableBody, { timeout: 15000 }).catch(() => {});
    }

    async expectErrorTableVisible() {
        await this.page.waitForSelector(this.tableBody, { timeout: 10000 }).catch(() => {});
    }

    async getErrorRowCount() {
        const rows = this.page.locator(this.tableRow);
        return await rows.count();
    }

    async clickFirstErrorRow() {
        // Wait for first data row to be visible
        await this.page.waitForSelector(this.tableRow, { state: 'visible', timeout: 10000 });

        // Workaround: Playwright clicks don't trigger Vue @click handlers (known Vue 3 + Playwright limitation)
        // Navigate to error detail by constructing URL from captured API response data
        if (!this.firstErrorId || !this.firstErrorTimestamp) {
            throw new Error('No error data available - make sure clickRunQuery was called first and captured error ID');
        }

        const currentUrl = this.page.url();
        const url = new URL(currentUrl);
        const org = url.searchParams.get('org_identifier') || process.env.ORGNAME || 'default';

        // Navigate to error detail view using error ID and timestamp
        // Route pattern: /web/rum/errors/view/:id?timestamp=<timestamp>&org_identifier=<org>
        await this.page.goto(
            `${process.env.ZO_BASE_URL}/web/rum/errors/view/${this.firstErrorId}?timestamp=${this.firstErrorTimestamp}&org_identifier=${org}`
        );

        // Wait for page to load
        await this.page.waitForTimeout(2000);
    }

    async expectErrorDetailViewLoaded() {
        await this.page.waitForSelector(this.errorViewerContainer, { timeout: 10000 });

        // Wait for loading to complete
        const loadingSpinner = this.page.locator('text=Loading').or(this.page.locator('[data-test="error-viewer-loading-indicator"]'));
        await loadingSpinner.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
    }

    async expectContextSectionVisible() {
        // The error-detail redesign replaced the flat "Tags" strip with the
        // context card (user, device, geo, deployment) in the right rail.
        const contextSection = this.page.locator('[data-test="rum-error-context-card"]').first();
        await expect(contextSection).toBeVisible({ timeout: 5000 });
    }

    async getErrorViewerContainerText() {
        return await this.page.locator(this.errorViewerContainer).textContent();
    }

    async expectStackTraceVisible() {
        const stackTraceTitle = this.page.locator('text=Error Stack').or(this.page.locator('text=Stack Trace'));
        await expect(stackTraceTitle).toBeVisible({ timeout: 5000 });
    }

    async getStackTraceText() {
        const stackTraceSection = this.page.locator(this.errorStacksSection).or(this.page.locator('.error_stack')).first();
        if (await stackTraceSection.isVisible().catch(() => false)) {
            return await stackTraceSection.textContent();
        }
        return null;
    }

    async hasErrorRows() {
        await this.page.waitForSelector(this.tableRow, { timeout: 10000 }).catch(() => {});
        const rows = this.page.locator(this.tableRow);
        return (await rows.count()) > 0;
    }

    async getFirstErrorRowText() {
        const firstRow = this.page.locator(this.tableRow).first();
        return await firstRow.textContent();
    }

    // ===== ERROR TRACKING — LIST NAVIGATION (service-scoped) =====

    /**
     * Open the Error Tracking list scoped to one service via the URL query
     * (?query= is base64, restored on mount) instead of typing into the Monaco
     * editor, which is racy while the editor boots.
     */
    async gotoErrorsList({ service = null, period = '1h', org = process.env.ORGNAME || 'default' } = {}) {
        const base = process.env.ZO_BASE_URL || 'http://localhost:5080';
        let url = `${base}/web/rum/errors?period=${period}&org_identifier=${org}`;
        if (service) {
            const filter = Buffer.from(`service='${service}'`).toString('base64');
            url = `${base}/web/rum/errors?period=${period}&query=${encodeURIComponent(filter)}&org_identifier=${org}`;
        }
        await this.page.goto(url);
        // The search bar is the page-loaded signal; the errors table only
        // renders once a query has executed (auto-run when ?query= is set).
        await expect(this.page.locator(this.dateTimeDropdown)).toBeVisible({ timeout: 15000 });
    }

    async expectErrorsTableVisible(timeoutMs = 15000) {
        await expect(this.page.locator(this.appTableContainer)).toBeVisible({ timeout: timeoutMs });
    }

    async waitForErrorRowsPresent(timeoutMs = 30000) {
        await expect
            .poll(async () => this.page.locator(this.tableRow).count(), {
                timeout: timeoutMs,
                intervals: [1000, 2000, 3000],
            })
            .toBeGreaterThan(0);
    }

    /** Click the first error row and wait until the error detail view URL loads. */
    async openFirstError() {
        await this.page.locator(this.tableRow).first().click();
        await expect(this.page).toHaveURL(/\/rum\/errors\/view\//, { timeout: 15000 });
        // Detail view readiness: the viewer container is rendered.
        await this.page.waitForSelector(this.errorViewerContainer, { timeout: 15000 });
    }

    /** Opens one error's detail view directly; `timestampUs` is the error row's _timestamp. */
    async gotoErrorViewer(errorId, timestampUs, org = process.env.ORGNAME || 'default') {
        const base = process.env.ZO_BASE_URL || 'http://localhost:5080';
        await this.page.goto(`${base}/web/rum/errors/view/${errorId}?timestamp=${timestampUs}&org_identifier=${org}`);
        await this.page.waitForSelector(this.errorViewerContainer, { timeout: 30000 });
    }

    /** The error viewer's breadcrumb trail lists a row whose description is exactly `text`. */
    async expectBreadcrumbDescription(text) {
        const description = this.page.locator('[data-test="error-events-timeline"] [data-test="error-event-description-default"]');
        await expect(description.filter({ hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first()).toBeVisible({ timeout: 30000 });
    }

    async expectNoBreadcrumbDescriptionContaining(text) {
        const description = this.page.locator('[data-test="error-events-timeline"] [data-test="error-event-description-default"]');
        await expect(description.filter({ hasText: text })).toHaveCount(0);
    }

    /** Records the status of every backend-trace search the Distributed Trace card sends; returns the live list. */
    watchTraceSearches() {
        const statuses = [];
        this.page.on('response', (res) => {
            if (/\/_search\?/.test(res.url()) && res.url().includes('type=traces')) statuses.push(res.status());
        });
        return statuses;
    }

    /** The card found the trace's backend spans: View Trace Details is enabled and the "not yet available" notice is gone. */
    async expectBackendTraceFound(timeoutMs = 60000) {
        await expect(this.traceCard).toBeVisible({ timeout: timeoutMs });
        await expect(this.traceCardViewDetailsBtn).toBeEnabled({ timeout: timeoutMs });
        await expect(this.traceCardNotAvailable).toHaveCount(0);
    }

    async openTraceDetailsFromCard() {
        await this.traceCardViewDetailsBtn.click();
    }

    /** View Trace Details lands on that trace's own page, in its traces stream and a real time window, in the current org. */
    async expectTraceDetailsOpenFor(traceId, stream, org = process.env.ORGNAME || 'default', timeoutMs = 30000) {
        await expect(this.page).toHaveURL(/\/traces\/trace-details\?/, { timeout: timeoutMs });
        const query = new URL(this.page.url()).searchParams;
        expect(query.get('trace_id')).toBe(traceId);
        expect(query.get('stream')).toBe(stream);
        expect(query.get('org_identifier')).toBe(org);
        const from = Number(query.get('from'));
        const to = Number(query.get('to'));
        expect(from, 'the trace window needs a start').toBeGreaterThan(0);
        expect(to, 'the trace window must end after it starts').toBeGreaterThan(from);
        await expect(this.page.locator('[data-test="trace-details-trace-id"]').first()).toContainText(traceId, { timeout: timeoutMs });
    }

    // ===== ERROR DETAIL — RAW / PRETTY STACK TRACE TABS =====

    async expectRawTabVisible() {
        await expect(this.rawTab).toBeVisible({ timeout: 15000 });
    }

    async clickRawTab() {
        await this.rawTab.click();
    }

    async clickPrettyTab() {
        // A click dispatched while the tab strip is still mounting is swallowed, the Pretty pane never renders, and every later Pretty assertion burns its full timeout against an unchanged Raw tab — so retry until the tab reports itself selected.
        await expect(async () => {
            await this.prettyTab.click({ timeout: 5000 });
            await expect(this.prettyTab).toHaveAttribute('aria-selected', 'true', { timeout: 3000 });
        }).toPass({ timeout: 30000, intervals: [500, 1000, 2000] });
    }

    /** Assert the (minified) frame text — e.g. the bundle file name — is shown. */
    async expectDetailContainsText(text) {
        await expect(this.page.getByText(text).first()).toBeVisible({ timeout: 15000 });
    }

    /** Locator for a translated pretty frame pointing at `<originalPath>:<line>:`. */
    prettyFrameLocator(originalPath, line) {
        return this.page.getByText(new RegExp(`${escapeRegex(originalPath)}:${line}:`));
    }

    /** Assert the Pretty tab resolved a frame to the ORIGINAL file + line. */
    async expectPrettyFrameVisible(originalPath, line, timeoutMs = 30000) {
        await expect(this.prettyFrameLocator(originalPath, line).first()).toBeVisible({
            timeout: timeoutMs,
        });
    }

    /** The first translated frame opens by itself, and its header closes and reopens it. */
    async expectFirstPrettyFrameToggles(originalPath, line) {
        const header = this.prettyFrameLocator(originalPath, line).first();
        const context = this.page.getByText(new RegExp(`Line ${line}:\\d+`)).first();
        await expect(context).toBeVisible({ timeout: 15000 });
        await header.click();
        await expect(context).toBeHidden();
        await header.click();
        await expect(context).toBeVisible();
    }

    /** Pretty tab's terminal "no sourcemaps" outcome — frames with no source_info render the unavailable panel, but NO frames fall through to the error panel (allSourceInfoNull is false when translatedStackTrace is empty), so matching only the two message strings missed the empty-frames path. */
    async expectPrettyUnavailableMessage(timeoutMs = 30000) {
        await this.expectPrettyUnavailableState(timeoutMs);
    }

    /**
     * Pretty tab's explicit unavailable/error state. Matches the data-test
     * containers added by this change AND the visible message text, so the
     * assertion holds against binaries built before and after the frontend
     * gained the data-test attributes (same both-builds pattern as
     * errorViewerContainer above).
     */
    async expectPrettyUnavailableState(timeoutMs = 30000) {
        await expect(
            this.prettyUnavailableState
                .or(this.prettyErrorState)
                .or(this.prettyUnavailableText)
                .or(this.prettyTranslateFailedText)
                .first(),
        ).toBeVisible({ timeout: timeoutMs });
    }

    /** The translating spinner must be gone (not hung). */
    async expectPrettyLoadingResolved(timeoutMs = 30000) {
        await expect(this.prettyLoadingText).toHaveCount(0, { timeout: timeoutMs });
    }

    /** iOS and Android errors: JS source maps cannot help, so no upload is offered. */
    async expectPrettyMobileUnsupported(timeoutMs = 30000) {
        await expect(this.prettyMobileUnsupportedState).toBeVisible({ timeout: timeoutMs });
        await expect(this.prettyMobileUnsupportedState).toContainText('Source maps do not apply to iOS and Android errors');
        await expect(this.prettyUnavailableState).toHaveCount(0);
        await expect(this.anyUploadSourceMapsBtn).toHaveCount(0);
    }

    async expectPrettyUploadOffered(timeoutMs = 30000) {
        await expect(this.prettyUploadSourceMapsBtn).toBeVisible({ timeout: timeoutMs });
        await expect(this.prettyMobileUnsupportedState).toHaveCount(0);
    }

}