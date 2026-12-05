// MCP OAuth connect: an open-registration app on a loopback address signs in through the
// consent page, is allowed once and cancelled once, then the person makes it read-only and revokes it.
const crypto = require('crypto');
const http = require('http');
const { test, expect } = require('@playwright/test');
const { getAuthHeaders } = require('../utils/cloud-auth.js');

const BASE = () => (process.env.ZO_BASE_URL || 'http://localhost:5080').replace(/\/$/, '');
const uniq = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString('hex')}`;
const byTest = (id) => `[data-test="${id}"]`;

async function call(request, method, path, data) {
  const opts = { headers: getAuthHeaders(), failOnStatusCode: false };
  if (data !== undefined) opts.data = data;
  const response = await request[method](`${BASE()}${path}`, opts);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (_) {
    body = text;
  }
  return { status: response.status(), body };
}

async function ok(request, method, path, data) {
  const r = await call(request, method, path, data);
  if (r.status >= 300) throw new Error(`${method.toUpperCase()} ${path} -> ${r.status}`);
  return r.body;
}

/** S256 PKCE pair; the verifier is never sent, only its challenge. */
function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function authorizeUrl(clientId, callback, state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: callback,
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    state,
  });
  return `${BASE()}/oauth/authorize?${params}`;
}

async function signIn(page, email, password) {
  const internal = page.locator(byTest('login-as-internal-user'));
  if (await internal.first().isVisible().catch(() => false)) await internal.first().click();
  await page.locator(byTest('login-user-id-field')).fill(email);
  await page.locator(byTest('login-password-field')).fill(password);
  await page.locator(byTest('login-sign-in')).click();
}

/** The app's loopback listener: answers the browser and keeps nothing but the page it lands on. */
async function loopbackApp() {
  const server = http.createServer((_, res) => res.end('done'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, callback: `http://127.0.0.1:${server.address().port}/callback` };
}

async function landedOn(page, callback) {
  await page.waitForURL((url) => url.href.startsWith(callback), { timeout: 30000 });
  return new URL(page.url());
}

test.describe.configure({ mode: 'serial' });

test.describe('MCP OAuth connect', { tag: ['@mcpOAuth', '@enterprise'] }, () => {
  let apiContext;
  let context;
  let page;
  let oauthOn = false;
  let clientId = '';
  let org = '';
  let app;
  const email = `mcp_pw_${uniq()}@example.com`;
  const password = `Mcp#9${crypto.randomBytes(9).toString('base64url')}aZ`;

  test.beforeAll(async ({ browser, playwright }) => {
    apiContext = await playwright.request.newContext();
    const meta = await call(apiContext, 'get', '/.well-known/oauth-authorization-server');
    oauthOn = meta.status === 200 && meta.body?.registration_endpoint === `${BASE()}/oauth/register`;
    if (!oauthOn) return;

    app = await loopbackApp();
    const home = process.env.ORGNAME || 'default';
    org = (await ok(apiContext, 'post', '/api/organizations', { name: `mcp_pw_${uniq()}` })).identifier;
    for (const target of [home, org]) {
      await ok(apiContext, 'post', `/api/${target}/users`, {
        email,
        password,
        first_name: 'Mcp',
        last_name: 'Tester',
        role: 'admin',
      });
    }
    const registered = await apiContext.post(`${BASE()}/oauth/register`, {
      data: { client_name: `PW Agent ${uniq()}`, redirect_uris: [app.callback], token_endpoint_auth_method: 'none' },
    });
    expect(registered.status()).toBe(201);
    clientId = (await registered.json()).client_id;

    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
  });

  test.afterAll(async () => {
    if (oauthOn) await call(apiContext, 'delete', `/api/${process.env.ORGNAME || 'default'}/users/${encodeURIComponent(email)}`);
    await context?.close();
    app?.server.close();
    await apiContext?.dispose();
  });

  test.beforeEach(() => {
    test.skip(!oauthOn, 'the server runs with MCP OAuth off (O2_MCP_OAUTH_ENABLED=false)');
  });

  test('signed out, authorize goes through login, the org picker and consent; Allow returns a code', async () => {
    await page.goto(authorizeUrl(clientId, app.callback, 'state-allow'));
    await expect(page).toHaveURL(/\/web\/login/, { timeout: 30000 });
    await signIn(page, email, password);
    await expect(page).toHaveURL(/\/web\/oauth\/consent\?/, { timeout: 30000 });

    await expect(page.locator(byTest('mcp-oauth-picker'))).toBeVisible({ timeout: 30000 });
    await page.locator(byTest(`mcp-oauth-org-${org}`)).click();
    await page.locator(byTest('mcp-oauth-org-continue')).click();

    const consent = page.locator(byTest('mcp-oauth-consent'));
    await expect(consent).toBeVisible({ timeout: 30000 });
    await expect(consent.locator(byTest('mcp-oauth-app-title'))).toHaveText('Unverified app on this computer');
    await expect(consent.locator(byTest('mcp-oauth-remote-machine'))).toBeVisible();
    await expect(consent.locator(byTest('mcp-oauth-access-read'))).toHaveAttribute('data-state', 'checked');
    await expect(consent.locator(byTest('mcp-oauth-access-role'))).toHaveAttribute('data-state', 'unchecked');
    // The later tests narrow this grant to read only, so it must start at the role.
    await consent.locator(byTest('mcp-oauth-access-role')).click();
    await expect(consent.locator(byTest('mcp-oauth-access-role'))).toHaveAttribute('data-state', 'checked');
    await consent.locator(byTest('mcp-oauth-allow')).click();

    const url = await landedOn(page, app.callback);
    expect(url.searchParams.get('state')).toBe('state-allow');
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('error')).toBeNull();
  });

  test('a second authorize for the same app continues, and Cancel returns access_denied', async () => {
    await page.goto(authorizeUrl(clientId, app.callback, 'state-cancel'));
    await expect(page.locator(byTest('mcp-oauth-picker'))).toBeVisible({ timeout: 30000 });
    await page.locator(byTest(`mcp-oauth-org-${org}`)).click();
    await page.locator(byTest('mcp-oauth-org-continue')).click();

    const card = page.locator(byTest('mcp-oauth-continue'));
    await expect(card).toBeVisible({ timeout: 30000 });
    await expect(card.locator(byTest('mcp-oauth-continue-as'))).toContainText(email);
    await expect(card.locator(byTest('mcp-oauth-access'))).toHaveText('Access: What your role allows');
    await expect(page.locator(byTest('mcp-oauth-consent'))).toHaveCount(0);
    await card.locator(byTest('mcp-oauth-cancel')).click();

    const url = await landedOn(page, app.callback);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('state-cancel');
    expect(url.searchParams.get('code')).toBeNull();
  });

  test('My Connected apps lists the connection, Make read-only narrows it and Revoke removes it', async () => {
    await page.goto(`${BASE()}/web/connected-apps?org_identifier=${org}`);
    const table = page.locator(byTest('connected-apps-table'));
    const revoke = table.locator('[data-test^="connected-apps-revoke-"]');
    await expect(revoke).toHaveCount(1, { timeout: 30000 });
    const access = table.locator('[data-test^="connected-apps-access-"]');
    await expect(access).toHaveText('Your role');
    await table.locator('[data-test^="connected-apps-make-read-only-"]').click();
    await expect(access).toHaveText('Read only', { timeout: 30000 });
    await expect(table.locator('[data-test^="connected-apps-make-read-only-"]')).toHaveCount(0);
    await revoke.click();
    await page.locator(byTest('o-dialog-primary-btn')).click();
    await expect(page.locator(byTest('connected-apps-empty'))).toBeVisible({ timeout: 30000 });

    const left = await page.evaluate(async (target) => {
      const r = await fetch(`/api/${target}/mcp_oauth/grants/me`, { headers: { 'X-O2-CSRF': '1' } });
      return (await r.json()).grants.length;
    }, org);
    expect(left).toBe(0);
  });
});
