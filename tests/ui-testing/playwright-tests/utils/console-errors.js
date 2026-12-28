// Collects console errors and uncaught page errors so a spec can fail on any that are not known noise.

const { expect } = require('@playwright/test');

// Each entry is a documented, known-noise exception; keep this list short.
const ALLOWLIST = [
  // The app's own browser-RUM beacon is rejected (403) on envs without a RUM token for the org.
  { urlPart: '/rum/v1/', textPart: 'Failed to load resource' },
  // The UI reads a 404 from the AutoObserve decisions probe as "decisions switch off".
  { urlPart: '/autoobserve/decisions', textPart: 'status of 404' },
  // The third-party reo.dev analytics beacon has no CORS allowance for test origins; the CORS line carries the app page as its url.
  { urlPart: 'api.reo.dev', textPart: 'Failed to load resource' },
  { urlPart: '', textPart: "Access to fetch at 'https://api.reo.dev/" },
];

function isAllowed(entry) {
  return ALLOWLIST.some((a) => entry.url.includes(a.urlPart) && entry.text.includes(a.textPart));
}

function collectConsoleErrors(page) {
  let seen = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    seen.push({ text: msg.text().slice(0, 300), url: msg.location().url || '' });
  });
  page.on('pageerror', (err) => {
    seen.push({ text: `PAGEERROR ${String(err).slice(0, 300)}`, url: '' });
  });
  return {
    // Reports only what arrived since the previous call, so each hop owns its own errors.
    expectNone(label = '') {
      const bad = seen.filter((e) => !isAllowed(e));
      seen = [];
      expect(bad.map((e) => `${e.text} @ ${e.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]}`), `console errors ${label}`).toEqual([]);
    },
  };
}

module.exports = { collectConsoleErrors, ALLOWLIST };
