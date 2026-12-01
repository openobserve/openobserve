const { test, expect, request } = require('@playwright/test');
const testLogger = require('../utils/test-logger.js');
const { createMember, MEMBER_PASSWORD, uniqueEmail, org } = require('../IAM/iam-fixtures.js');
const { getAuthHeaders } = require('../utils/cloud-auth.js');

// Signs in on its own context: logging out ends a server session, so it must never be the shared one.
test.describe('Native sign-in session', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the cookie holds no password and logout ends the session @P1 @nativeSession', async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const baseURL = process.env['ZO_BASE_URL'];
    const orgName = process.env['ORGNAME'] || 'default';
    const password = process.env['ZO_ROOT_USER_PASSWORD'];

    const browser = await request.newContext({ baseURL });
    const signedIn = await browser.post('/auth/login', {
      data: { name: process.env['ZO_ROOT_USER_EMAIL'], password },
    });
    expect(signedIn.status()).toBe(200);

    const cookie = (await browser.storageState()).cookies.find((c) => c.name === 'auth_tokens');
    expect(cookie, 'sign-in sets the auth cookie').toBeTruthy();
    const tokens = JSON.parse(Buffer.from(cookie.value, 'base64').toString());
    // Native session ids are 26 random bytes, URL-safe base64 without padding.
    expect(tokens.access_token).toMatch(/^session [A-Za-z0-9_-]{35}$/);
    expect(Buffer.from(cookie.value, 'base64').toString()).not.toContain(password);

    const replay = await request.newContext({
      baseURL,
      extraHTTPHeaders: { Cookie: `auth_tokens=${cookie.value}` },
    });
    expect((await replay.get(`/api/${orgName}/streams`)).status()).toBe(200);

    expect((await browser.get('/config/logout')).status()).toBe(200);
    expect((await replay.get(`/api/${orgName}/streams`)).status(), 'a signed-out cookie is refused').toBe(401);

    await replay.dispose();
    await browser.dispose();
  });

  // A cookie captured before the member is deleted must be refused on its next request,
  // because deleting a member ends its sessions on the server.
  test('deleting a member ends that member\'s live session on the next request @P0 @nativeSession @ssoIdentity', async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const baseURL = process.env['ZO_BASE_URL'];
    const orgName = org();

    // Admin context: root/admin auth header, used only to create and delete the member.
    const admin = await request.newContext({ baseURL, extraHTTPHeaders: getAuthHeaders() });
    const memberEmail = uniqueEmail('ui_auto_s1_member');

    // Admin provisions the member as a local-password member of this org.
    const created = await admin.post(`/api/${orgName}/users`, {
      data: { email: memberEmail, password: MEMBER_PASSWORD, first_name: 'S1', last_name: 'Member', role: 'admin' },
    });
    expect([200, 400]).toContain(created.status());

    // The member signs in natively; only its cookie is kept for the replay.
    const memberLogin = await request.newContext({ baseURL });
    const vIn = await memberLogin.post('/auth/login', { data: { name: memberEmail, password: MEMBER_PASSWORD } });
    expect(vIn.status(), 'member signs in').toBe(200);
    const vCookie = (await memberLogin.storageState()).cookies.find((c) => c.name === 'auth_tokens');
    expect(vCookie, 'member has an auth cookie').toBeTruthy();

    const replay = await request.newContext({
      baseURL,
      extraHTTPHeaders: { Cookie: `auth_tokens=${vCookie.value}` },
    });
    // Baseline: the captured session works.
    expect((await replay.get(`/api/${orgName}/streams`)).status(), 'baseline: session works').toBe(200);

    // Admin removes the member from the org.
    const del = await admin.delete(`/api/${orgName}/users/${memberEmail}`);
    expect(del.status(), 'admin deletes the member').toBe(200);

    // The captured session must now be refused on its next request — no re-login happened.
    await expect
      .poll(async () => (await replay.get(`/api/${orgName}/streams`)).status(), {
        message: 'the revoked session is invalidated on the next request',
        timeout: 15000,
      })
      .toBe(401);

    await replay.dispose();
    await memberLogin.dispose();
    await admin.dispose();
  });
});
