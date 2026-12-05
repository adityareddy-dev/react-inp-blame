# Profiling build runtime cost, 2026-12-04

Paired measurement of the Vite `resolve.alias` from `react-dom/client` to `react-dom/profiling` in the
repository's own [demo app](../../apps/demo/vite.config.ts), comparing a standard production build
against the same build with `INP_REACT_PROFILING=1`. This measures the Vite alias only, not
`next build --profile`.

## Setup

- Command: `node apps/demo/bench-profiling.mjs --runs 30 --slow-runs 10 --warmup 2`
- Machine: Apple M5 Pro, 18 logical CPUs, 24 GiB RAM, macOS (`darwin 27.2.0`, `arm64`).
  1-minute load average was 5.71 before the run and 3.89 after it (5-minute: 4.88 to 4.79).
- Runtime: Node `v26.13.1`, React and `react-dom` `19.3.0`, Vite `8.3.0`, Playwright `1.63.0`,
  headless Chromium `153.0.8010.12` at 1x CPU.
- Both production builds were built back to back (`vite build` and `INP_REACT_PROFILING=1 vite build`)
  and served over local HTTP. Each scenario ran 2 discarded warm-up pairs followed by 30 paired rounds
  (10 for `slow-render`), alternating standard-first and profiling-first order in fresh browser
  contexts and pages.
- Bundle size (zlib level 9): total demo JS across 22 files went from 175.04 KiB (558,319 bytes raw)
  to 181.00 KiB (578,812 bytes raw), adding 5.95 KiB gzipped (+20.01 KiB raw). Almost all of that came
  from the `react-dom` chunk (63.54 KiB to 69.49 KiB gzipped, +6,090 of +6,094 gzipped bytes).

## Results

Every cell reports median `p50` with interquartile range `p25–p75` (nearest rank) in milliseconds.
Paired deltas are `profiling - standard` per round with 95% bootstrap intervals (10,000 resamples,
seed `20261204`). Bold deltas exclude zero. An interval containing zero is inconclusive.

Chromium quantizes Event Timing `duration` to 8 ms buckets, so small sub-millisecond or low-millisecond
shifts either stay inside the same bucket (`+0 ms`) or cross one 8 ms boundary (`+8 ms`). The unrounded
`processing` column (`processingEnd - processingStart`) shows the actual main-thread work delta.

| Scenario | N | Prod duration | Profiling duration | Duration delta [95% CI] | Prod processing | Profiling processing | Processing delta [95% CI] | Blame confidence |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| Context storm (800 `LineItem`) | 30 | 192 (184–192) | 192 (192–192) | +0 [0, 0] | 162.8 (162.8–162.9) | 163.3 (163.1–163.6) | **+0.4 [+0.4, +0.6]** | inferred -> measured |
| Big list (filter 3,000 rows, 1,440 `Row`) | 30 | 160 (160–160) | 168 (168–168) | **+8 [+8, +8]** | 157.1 (157.0–157.6) | 158.4 (158.0–159.2) | **+1.4 [+0.9, +1.7]** | inferred -> measured |
| Lifted state (600 `NavItem`) | 30 | 128 (120–128) | 128 (128–128) | +0 [0, 0] | 122.4 (119.9–122.4) | 122.8 (122.7–123.1) | **+0.6 [+0.3, +1.1]** | inferred -> measured |
| Layout thrash (400 `PriceTicker` + layout) | 30 | 152 (152–152) | 152 (152–152) | +0 [0, 0] | 126.7 (126.2–127.1) | 127.5 (127.1–128.0) | **+0.8 [+0.2, +1.1]** | measured -> measured |
| Cascading effect (click + 400 `Detail` follow-up) | 30 | 32 (32–40) | 32 (32–32) | +0 [0, 0] | 1.3 (1.2–1.4) | 1.4 (1.3–1.5) | +0.1 [0.0, +0.2] | measured -> measured |
| Slow render (250 `Section`) | 10 | 2528 (2528–2528) | 2528 (2528–2528) | +0 [0, 0] | 2502.3 (2502.2–2502.4) | 2502.4 (2502.3–2502.8) | +0.1 [-0.1, +0.5] | inferred -> measured |
| Handler hog (120 ms handler, 0 commits) | 30 | 120 (120–120) | 120 (120–120) | +0 [0, 0] | 119.1 (119.0–119.1) | 119.0 (119.0–119.1) | 0.0 [-0.1, 0.0] | measured -> measured |
| Restyle storm (1 component, 30,000 cells) | 30 | 112 (112–120) | 112 (104–112) | -8 [-8, 0] | 1.5 (1.5–1.6) | 1.6 (1.5–1.7) | 0.0 [0.0, +0.1] | measured -> measured |
| Control (memoised, 1 component) | 12* | 40 (40–40) | 40 (40–40) | +0 [0, 0] | 1.3 (1.3–1.3) | 1.4 (1.3–1.5) | 0.0 [0.0, +0.2] | measured -> measured |

\* `fine` ran 30 paired rounds (all 30 commits walked on both builds), of which 16 standard runs,
19 profiling runs, and 12 paired rounds emitted an Event Timing entry above the observer threshold.

## Takeaways

- **Overhead tracks rendered component count, not render time.** With zero React commits (`handler-hog`)
  or one component (`restyle-storm`, `fine`), `processing` moved by 0.0 ms. A 2.5-second render across
  251 components (`slow-render`) moved by +0.1 ms (inconclusive). Across 400 to 1,440 rendered
  components, `react-dom/profiling` added 0.4 to 1.4 ms of processing time, roughly 0.5 to 2 µs per
  rendered component on this machine.
- **Median Event Timing duration stayed flat in 8 of 9 scenarios.** Paired duration delta was 0 ms in
  7 scenarios and an inconclusive -8 [-8, 0] ms in `restyle-storm` (where both build medians stayed
  at 112 ms). Only `big-list` shifted by one 8 ms rounding step (160 ms to 168 ms) because its +1.4 ms
  processing delta pushed a 157 ms render across the next 8 ms boundary.
- **Follow-up commits and library walks stayed flat.** In `cascading-effect`, time from interaction
  start to the 400-component follow-up commit was 116.1 ms in standard production and 116.0 ms in
  profiling (paired delta -0.7 [-1.7, +0.3] ms, inconclusive). Median `walkMs` delta for
  `react-inp-blame` itself was 0.0 to +0.1 ms across all nine scenarios.
- **Every render-blamed scenario moved from `inferred` to `measured`.** `reactBuild` reported
  `'profiling'` and `hasDurations` flipped from `false` to `true` across all committed scenarios while
  keeping production minification.
- **Limit of this test:** These figures are from one synthetic Vite demo on a fast desktop CPU at 1x.
  Slower mobile devices and larger component trees will scale the per-component timing cost upward in
  proportion to CPU speed and rendered fiber count.
