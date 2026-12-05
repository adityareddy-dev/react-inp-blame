import { expect, test, type Page } from '@playwright/test';
import type { InteractionReport } from 'react-inp-blame';
import { clearReports, interact, lastReport, settle, testAttribute, waitForFrames } from './page';

const prod = process.env.INP_MODE === 'prod';
const profiling = Boolean(process.env.INP_REACT_PROFILING) && !process.env.INP_REACT_LEGACY;
const hasDurations = !prod || profiling;

// The desktop attribution checks again, tapped on a phone: a Pixel 7 in Chromium with its CPU slowed
// four times, as Lighthouse slows it for a mobile run, and an iPhone 15 in WebKit. Both have a touch
// screen and a phone's viewport, so a tap is the pointer and touch events a phone sends and the click
// it makes from them. The tool has to blame what it blames for a mouse click in attribution.spec.ts.
// WebKit gets no CPU slowdown (that goes through Chromium's DevTools protocol), no Long Animation
// Frames and a clock in whole milliseconds, so there forced layout and a handler's script go unseen
// and every render blame is inferred, as in cross-browser.spec.ts.
test.beforeEach(async ({ page, browserName }) => {
  if (browserName !== 'chromium') return;
  // Set once on the page, it holds across the navigations the test makes.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
});

const renderConfidence = (browserName: string) => (!hasDurations || browserName !== 'chromium' ? 'inferred' : 'measured');

/**
 * Waits for the click a tap ends in to join the newest report. Chromium paints the pointerdown and
 * pointerup before it runs the click, and their entries can come before the click's: a report built
 * from them alone, when they are slow or a later render makes it worth publishing, gets the click as a
 * revision. Gives up quietly, so a tap that never became a click fails on what the test asserts rather
 * than here.
 */
async function waitForClick(page: Page): Promise<void> {
  await page
    .waitForFunction(() => window.__REACT_INP_BLAME__.last()?.entries.some((e) => e.name === 'click'), null, { timeout: 8_000 })
    .catch(() => {});
}

/** Taps the element and waits for the report to hold the tap's click. */
async function tap(page: Page, selector: string): Promise<void> {
  await page.locator(selector).tap();
  await waitForClick(page);
}

test('a tap is one interaction, named after its click, on the button that was tapped', async ({ page, browserName }) => {
  const r = await interact(page, 'context-storm', () => tap(page, '[data-test=trigger]'));

  // pointerdown, pointerup and the click a phone makes from the touch share one interactionId, so the
  // tap is one report, named after its click as a mouse click's is. The touch events, and the mouse
  // events a phone sends for pages that listen only for a mouse, have no interactionId and stay out of it.
  const reports: InteractionReport[] = await page.evaluate(() => window.__REACT_INP_BLAME__.reports());
  expect(reports.map((x) => x.interactionId)).toEqual([r.interactionId]);
  const names = r.entries.map((e) => e.name);
  expect(names).toContain('click');
  expect(names.filter((n) => !['pointerdown', 'pointerup', 'click'].includes(n))).toEqual([]);
  expect(r.type).toBe('click');
  // Playwright's tap lifts the finger at once, so none of it is a finger resting on the screen.
  expect(r.holdMs).toBeLessThan(100);

  // The label is the button's text in a development build and, where labels come from attributes only, its data-test.
  expect(r.target?.selector).toContain(testAttribute('trigger'));
  expect(r.target?.label).toMatch(prod ? /^button "trigger"$/ : /^button "Add to cart \(\d+\)"$/);
  expect(r.target?.component).toBe('ContextStorm');

  const c = r.commits[0];
  expect(c?.hotPath).toContain('OrderSummary');
  expect(c?.components[0].name).toBe('LineItem');
  expect(c?.components[0].count).toBeGreaterThanOrEqual(800);
  expect(r.explanation.blame).toMatchObject({ kind: 'render', name: 'OrderSummary', confidence: renderConfidence(browserName) });
});

test('layout thrash: the tap is blamed on LayoutThrash and its 400 PriceTicker rows', async ({ page, browserName }) => {
  const r = await interact(page, 'layout-thrash', async () => {
    await tap(page, '[data-test=trigger]');
    if (browserName !== 'chromium') return;
    // As in attribution.spec.ts, the frame carrying the forced layout can revise the report after it is published.
    await page
      .waitForFunction(() => (window.__REACT_INP_BLAME__.last()?.frames ?? []).reduce((a, f) => a + f.forcedLayout, 0) > 4, null, { timeout: 5_000 })
      .catch(() => {});
  });
  expect(r.commits[0]?.components.map((x) => x.name)).toContain('PriceTicker');
  if (browserName === 'chromium') {
    expect(r.explanation.blame).toMatchObject({ kind: 'layout', name: 'LayoutThrash', detail: 'PriceTicker ×400', confidence: 'measured' });
  } else {
    // Without Long Animation Frames the forced layout is unknown, and the same rows carry the blame as a render.
    expect(r.frames).toBeNull();
    expect(r.explanation.blame).toMatchObject({ kind: 'render', name: 'LayoutThrash', detail: 'PriceTicker ×400', confidence: 'inferred' });
  }
});

// The row's line under its title was cut to one line with an ellipsis, and in a panel 372 px wide the cut
// came on the name the line is there to give: "browser recalculated styles and layout · 315 ms in LayoutT…".
test("layout thrash: the row's blame line in the panel shows the name, with nothing cut off", async ({ page, browserName }) => {
  await interact(page, 'layout-thrash', async () => {
    await tap(page, '[data-test=trigger]');
    if (browserName !== 'chromium') return;
    // The forced layout's frame revises the report to its longer line.
    await page
      .waitForFunction(() => window.__REACT_INP_BLAME__.last()?.explanation.blame.kind === 'layout', null, { timeout: 5_000 })
      .catch(() => {});
  });
  await page.locator('#react-inp-blame .badge').tap();
  const line = page.locator('#react-inp-blame .panel .row .blame').first();
  await expect(line).toContainText('LayoutThrash');
  const lines = await page.locator('#react-inp-blame .panel .row').first().locator('.blame').evaluateAll((els) => els.map((el) => ({ text: el.textContent, cut: el.scrollWidth > el.clientWidth })));
  for (const { text, cut } of lines) expect(cut, `"${text}" is cut off`).toBe(false);
});

test('handler hog: no React render, and the tap is the handler that ran', async ({ page, browserName }) => {
  const r = await interact(page, 'handler-hog', async () => {
    await tap(page, '[data-test=trigger]');
    if (browserName === 'chromium') await waitForFrames(page);
  });
  expect(r.commits.length).toBe(0);
  if (prod) expect(r.target?.handler).toBeTruthy();
  else expect(r.target?.handler).toBe('computeChecksum');
  if (browserName === 'chromium') {
    // The handler busy-waits 120 ms on the page's clock, which the CPU slowdown does not stretch.
    expect(r.explanation.blame).toMatchObject({ kind: 'script', name: r.target?.handler, confidence: 'measured' });
    expect(r.explanation.blame.ms).toBeGreaterThanOrEqual(60);
  } else {
    // Nothing timed the script, but React rendered nothing, so the working time is the handler's, measured.
    expect(r.frames).toBeNull();
    expect(r.explanation.blame).toMatchObject({ kind: 'handler', name: r.target?.handler, confidence: 'measured' });
    expect(r.explanation.blame.ms).toBeGreaterThanOrEqual(60);
  }
});

test('cascading effect: the heavy second render the tap sets off is named', async ({ page, browserName }) => {
  const r = await interact(page, 'cascading-effect', async () => {
    await page.locator('[data-test=trigger]').tap();
    // Only Chromium waits for the click. WebKit, when it paints the tap before Detail's render, can
    // report the page's first pointerdown alone, the one entry a browser reports however quick it was,
    // and never a click, which was too quick to be observed. The render joins that report instead.
    if (browserName === 'chromium') await waitForClick(page);
  });
  // As on the desktop, Detail's render can land before or after the paint; either way it is named.
  const all = [...r.commits, ...r.followUps];
  // A report of that pointerdown alone ends at its paint, and the tap's own commit, the click's re-render
  // of CascadingEffect, lands within a millisecond of it. Just after, it is too small to be a later
  // render and is left out, so Detail's render can be all the report holds.
  const pointerdownOnly = browserName !== 'chromium' && r.type === 'pointerdown';
  expect(all.length).toBeGreaterThanOrEqual(pointerdownOnly ? 1 : 2);
  const heavy = all.reduce((a, b) => (b.rendered > a.rendered ? b : a));
  expect(heavy.components.map((x) => x.name)).toContain('Detail');
  expect(heavy.rendered).toBeGreaterThanOrEqual(400);
  expect(heavy.joinedBy).toBe('exact');
});

test('slow render: tapping a checkbox is the onChange handler React fires from the click', async ({ page }) => {
  const r = await interact(page, 'slow-render', () => tap(page, '[data-test=archived]'));
  expect(r.target?.selector).toContain(testAttribute('archived'));
  if (prod) expect(r.target?.handler).toBeTruthy();
  else expect(r.target?.handler).toBe('includeArchived');
  expect(r.unjoinedCommits, r.verdict).toBe(0);
  expect(r.commits[0]?.components[0]).toMatchObject({ name: 'Section' });
  expect(r.explanation.blame).toMatchObject({ kind: 'render', name: 'SlowRender' });
});

// A finger usually rests on the screen for a moment before it lifts. The pointerdown is presented while
// it rests and the click only after it lifts; INP counts the slower of the two, and the rest of the
// span is holdMs. Playwright's tap lifts at once, so the touch is sent through the DevTools protocol.
const HOLD_MS = 250;

// A finger enters what it taps: pointerover and pointerenter come with the touch, and an update they make is
// rendered in a task of its own, at the priority React gives a hover. With the finger held a moment, that
// render comes between the pointerup and the click, and it is the tap's.
test("a tap's own hover render is the tap's: the card the finger enters opens as part of it", async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the touch is held through the DevTools protocol, which is Chromium only');
  await page.goto('/#ambient');
  await page.waitForSelector('[data-test=tap]');
  await settle(page);
  await clearReports(page);
  const cdp = await page.context().newCDPSession(page);
  const box = await page.locator('[data-test=tap]').boundingBox();
  if (!box) throw new Error('the button has no box to touch');
  const touch = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] });
  await page.waitForTimeout(150);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForSelector('[data-test=tap-cells]');
  await expect(page.locator('[data-test=tap]')).toHaveText('Tap (1)');
  const r = await lastReport(page);
  const rendered = [...r.commits, ...r.followUps].flatMap((c) => c.components.map((x) => x.name));
  expect(rendered, r.verdict).toContain('Cell');
});

test(`a finger held down ${HOLD_MS} ms is kept out of the headline, in holdMs`, async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the touch is held through the DevTools protocol, which is Chromium only');
  const r = await interact(page, 'handler-hog', async () => {
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator('[data-test=trigger]').boundingBox();
    if (!box) throw new Error('the trigger has no box to touch');
    const touch = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] });
    await page.waitForTimeout(HOLD_MS);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitForClick(page);
    await waitForFrames(page);
  });
  const click = r.entries.find((e) => e.name === 'click');
  expect(click, r.entries.map((e) => e.name).join(', ')).toBeTruthy();
  // The press's entry is in the report, so holdMs spans from it. A first tap's pointerdown can paint under
  // the 16 ms floor and come only as its first-input copy, which can arrive with the click or after it.
  expect(r.entries.map((e) => e.name)).toContain('pointerdown');
  // The headline is the click's own time, and the finger's rest is beside it rather than in it.
  expect(r.type).toBe('click');
  expect(r.duration).toBe(click!.duration);
  expect(r.holdMs).toBeGreaterThanOrEqual(HOLD_MS * 0.8);
  expect(r.explanation.blame).toMatchObject({ kind: 'script', name: r.target?.handler, confidence: 'measured' });
});

// The lab was laid out for a desktop, its links in a 230 px column beside the scenario and the report in a
// 440 px one, so a phone's browser widened every lab page to about 1,000 px to fit it. The screen then showed
// the top-left corner of that, and the badge, fixed to the bottom-left of the widened page, started a
// thousand pixels below what the screen showed. On a phone the columns stack.
test('the sign-in page and every lab page fit the phone, with the badge on the screen at load', async ({ page }) => {
  const screen = page.viewportSize()!;
  await page.goto('/#lab/context-storm');
  await page.waitForSelector('.labnav a');
  const labPages = await page.locator('.labnav a').evaluateAll((links) => links.map((a) => a.getAttribute('href')!));
  expect(labPages.length).toBeGreaterThanOrEqual(9);
  for (const path of ['/', ...labPages.map((hash) => `/${hash}`)]) {
    // A new page each time, as a person opens a link, rather than the scroll a hash change keeps.
    await page.goto('about:blank');
    await page.goto(path);
    const badge = page.locator('#react-inp-blame .badge');
    // The restyle storm lays out 30,000 cells as it loads, which on the slowed CPU takes seconds.
    await expect(badge).toBeVisible({ timeout: 15_000 });
    const fit = await page.evaluate(() => ({ innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(fit, `${path} is as wide as the screen`).toEqual({ innerWidth: screen.width, scrollWidth: screen.width });
    const box = (await badge.boundingBox())!;
    expect(box.x, `the badge on ${path} starts on the screen`).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, `the badge on ${path} ends on the screen, ${screen.height} px high`).toBeLessThanOrEqual(screen.height);
  }
});

// A tap on the badge or the close button is an interaction to the browser, on #react-inp-blame, and on a
// phone opening the panel can take longer than the page's own taps. Up to 0.18.0 one look at the panel could
// make it the page's INP, with no row to explain it, and each tap on the panel added to the interactions.
test("the badge and panel's own taps are not the page's: INP stays on the tap in the lab", async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebKit, with no CPU slowdown, paints these taps under the 16 ms floor, so they send no entry to leave out');
  await page.goto('/#lab/fine');
  await page.waitForSelector('[data-test=trigger]');
  const badge = page.locator('#react-inp-blame .badge');
  await expect(badge).toBeVisible();
  await settle(page);
  await clearReports(page);
  // What the browser sends at the library's 16 ms floor: each interaction's longest entry, and whether it was on the overlay.
  await page.evaluate(() => {
    const seen = new Map<number, { ms: number; overlay: boolean }>();
    (window as unknown as { seen: typeof seen }).seen = seen;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as PerformanceEventTiming[]) {
        if (!e.interactionId) continue;
        const was = seen.get(e.interactionId);
        seen.set(e.interactionId, { ms: Math.max(was?.ms ?? 0, e.duration), overlay: (was?.overlay ?? false) || (e.target as Element | null)?.id === 'react-inp-blame' });
      }
    }).observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit);
  });
  await page.locator('[data-test=trigger]').tap();
  const panel = page.locator('#react-inp-blame .panel');
  await badge.tap();
  await expect(panel).toBeVisible();
  await page.locator('#react-inp-blame .panel .x').tap();
  await expect(panel).toBeHidden();
  await badge.tap();
  await expect(panel).toBeVisible();
  // The entries come after each tap is painted.
  await page.waitForTimeout(1_000);
  const { seen, inp, count } = await page.evaluate(() => ({
    seen: [...(window as unknown as { seen: Map<number, { ms: number; overlay: boolean }> }).seen],
    inp: window.__REACT_INP_BLAME__.inp(),
    count: (performance as Performance & { interactionCount: number }).interactionCount,
  }));
  const entries = `entries by interaction: ${JSON.stringify(seen)}`;
  const own = seen.filter(([, x]) => x.overlay);
  const tapped = seen.filter(([, x]) => !x.overlay);
  expect(own.length, entries).toBeGreaterThan(0);
  expect(tapped.length, entries).toBe(1);
  const [[id, lab]] = tapped;
  expect(inp, entries).toMatchObject({ interactionId: id, value: lab.ms });
  expect(inp?.report?.target?.selector).toContain(testAttribute('trigger'));
  // The browser counts every tap, and those on the overlay come off its count.
  expect(inp?.interactionCount, entries).toBe(count - own.length);

  // Clear starts INP over from the browser's count, which took the Clear tap at its release, before its
  // handler cleared. Taken off again when its entries came, one tap in the lab after it read "0 interactions".
  await page.locator('#react-inp-blame .panel .clear').tap();
  await page.locator('[data-test=trigger]').tap();
  await page.waitForTimeout(1_000);
  const after = await page.evaluate(() => ({
    seen: [...(window as unknown as { seen: Map<number, { ms: number; overlay: boolean }> }).seen],
    inp: window.__REACT_INP_BLAME__.inp(),
  }));
  const since = `entries by interaction: ${JSON.stringify(after.seen)}`;
  const again = after.seen.filter(([id]) => !seen.some(([was]) => was === id));
  expect(again.map(([, x]) => x.overlay), since).toEqual([true, false]);
  expect(after.inp, since).toMatchObject({ interactionId: again[1][0], interactionCount: 1 });
});

test('the panel fits the phone screen, with its close button and the first row in reach', async ({ page }) => {
  // #budget is a page that fits a phone, as the lab's pages do: a page wider than the phone is widened by its
  // browser to fit, and a fixed badge sits outside what the screen shows.
  await interact(page, 'budget', () => tap(page, '[data-test=trigger]'));
  expect(await page.evaluate(() => innerWidth)).toBe(page.viewportSize()!.width);
  await page.locator('#react-inp-blame .badge').tap();
  const panel = page.locator('#react-inp-blame .panel');
  await expect(panel).toBeVisible();
  const screen = page.viewportSize()!;
  const inside = async (what: string, selector: string) => {
    const box = (await page.locator(selector).first().boundingBox())!;
    expect(box, what).not.toBeNull();
    expect(box.x, `${what} starts on the screen`).toBeGreaterThanOrEqual(0);
    expect(box.y, `${what} starts on the screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${what} ends on the screen, ${screen.width} px wide`).toBeLessThanOrEqual(screen.width);
    expect(box.y + box.height, `${what} ends on the screen, ${screen.height} px high`).toBeLessThanOrEqual(screen.height);
    return box;
  };
  await inside('the panel', '#react-inp-blame .panel');
  // Nothing of the page shows through the panel, and no row through its header as it scrolls under it. At
  // 97% the page's buttons and text could be read behind the rows on a phone.
  for (const part of ['.panel', '.panel .head']) {
    const color = await page.locator(`#react-inp-blame ${part}`).evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(color, `${part} is opaque`).toMatch(/^rgb\(/);
  }
  // A finger needs about 44 px. The close button was 24 px across before phones got a larger one, and so do
  // the rows. Clear was 24 by 15 up to 0.18.0. Hide for me, beside it since 0.20.0, is the same size.
  for (const [what, selector] of [['the close button', '.x'], ['Hide for me', '.hide'], ['Clear', '.clear']]) {
    const box = await inside(what, `#react-inp-blame .panel ${selector}`);
    expect(box.width, `${what} is wide enough for a finger`).toBeGreaterThanOrEqual(44);
    expect(box.height, `${what} is tall enough for a finger`).toBeGreaterThanOrEqual(44);
  }
  expect(await page.locator('#react-inp-blame .panel .row').first().evaluate((row) => getComputedStyle(row).paddingTop)).toBe('14px');
  await inside("the first row's milliseconds", '#react-inp-blame .panel .row .ms');
  await page.locator('#react-inp-blame .panel .x').tap();
  await expect(panel).toBeHidden();
});
