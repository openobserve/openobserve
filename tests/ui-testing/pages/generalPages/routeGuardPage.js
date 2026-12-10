import { expect } from '@playwright/test';

/** Internal pages that must not be reachable in a shipped build. */
export class RouteGuardPage {
    constructor(page) {
        this.page = page;
        // The removed demo rendered its own heading; the URL alone is not the tell.
        this.emptyStateDemoHeading = page.getByText('Empty states', { exact: false });
        this.notFoundHeading = page.getByText('Page not found', { exact: false });
        this.enterpriseLockedPage = page.locator('[data-test="enterprise-feature-locked"]');
    }

    /** Navigate to an app route under /web, carrying the org identifier; a route that already has a query gets it appended. */
    async gotoAppRoute(routePath, orgIdentifier) {
        const org = orgIdentifier || process.env.ORGNAME || 'default';
        const base = process.env.ZO_BASE_URL.replace(/\/$/, '');
        const separator = routePath.includes('?') ? '&' : '?';
        await this.page.goto(`${base}/web/${routePath}${separator}org_identifier=${org}`);
        await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    }

    /** build_type as the server reports it, so an edition-specific guard can be skipped elsewhere. */
    async getBuildType() {
        const base = process.env.ZO_BASE_URL.replace(/\/$/, '');
        return await this.page.evaluate(async (url) => {
            try {
                const r = await fetch(`${url}/config`, { credentials: 'include' });
                return (await r.json()).build_type || 'unknown';
            } catch {
                return 'unknown';
            }
        }, base);
    }

    async expectEmptyStateDemoNotRendered() {
        await expect(this.emptyStateDemoHeading).toHaveCount(0, { timeout: 10000 });
    }

    /** A removed route falls through to the 404 view rather than changing the URL. */
    async expectNotFoundRendered() {
        await expect(this.notFoundHeading.first()).toBeVisible({ timeout: 15000 });
    }

    /** The shared upgrade screen for `featureKey`, showing that feature's own pitch. */
    async expectEnterpriseLocked(featureKey, pitch) {
        await expect(this.page).toHaveURL(new RegExp(`/(enterprise-|settings/|ai/|iam/)?locked\\?feature=${featureKey}(&|$)`), { timeout: 15000 });
        await expect(this.enterpriseLockedPage).toBeVisible({ timeout: 15000 });
        await expect(this.enterpriseLockedPage).toContainText(pitch);
    }

    currentUrl() {
        return this.page.url();
    }
}
