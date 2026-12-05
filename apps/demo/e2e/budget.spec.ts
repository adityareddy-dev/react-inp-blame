import { expect, test } from '@playwright/test';
import type { InteractionReport } from 'react-inp-blame';
import { clearReports, settle } from './page';

const prod = process.env.INP_MODE === 'prod';
const profiling = Boolean(process.env.INP_REACT_PROFILING) && !process.env.INP_REACT_LEGACY;
const hasDurations = !prod || profiling;

// src/Budget.tsx: a click re-renders Orders (3,000 rows) and then Metrics (6,000), past the walk's budget of
// 5,000 components. Until 0.7.0 a production build, which has only counts to go
// on, blamed Orders, the subtree the walk reached first and counted in full.
test('a render past the walk budget is not blamed on the subtree the walk reached first', async ({ page }) => {
  await page.goto('/#budget');
  await page.waitForSelector('[data-test=trigger]');
  await settle(page);
  await clearReports(page);
  await page.click('[data-test=trigger]');
  await expect(page.locator('[data-test=trigger]')).toHaveText('Refresh (1)');
  const handle = await page.waitForFunction(() => window.__REACT_INP_BLAME__.last());
  const r = (await handle.jsonValue()) as InteractionReport;
  await test.info().attach('verdict', { body: r.verdict, contentType: 'text/plain' });
  await test.info().attach('report', { body: JSON.stringify(r, null, 2), contentType: 'application/json' });
  expect(r.commits.some((c) => c.truncated)).toBe(true);
  expect(r.explanation.blame.kind).toBe('render');
  // Development and profiling builds have React's durations, which cover every subtree whether the walk reached it or not.
  // Neither branch is guaranteed to carry 60% of the render, so the path may also stay at Budget.
  if (!hasDurations) expect(r.explanation.blame.name).toBe('Budget');
  else expect(['Budget', 'Orders', 'Metrics']).toContain(r.explanation.blame.name);
  expect(r.verdict).not.toMatch(/mostly Order\b/);
  // Budget holds the state and re-rendered itself, so the walk knows the render started there. In production
  // the verdict says what it can't know: which components past the cut took the time. A development or profiling
  // build says only that the count is partial, as 0.20.0 did.
  expect(r.commits.find((c) => c.truncated)?.pathStart).toBe('only-root');
  expect(r.explanation.blame.detail).toMatch(/the rest not walked$/);
  if (!hasDurations) expect(r.verdict).toContain("The walk stopped partway through that render, so which components took the time isn't known.");
  else expect(r.verdict).toMatch(/The component count is partial: the walk stopped at its budget or at its depth limit\.$/);
});
