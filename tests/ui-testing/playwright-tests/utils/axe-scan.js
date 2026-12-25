const WCAG_A_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * Runs axe on the given selectors (the whole page by default).
 * A caller must check `passes` too: an empty page also reports no violations.
 */
async function axeScan(page, { include = ['body'], exclude = [], tags = WCAG_A_AA } = {}) {
  if (!(await page.evaluate(() => Boolean(window.axe)))) {
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  }
  // A half-faded element reports a contrast it does not have at rest.
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
  );
  return page.evaluate(
    async (scan) => {
      const result = await window.axe.run(
        { include: scan.include.map((s) => [s]), exclude: scan.exclude.map((s) => [s]) },
        { runOnly: { type: 'tag', values: scan.tags } },
      );
      return {
        passes: result.passes.length,
        violations: result.violations.flatMap((v) =>
          v.nodes.map((n) => ({
            rule: v.id,
            target: n.target.flat().join(' '),
            reason: n.failureSummary?.split('\n')[1]?.trim() ?? '',
          })),
        ),
      };
    },
    { include, exclude, tags },
  );
}

module.exports = { axeScan };
