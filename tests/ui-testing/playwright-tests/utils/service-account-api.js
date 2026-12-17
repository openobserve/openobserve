const { request } = require('@playwright/test');
const { getAuthHeaders, getOrgIdentifier } = require('./cloud-auth.js');

const apiBase = () => `${process.env.ZO_BASE_URL.replace(/\/$/, '')}/api/${getOrgIdentifier()}`;

const uniqueServiceAccountEmail = () => `sa_rm_${Date.now()}x${Math.floor(Math.random() * 100000)}@sa.internal`;

async function withApi(headers, fn) {
    const ctx = await request.newContext({ extraHTTPHeaders: headers });
    try {
        return await fn(ctx);
    } finally {
        await ctx.dispose();
    }
}

async function createServiceAccountViaApi(email) {
    return withApi(getAuthHeaders(), async (ctx) => {
        const resp = await ctx.post(`${apiBase()}/service_accounts`, {
            data: { email, first_name: 'Remove', last_name: 'Access' },
        });
        if (resp.status() !== 200) throw new Error(`create ${email}: ${resp.status()} ${await resp.text()}`);
        return (await resp.json()).token;
    });
}

async function listServiceAccountEmails() {
    return withApi(getAuthHeaders(), async (ctx) => {
        const resp = await ctx.get(`${apiBase()}/service_accounts`);
        if (resp.status() !== 200) throw new Error(`list service accounts: ${resp.status()}`);
        return ((await resp.json()).data ?? []).map((a) => a.email);
    });
}

async function deleteServiceAccountViaApi(email) {
    return withApi(getAuthHeaders(), async (ctx) => {
        const resp = await ctx.delete(`${apiBase()}/service_accounts/${encodeURIComponent(email)}`);
        return resp.status();
    });
}

// Basic auth with the account's own token and no session cookie, so a 401 reflects the account itself.
async function statusAsServiceAccount(email, token) {
    const basic = Buffer.from(`${email}:${token}`).toString('base64');
    return withApi({ Authorization: `Basic ${basic}` }, async (ctx) => (await ctx.get(`${apiBase()}/users`)).status());
}

// Seeds accounts via the API and deletes exactly those it created, newest first.
function createServiceAccountTracker() {
    let created = [];
    return {
        async seed() {
            const email = uniqueServiceAccountEmail();
            created.push(email);
            const token = await createServiceAccountViaApi(email);
            return { email, token };
        },
        async cleanup() {
            for (const email of [...created].reverse()) {
                await deleteServiceAccountViaApi(email).catch(() => {});
            }
            created = [];
        },
    };
}

module.exports = {
    createServiceAccountTracker,
    uniqueServiceAccountEmail,
    createServiceAccountViaApi,
    listServiceAccountEmails,
    deleteServiceAccountViaApi,
    statusAsServiceAccount,
};
