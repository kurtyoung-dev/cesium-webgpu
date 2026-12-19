#!/usr/bin/env node
// Probe: the landing program's Edge cells on the shared runtime - one command
// per cell for the seat's executor, base arm and tip arm.
// @purpose Runs the cloud and water landing program's Edge cells (E-D, E-D-HDR, E-O, E-F, E-G day and night, E-H, R-14, the opt-in E-M-water globe-material capture, the opt-in 2D and Columbus-view identity cells E-ID-2d / E-ID-cv, the Chukotka cross-renderer cell E-C-chukotka, the FFT-ocean kernel-identity cell E-FFT-ifft, the opt-in W3 weather-state cells E-W-ground / E-W-ground-hdr / E-W-30km / E-W-30km-hdr, the opt-in water dive-gate cells E-DG-geiranger / E-DG-ontario / E-DG-deathvalley / E-DG-ellipsoid / E-DG-upsampled (a dive page and a collision-on control each, streamed terrain where marked online), the opt-in E-O-msaa1 single-sample orbital capture, the opt-in E-BGL (bind-group-layout census) and E-LL (default-limits device) cells, the opt-in E-ON-occupancy / E-ON-density / E-ON-shadow / E-ON-lighting cells (one experimental cloud cache family on each, set through the rig's experimental block), the opt-in E-ON-full / E-ON-full-night / E-ON-full-orbit cells (the E-G, E-G-night and E-O scenes with the single-deck march specialisation on), and the E-T teardown/device-loss cells incl. the opt-in E-T-orbital and E-T-on; the opt-in weather-dial cells E-WX-workers / E-WX-interpolation / E-WX-vertical / E-WX-populations (the engine's population request read on both pages, then the populations deck measured against the single-layer page of the same view; the vertical and worker cells read whether their dial engaged), the weather-map-on E-ON-*-wx cells, E-T-wx and E-LL-wx, the keep-device teardown cells E-T-flight-keep / E-T-on-keep (a second CesiumWidget.createAsync holds the pooled device), and E-BGL-shadow, E-CLOUD-2d, E-CLOUD-morph (held in MORPHING) and E-SKY-cube (the dynamic environment cube's six faces read back), the zero-coverage cells E-ZC-underside / E-ZC-density / E-ZC-skycube (the cloud march at coverage 0, 1e-30 and -0.5, each page's frame or cube faces compared with the clouds-off page of the same run against that page's own run-to-run band), the reconstruction start-up timeline E-RECON-timeline (one record per frame, primary reuse off and on), the fog parity cell E-A8-fog, and the opt-in subject identity cells E-ID-model / E-ID-tileset / E-ID-cumulus / E-ID-fog / E-ID-classification / E-ID-moon (a glTF model, a 3D tileset, cumulus billboards, the volumetric fog, a classification primitive over the tileset and the Moon, each page pair a control without the subject and the subject, the subjects of lib/landing-subject-dials.mjs awaited until ready and in the frame), and the opt-in transmission cell E-KHR-transmission (a glass cube that draws in Pass.OPAQUE, on six frame-sequence pages per renderer, judged by lib/landing-transmission-verdicts.mjs), and the opt-in switch-pair cells E-SW-<group> (an off page and an on page per engine switch, the switch read back from the engine, lib/landing-switch-cells.mjs, with an instrument verdict and an OFF-beside-ON switch-pair-manifest.json, lib/landing-switch-pairs.mjs)) from rigs alone on the shared runtime, staging each through lib/landing-cell-stage.mjs with a per-cell pending-pipeline wait, recording the startup timeline, an element capture, the WebGPU error gate and the GPU device census, the window.onmessage sentinel on identity cells (with an opt-in in-run positive control), the render-loop hold on identity cells (the page's own loop off from the moment it assigns window.viewer, the stage's frame number recorded for the census), the ocean displacement readback per kernel at wave time 0 and at an evolved clock, the ocean compute pass a PF-2 window must list, optionally the PF-1..PF-4 performance windows after a machine-CPU warm-up, a Markdown summary that marks provisional floors and contended or not-run lines, a capture-seam manifest for contact-sheet.mjs, the opt-in live-page readers of --readers (lib/landing-page-readers.mjs: cloud statistics, the per-frame weather tick count, the weather worker before and after teardown, the occupancy read with the refresh counters, which read NOT AVAILABLE until the engine publishes a lifetime refresh count, the auto-layout pipelines, the pipeline cache's variant keys and counters), the named console-line counts a cell declares (`consoleLines`, counted over every console line of the page), and, given a base arm's report and pre-registered bands, the base-vs-tip pixel diff and PF verdicts and, on every identity page, the default-identity-census verdict (what the page requested, which workers it started, which pipelines and labelled GPU resources it created, against the same page of the base report; lib/landing-default-identity-census.mjs).
// @status ACTIVE
// @runtime lib/probe-runtime.mjs
//
// CELLS (`--cells`, comma-separated; default the standard set without E-T):
//   E-D        default-3d-pinned                          both renderers
//   E-D-HDR    default-3d-hdr                             both renderers
//   E-O        orbital-fulldisc-6608km-msaa4-single-deck  WebGPU
//   E-O-msaa1  orbital-fulldisc-6608km-msaa1-single-deck  WebGPU (off by default)
//   E-F        cloud-flight-multideck-hdr-1080p           WebGPU
//   E-G        cloud-underside-noon-cov055                WebGPU
//   E-G-night  cloud-underside-night-cov055               WebGPU
//   E-BGL / E-LL  cloud-underside-noon-cov055 (off by default; layout census, default-limits device) WebGPU
//   E-H        globe-horizon-viewer                       both renderers
//   R-14       sky-only-sun-change (clock steps)          WebGPU
//   E-T-water  water-coast-50km-enhanced-ocean            both renderers
//   E-T-flight cloud-flight-multideck-hdr-1080p           WebGPU
//   E-T-orbital orbital-fulldisc-6608km-msaa4-single-deck (off by default) WebGPU
//   E-T-on     cloud-flight-multideck-hdr-1080p-eon (off by default; every experimental cache family on) WebGPU
//   E-ON-occupancy / -density / -shadow / -lighting  cloud-eon-<family> (off by default; one experimental cache family on) WebGPU
//   E-T-resize globe-msaa4-resize-ladder                  both renderers
//   E-T-skybox skybox-source-swap                         both renderers
//   E-M-water  globe-material-water-mask (off by default) both renderers
//   E-ID-2d    default-2d-pinned (off by default)         both renderers
//   E-ID-cv    default-columbus-pinned (off by default)   both renderers
//   E-C-chukotka water-antimeridian-chukotka (off by default) both renderers
//   E-FFT-ifft ocean-fft-patch-rebase, one page per kernel  WebGPU
//   E-W-ground / E-W-ground-hdr / E-W-30km / E-W-30km-hdr
//              w3-ew-* (off by default; weather-state)     both renderers
//   E-DG-geiranger / -ontario / -deathvalley / -ellipsoid / -upsampled
//              dive-gate-* (off by default; dive-gate)     both renderers
//   E-WX-workers / E-WX-interpolation / E-WX-vertical
//              cloud-wx-* (off by default; one weather dial on) both renderers
//   E-WX-populations cloud-wx-populations, pages single-layer and populations (off by default) WebGPU
//   E-ON-occupancy-wx / -density-wx / -shadow-wx / -lighting-wx  cloud-eon-*-wx (off by default; weather map on) WebGPU
//   E-T-wx     cloud-flight-multideck-hdr-1080p-wx (off by default; weather dials on, clock step) WebGPU
//   E-LL-wx    cloud-wx-all-dials (off by default; default-limits device, layout census) WebGPU
//   E-T-flight-keep / E-T-on-keep  the E-T-flight / E-T-on rigs, pages teardown and teardown-keep-device (off by default) WebGPU
//   E-BGL-shadow cloud-shadow-noon-cov055 (off by default; cloud shadows on, layout census) WebGPU
//   E-CLOUD-2d cloud-2d-default (off by default)          WebGPU
//   E-CLOUD-morph cloud-morph-default (off by default; morph-hold) WebGPU
//   E-SKY-cube sky-cubemap-model (off by default; sky-cube face read) WebGPU
//   E-ZC-underside cloud-underside-noon-cov055, pages clouds-off, cov-0, cov-1e-30, cov-neg-0.5 (off by default) WebGPU
//   E-ZC-density cloud-eon-density, pages clouds-off and cov-0 (off by default) WebGPU
//   E-ZC-skycube sky-cubemap-model, pages clouds-off, cov-0 and cov-1e-30 (off by default; sky-cube face read) WebGPU
//   E-RECON-timeline cloud-reconstruction-medium-1080p, pages reuse-off and reuse-on (off by default; per-frame start-up record) WebGPU
//   E-A8-fog   cloud-shadows-parity-fog (off by default; volumetric fog on, clouds off) WebGPU
//   E-ID-model ssr-off-model-over-plane, pages control (no model) and subject (off by default; identity) WebGPU
//   E-ID-tileset tileset-classification-pinned, pages control (no tileset) and subject (off by default; identity) both renderers
//   E-ID-cumulus cumulus-billboards-pinned, pages control (no clouds) and subject (off by default; identity) both renderers
//   E-ID-fog   cloud-shadows-parity-fog, pages control (fog off) and subject (off by default; identity) WebGPU
//   E-ID-classification tileset-classification-pinned, pages control (tileset alone) and subject (off by default; identity) both renderers
//   E-ID-moon  moon-full-pinned, pages control (Moon hidden) and subject (off by default; identity) both renderers
//   E-QP-default / -orbit / -flight / -ground  quality-preset-high-*-pinned, pages control (no preset) and high, E-QP-default also ultra (off by default; scene quality preset "high", "ultra") both renderers
// A cell runs on each renderer its rig declares that `--renderer` keeps. The
// table and its planning live in `lib/landing-cell-table.mjs`.
//
// With --cloud-startup-trace, every cold-start cell (E-CLOUD-cold,
// E-WX-cold-map-on and E-WX-cold-map-off) banks the first composited cloud
// frame and records native cloud pipeline intervals on the navigation clock.
// Run each with its settled peer (E-G, E-WX-map-on-peer, E-WX-map-off-peer)
// for the settled comparison. The same switch on E-ZC-underside
// banks a clouds-off canvas read for measuring the first image's contribution.
// The post-render timestamp precedes synchronous PNG readback.
//
// ONE ARM PER INVOCATION. The probe measures the tree its origin serves. The
// base-vs-tip reading is made on the tip run by handing it the base run's
// report (`--base-report`) and the wave's pre-registered bands (`--bands`, a
// JSON file of `lib/metrics/perf-band.mjs` overrides; its sha256 is recorded).
// Same-build repeats are `--runs N` (N >= 2 gives the repeat spread a band
// is sized by). A run whose `--cells` include an identity cell takes two runs
// unless `--runs` is given (`landingArgsFinalize`): the WebGL default frame
// is not deterministic on one build, so a single run has no repeat floor.
//
// WHAT A CELL RECORDS. The stage's per-dial read-back (a dial the tree does not
// have reads `applied: false`; a water dial that does so is the BEFORE arm's
// answer, any other one makes the cell NOT RUN), the startup timeline (PF-3),
// the capture, the gate's errors and unexpected losses, the GPU device census
// at the end, and with `--perf` the frame-time window (PF-1), the census
// snapshots around it (PF-4) and the per-pass window (PF-2); with
// `--pass-frame-window N` as well, N frames' GPU pass times one frame at a time
// (`perf.passFrameWindow`, recorded, read by no verdict). E-T cells run two
// pages: the scene staged, provoked and torn down (`viewer.destroy`), then the
// scene staged, provoked and its device forced lost
// (`lib/device-loss-steps.mjs`); `--owner-labels` names the GPU owners whose
// census rows must reach zero live on teardown (released by an explicit
// `destroy()` or with their device; each row says which).
//
// EVERY PAGE IS OFFLINE. The page URL is the rig's page with `renderer` and
// `offline=true` (`lib/performance-viewer-url.mjs`, the kit's URL for
// performance runs): no Cesium World Terrain and no ion base layer, so no PF
// window or pixel diff reads network-streamed tiles, and the stage's
// `terrain` / `imagery` dials are the only terrain and imagery a cell has.
//
// Verdicts carry no measured claim the probe cannot make: a stage that did not
// apply is a failed `stage` verdict (the cell was NOT RUN), and the PF and pixel
// verdicts exist only when a base report is given.
//
// ROUND 4 (seat items F1-F6).
// - MACHINE CPU (F3). Every page record carries `cpu`, the machine CPU sampled
//   at 1 Hz while the page ran (`lib/cpu-sampler.mjs`), and the receipt carries
//   `cpuSeries` over the whole invocation. PF-1..PF-3 read through the
//   pre-registered contention guard (`lib/metrics/perf-band.mjs`): a run whose
//   mean CPU is above `contendedCpuPct` (60 %), or arms whose mean CPU differ
//   by more than `cpuArmDeltaPct` (20 points), read `unmeasured-contended`.
// - INTERLEAVED ARMS (F4). `--merge-reports <a,b,...>` folds earlier
//   single-arm reports of the SAME tree into this invocation's pages before
//   they are grouped (`lib/metrics/merge-landing-reports.mjs`), so B0 A0 B1 A1
//   (each `--runs 1`) gives B1 a two-run base report and A1, with
//   `--merge-reports <A0> --base-report <B1>`, a two-run comparison.
// - PIXEL BAND (F5). `comparison[arm].pixels.verdict`: an arm pair is within
//   at changedPx <= 2 x the same-build repeat floor, the larger of the two
//   arms' changed pixels between captures of separate invocations (the L-08
//   convention), on either renderer; a WebGPU pair with no floor, or a floor of
//   0, is within only at 0 changed pixels. A pair whose floor doubled reaches
//   1 % of the frame's pixel count reads `not-repeatable`: no pass and no fail
//   (the ceiling the maintainer's ruling of 2026-11-14 set for every identity
//   cell). A verdict that passed under a floor above 0 says so in its record.
//   Reported, not a runtime verdict: which cells claim pixel identity is the
//   wave's pre-registration.
// - RENDERER OBSERVED. A page's stage reads the renderer its graphics context
//   reports; a page that asked for one renderer and ran on the other is NOT
//   RUN (`renderer-mismatch: requested webgpu, observed webgl`, the verdict
//   `:renderer`, the run's exit non-zero), carries what the page can say about
//   why it fell back (`rendererCheck.why`), is judged by no other verdict, and
//   contributes no capture to an arm's pair or floor. The same check is made
//   again on every page a `--merge-reports` or `--base-report` file brings.
// - TERMINAL (F1). The teardown comparison reads the terminal record through
//   `lib/device-loss-steps.mjs`'s `terminalShape`, so a `viewer.destroy`
//   that throws reads `threw: true` with its message.
// - OWNER LABELS (F6). `--owner-labels` takes exact labels, `prefix:<text>`
//   and `re:<regex>` (`lib/gpu-device-census.mjs`); a malformed one is the
//   refusal `owner-label-invalid` before the first page.
//
// ROUND 5 (seat items K5-1..K5-6). Every capture records the WebGPU pipeline
// cache's pending count (`pipelinesPending`) and the receipt lists each
// capture taken with pipelines pending; `--wait-pipelines` makes the stage
// drive frames until none is pending first (`lib/landing-cell-stage.mjs`,
// `record.pipelines`), and a run that waited is never compared or merged with
// one that did not. Pipeline rows (`lib/gpu-device-census.mjs`) are reported
// in a teardown's owners but never fail `owners-destroyed`: a pipeline has no
// destroy(). The contention guard also reads each run's CPU samples.
//
// LANE LINDISSE (the salvage-night NOT RUN cells).
// - PER-CELL PIPELINE WAIT. The identity cells (E-D, E-D-HDR, E-ID-2d,
//   E-ID-cv), E-M-water, E-C-chukotka and E-FFT-ifft wait for pending
//   pipelines by default; `--wait-pipelines` forces the wait on every cell and
//   `--no-wait-pipelines` is the recorded waiver. The receipt carries
//   `pipelineWait` {mode, byCell}; base and merged reports must match per cell.
// - THE ONMESSAGE SENTINEL. Every identity cell installs
//   `lib/onmessage-sentinel.mjs` before the page loads and reads
//   `window.onmessage` once the viewer exists and again after the captures
//   (a lazily loaded module can assign it mid-page): one verdict
//   `onmessage-unchanged` over both reads (regression X1, a worker module that
//   self-registers on the main thread).
// - E-FFT-ifft stages its rig once per kernel (`waterOceanIfftKernel`), reads
//   the displacement field back after each capture
//   (`lib/ocean-displacement-readback.mjs`), runs the PF-1 / PF-2 window
//   without `--perf`, and judges the two kernels' fields identical per run.
// - E-C-chukotka diffs its WebGPU capture against the same run's WebGL capture
//   (`lib/metrics/landing-cross-page.mjs`); the band is registered by the first
//   capture, so the verdict says only that the diff was measured.
//
// LANE TAR-ALDARION (probe-kit round 2: what Batch 1628's own Edge legs left owed).
// - EVOLVED EPOCH. E-FFT-ifft reads each kernel's field again with the frozen
//   clock `evolvedReadbackSeconds` past the rig's (`lib/clock-steps.mjs`),
//   then restores it: verdict `ifft-kernel-identity-evolved` beside the t = 0
//   one, NOT RUN when the sea did not move.
// - POSITIVE CONTROL. `--sentinel-positive-control` assigns window.onmessage
//   at the end of the first identity page of each run and reads the sentinel
//   again (`onmessage-positive-control`); a run whose control page never got
//   there reads NOT RUN. Refused without an identity cell.
// - PF-2 PASS. A cell's `perfPass` (E-FFT-ifft: the ocean compute chain's
//   label) must be listed by its PF-2 window (`perf-pass-timed`); with no
//   profiler result it is reported, not judged (`perfPassTimings`).
// - CAPTURE MANIFEST. The receipt writes `capture-manifest.json` beside the
//   report (`lib/landing-capture-manifest.mjs`), BEFORE from `--base-report`;
//   a manifest that would not validate is refused and the receipt says why.
// - The comparison and verdicts moved to `lib/landing-verdicts.mjs`.
// - FRAME PATHS. The report stores each page's capture path relative to its
//   own folder (POSIX); a base or merged report is read with its frames
//   resolved against ITS folder, and a base frame that is not on disk reads
//   `pixels.reason: "base-frames-missing"` (`lib/report-frame-paths.mjs`).
//
// LANE FINDEKANO (probe-kit round 5). The W3 job's E-W cells (kind
// `weather-state`) came into the kit from an out-of-tree copy of this probe:
// after the capture a page reads the managed collection's weather state, turns
// the deck off, renders five frames and reads again (`lib/weather-state-steps.mjs`),
// and its verdict comes from `lib/landing-verdicts.mjs`, so a PF-3 reading the
// machine kept from being measured carries the unmeasured marker and does not
// fail the run. The old `-kit60` variant (a kit copy with a 60 s close
// deadline) is retired: the runtime's deadline is 90 s with a per-probe
// `closeDeadlineMs` override.
//
// LANE HADOR (probe-kit round 7). A PF run waits for the machine CPU to settle
// under the contention guard's threshold before its first page
// (`lib/cpu-warm-up.mjs`; `--no-warm-up` skips it), and the receipt, the
// summary and every PF verdict say how it ended. The Markdown summary marks a
// provisional floor, a contended or not-run line and a substituted base frame
// (`lib/landing-cells-summary.mjs`). The opt-in E-DG-* cells (kind
// `dive-gate`) wheel through the camera controller's water dive gate
// (`lib/globe-dive-gate-steps.mjs`) on a page with streamed terrain: a cell
// marked `online` opens its page without `offline=true`, which the page
// record names.
//
// THE WATER PROOF CELLS (`lib/landing-water-proof-cells.mjs`, opt-in). Their
// rigs may carry the water and scene dials and a synthetic terrain
// (`lib/landing-stage-extensions.mjs`); kind `camera-steps` walks poses or a
// drive (`lib/camera-steps.mjs`); after the capture a page reads the FFT core
// boundary and the geoid receipt its cell names
// (`lib/landing-water-proof-steps.mjs`); the PF windows of a cell with
// `perfClockStepSeconds` step the scene clock and add a frozen pass window;
// the verdicts and the receipt's `waterProof` readings come from
// `lib/landing-water-proof-verdicts.mjs`. Every capture carries the
// invocation that took it, for the WebGL repeat floor.
//
// THE RENDER-LOOP HOLD (identity cells). Every identity cell's page installs
// the render-loop hold of `lib/landing-init-scripts.mjs` before it loads: the
// Viewer's own loop and request-render mode go off the moment the page assigns
// window.viewer, so no frame is drawn at the page's own clock and camera before
// the stage pins them. The stage records the scene's frame number as it starts
// (`stage.frameNumberAtStage`, with the hold's own record in
// `stage.renderLoopHold`), and the default-identity census reads NOT RUN on a
// pair where either page drew a frame before the pin or carries no number.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng } from "../lib/png-decode.mjs";
import {
  armWebGPUDevices,
  collectGateErrors,
} from "../lib/webgpu-error-gate.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import { runClockSteps } from "./lib/clock-steps.mjs";
import {
  pageTakeFirstCloudImage,
  pageTakeFirstWeatherImage,
} from "./lib/cloud-lifecycle-steps.mjs";
import { CLOUD_LIFECYCLE_STEPS } from "./lib/landing-cloud-lifecycle-cells.mjs";
import { captureViewerCanvas } from "./lib/cloud-rig-stage.mjs";
import { startCpuSampler } from "./lib/cpu-sampler.mjs";
import {
  WARM_UP_DEFAULTS,
  WARM_UP_SEAM,
  markPfVerdicts,
  warmUpBeforeFirstArm,
} from "./lib/cpu-warm-up.mjs";
import { reconstructionTimelineVerdicts } from "./lib/cloud-reconstruction-timeline.mjs";
import { countNamedConsoleLines } from "./lib/console-named-lines.mjs";
import { runDeviceLossSteps } from "./lib/device-loss-steps.mjs";
import { pipelineKeyComparisons } from "./lib/landing-pipeline-keys.mjs";
import {
  censusOptionPair,
  defaultIdentityCensusVerdicts,
} from "./lib/landing-default-identity-census.mjs";
import {
  parseReaders,
  readTeardownReaders,
  readersOf,
} from "./lib/landing-page-readers.mjs";
import { runDiveGateCellPage } from "./lib/globe-dive-gate-steps.mjs";
import {
  PRIME_MAX_PAGES,
  contentionBasisOf,
  primeBeforeFirstArm,
} from "./lib/landing-pf-prime.mjs";
import { buildLandingCellsSummary } from "./lib/landing-cells-summary.mjs";
import {
  pageNow,
  pageRenderFrames,
  settleFramesOf,
} from "./lib/landing-page-frames.mjs";
import { runWeatherStateSteps } from "./lib/weather-state-steps.mjs";
import { runMorphHold } from "./lib/morph-steps.mjs";
import { runSkyCubeSteps } from "./lib/sky-cubemap-steps.mjs";
import {
  PASS_FRAME_WINDOW_MAX_FRAMES,
  measureLandingPerformance,
  pageMeasureStartup,
  pageReadOceanSkipCapability,
  pageReadRendererStatistics,
} from "./lib/frame-timing-steps.mjs";
import {
  liveRowsForLabels,
  readGpuDeviceCensus,
  readOwnerLabels,
} from "./lib/gpu-device-census.mjs";
import {
  installLandingInitScripts,
  installReaderInitScripts,
  installRenderLoopHold,
  readCellInitRecords,
  readReaderRecords,
} from "./lib/landing-init-scripts.mjs";
import {
  LANDING_STAGE_MODULE_URL,
  LANDING_WATER_DIALS,
  capturesWhilePipelinesPending,
  readPendingPipelines,
  stageLandingCell,
} from "./lib/landing-cell-stage.mjs";
import {
  DEFAULT_CELLS,
  LANDING_CELLS,
  landingArgsFinalize,
  pipelineWaitPlan,
  planLandingCells,
  positiveControlPageIndex,
  rigForPage,
  pipelineWaitMismatches,
  splitList,
  waitedForCell,
} from "./lib/landing-cell-table.mjs";
import {
  crossPageVerdicts,
  crossRendererComparisons,
  kernelIdentityComparisons,
  weatherDialComparisons,
} from "./lib/metrics/landing-cross-page.mjs";
import {
  variantControlComparisons,
  variantControlVerdicts,
} from "./lib/metrics/landing-variant-control.mjs";
import {
  runtimeReportFileName,
  writeLandingCaptureManifestOrViolations,
} from "./lib/landing-capture-manifest.mjs";
import {
  compareArms,
  landingVerdicts,
  markRendererMismatch,
  perfPassTimings,
  positiveControlCoverage,
  rendererCheckOf,
  rendererFallbackEvidence,
} from "./lib/landing-verdicts.mjs";
import {
  keepValuesOutOfReport,
  readOceanDisplacement,
  readOceanDisplacementEvolved,
} from "./lib/ocean-displacement-readback.mjs";
import {
  combineOnmessageReads,
  installOnmessageSentinel,
  readOnmessageSentinel,
  runOnmessagePositiveControl,
} from "./lib/onmessage-sentinel.mjs";
import {
  groupArms,
  pagesWithMergedRuns as mergedPagesFor,
  readMergeReports as readMergeReportsFor,
} from "./lib/metrics/merge-landing-reports.mjs";
import { resolveBands, startupFloorOf } from "./lib/metrics/perf-band.mjs";
import {
  ProbeRefusal,
  bankPngCapture,
  captureElement,
  isEntryPoint,
  runProbe,
  sha256,
} from "./lib/probe-runtime.mjs";
import { buildPerformanceViewerUrl } from "./lib/performance-viewer-url.mjs";
import {
  relativizeFramePaths,
  resolveFramePaths,
} from "./lib/report-frame-paths.mjs";
import { ProbeUsageError } from "./lib/probe-runtime-args.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import { WATER_SCENE_NON_BLOCKING } from "./lib/water-scene-dials.mjs";
import { OCEAN_FIELD_READBACKS } from "./lib/landing-water-proof-cells.mjs";
import {
  runCameraStepsPage,
  runWaterProofPageReads,
  settleStagedPage,
} from "./lib/landing-water-proof-steps.mjs";
import {
  featureDialStop,
  installFeatureDialScript,
} from "./lib/device-features-dial.mjs";
import { withSecondCapture } from "./lib/water-settle.mjs";
import { switchExpectationVerdicts } from "./lib/landing-switch-cells.mjs";
import {
  installSwitchDialScript,
  readSwitchState,
} from "./lib/landing-switch-dials.mjs";
import {
  switchInstrumentVerdicts,
  switchPairReceiptField,
} from "./lib/landing-switch-pairs.mjs";
import { waterProofReadings } from "./lib/landing-water-proof-verdicts.mjs";
import {
  modelLightReceiptField,
  modelLightVerdicts,
} from "./lib/landing-model-light-cells.mjs";

// The arm grouping moved to the merge piece (round 4, F4), which reads it too.
export { armKey, groupArms } from "./lib/metrics/merge-landing-reports.mjs";
// The pixel band is its own metric piece (round 4, F5).
export {
  NOT_REPEATABLE,
  WEBGL_PIXEL_FLOOR_FACTOR,
  pixelBand,
} from "./lib/metrics/landing-pixel-band.mjs";

// The cell table and its planning (lane LINDISSE moved them to a piece).
export {
  DEFAULT_CELLS,
  DEVICE_LOSS_PAGES,
  LANDING_CELLS,
  planLandingCells,
  positiveControlPageIndex,
  splitList,
} from "./lib/landing-cell-table.mjs";

// The --owner-labels reader lives with the owner-spec parser.
export { readOwnerLabels } from "./lib/gpu-device-census.mjs";

// The comparison and the verdicts (lane TAR-ALDARION moved them to a piece).
export {
  NOT_APPLICABLE,
  compareArms,
  landingVerdicts,
  markRendererMismatch,
  rendererCheckOf,
  rendererFallbackEvidence,
} from "./lib/landing-verdicts.mjs";

const CANVAS_SELECTOR = ".cesium-widget canvas";
// Every capture names the invocation that took it, so a WebGL repeat floor can
// be read across separate invocations (lib/metrics/landing-pixel-band.mjs).
const INVOCATION_ID = `${process.pid}-${Date.now().toString(36)}`;
const NAVIGATION_BUDGET_MS = 120_000;
const STARTUP_BUDGET_MS = 120_000;
const STARTUP_MAX_FRAMES = 1200;
const STEPS_BUDGET_MS = 180_000;
const PERF_BUDGET_MS = 180_000;
// Frames the displacement readback renders first, at the frozen clock, so the
// ocean's compute chain has run since the capture.
const OCEAN_READBACK_FRAMES = 8;
// The evolved read (lane TAR-ALDARION) reads the same way, values kept for a
// mismatch and out of the report.
const EVOLVED_READ = Object.freeze({
  frames: OCEAN_READBACK_FRAMES,
  includeValues: true,
});

/**
 * The dials whose read-back failed and that make a cell NOT RUN: every dial
 * that did not apply except the water dials, whose `applied: false` is how a
 * tree without the water batch answers. Pure.
 *
 * @param {object} staged `stageLandingCellInPage`'s answer.
 * @returns {string[]}
 */
export function blockingDials(staged) {
  return (staged?.notApplied ?? []).filter(
    (key) =>
      !LANDING_WATER_DIALS.includes(key) &&
      !WATER_SCENE_NON_BLOCKING.includes(key),
  );
}

function pageLinesFrom(diagnostics) {
  return [
    ...diagnostics.console.map((m) => ({
      seq: m.seq,
      type: m.type,
      text: m.text,
    })),
    ...diagnostics.errors.map((m) => ({
      seq: m.seq,
      type: "pageerror",
      text: m.text,
    })),
  ].sort((a, b) => a.seq - b.seq);
}

/**
 * What a page that is not on the renderer it asked for can say about it
 * (`rendererFallbackEvidence`): the stage's context renderer and adapter, the
 * device arming, the error gate's device errors and the console lines. The
 * gate read is best effort: a page that cannot answer it leaves the rest.
 */
async function readRendererFallback({ page, staged, armed, lines }) {
  const gate = await collectGateErrors(page).catch(() => null);
  return rendererFallbackEvidence({ staged, armed, lines, gate });
}

/** One planned (cell, renderer, page) on one fresh browser context. */
export async function runLandingPage({
  browser,
  origin,
  entry,
  rig,
  run,
  options,
  outputDirectory,
  captures,
  positiveControl = false,
  // Loads, stages, measures startup and settles, then returns: the page that
  // warms the browser before the first measured one, capturing nothing.
  prime = false,
}) {
  const record = {
    run,
    cell: entry.cell,
    rig: rig.id,
    kind: entry.kind,
    renderer: entry.renderer,
    page: entry.page,
    notRun: null,
  };
  // The machine CPU over this page, whatever way it ends (F3).
  const cpuSampler = (descriptor.cpuSampler ?? startCpuSampler)();
  const context = await browser.newContext({
    viewport: { ...rig.viewport },
    deviceScaleFactor: 1,
  });
  try {
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page);
    try {
      const cell = LANDING_CELLS[entry.cell];
      const traceCold =
        options.cloudStartupTrace === true &&
        cell.cloudLifecycle === CLOUD_LIFECYCLE_STEPS.COLD_START;
      const initCell = traceCold ? { ...cell, cloudStartupTrace: true } : cell;
      await installLandingInitScripts(page, initCell);
      await installFeatureDialScript(page, rig); // lib/device-features-dial.mjs
      // A before-first-frame switch dial (lib/landing-switch-dials.mjs).
      await installSwitchDialScript(page, rig, LANDING_STAGE_MODULE_URL);
      await installReaderInitScripts(page, options, cell);
      if (cell.identity === true) {
        // Before any page script: the sentinel holds window.onmessage as the
        // page had it before Cesium loaded.
        await page.addInitScript(installOnmessageSentinel);
      }
      // An identity cell's page draws no frame of its own: the hold turns the
      // Viewer's loop off as the page assigns window.viewer, chained to the
      // switch dial's accessor above, and the stage records the frame number
      // the census reads (lib/landing-init-scripts.mjs).
      await installRenderLoopHold(page, cell);
      const url = buildPerformanceViewerUrl(
        captureUrlFor({ rig, origin }),
        entry.renderer,
      );
      // A cell that needs streamed terrain (the dive gate) runs online, and
      // the record says so: its frames and timings read the network too.
      if (cell.online === true) {
        url.searchParams.delete("offline");
      }
      record.network = cell.online === true ? "online" : "offline";
      await page.goto(url.href, {
        waitUntil: "load",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      const viewerReadyAtMs = await page.evaluate(pageNow);
      // The first read is joined with a null second one until the page takes
      // it, so a page that dies in between never passes on this read alone.
      if (cell.identity === true) {
        record.onmessage = combineOnmessageReads(
          await readOnmessageSentinel(page),
          null,
        );
      }
      // The second read: a module loaded lazily after the first one can still
      // replace window.onmessage. Taken after the captures and before the
      // positive control, so the control's own assignment is never seen here.
      const rereadOnmessage = async () => {
        if (cell.identity === true && record.onmessage?.reads) {
          record.onmessage = combineOnmessageReads(
            record.onmessage.reads.first,
            await readOnmessageSentinel(page),
          );
        }
      };
      // --sentinel-positive-control: assign window.onmessage LAST, after
      // everything measured, and read the sentinel again; it must see it.
      const runControl = async () => {
        if (positiveControl) {
          record.onmessageControl = await runOnmessagePositiveControl(page);
        }
      };
      record.armed = await armWebGPUDevices(page);

      const { staged, pipelines } = await stageLandingCell({
        page,
        rig,
        waitForPendingPipelines:
          pipelineWaitPlan(options).byCell[entry.cell] === true,
        reconstructionTimeline: cell.reconstructionTimeline === true,
      });
      record.stage = staged;
      record.pipelines = pipelines;
      // A switch cell reads its switch on every page, setting nothing, so the
      // `off` page says what the engine held (lib/landing-switch-pairs.mjs).
      if (typeof cell.switchGroup === "string") {
        record.switchRead = await readSwitchState(page, {
          moduleUrl: LANDING_STAGE_MODULE_URL,
          group: cell.switchGroup,
        });
      }
      // A page that asked for one renderer and ran on the other is NOT RUN,
      // before any dial or reading of it counts: it keeps what the page can
      // say about the fallback, and no capture, floor or pair ever sees it.
      const rendererCheck = rendererCheckOf(record);
      if (rendererCheck !== null) {
        record.rendererCheck = rendererCheck;
        if (!rendererCheck.match) {
          record.notRun = rendererCheck.reason;
          record.rendererCheck.why = await readRendererFallback({
            page,
            staged,
            armed: record.armed,
            lines: pageLinesFrom(diagnostics),
          });
          return record;
        }
      }
      const blocking = blockingDials(staged);
      if (blocking.length > 0) {
        record.notRun = `the stage did not apply ${blocking.join(", ")}`;
        // Staging runs between the two reads, so a late load there is caught.
        await rereadOnmessage();
        await runControl();
        return record;
      }
      record.notRun =
        (await featureDialStop({ page, rig, record })) ??
        (await settleStagedPage({ page, rig, staged })); // lib/device-features-dial.mjs, lib/water-settle.mjs
      if (record.notRun !== null) {
        return record;
      }
      const stagedAtMs = await page.evaluate(pageNow);
      const expectClouds =
        entry.renderer === "webgpu" &&
        staged.dials.cloudsEnabled?.observed === true;
      record.startup = await page.evaluate(pageMeasureStartup, {
        maxFrames: STARTUP_MAX_FRAMES,
        deadlineMs: STARTUP_BUDGET_MS,
        expectClouds,
        stagedAtMs,
        viewerReadyAtMs,
      });
      record.compileAtStartup = (await readGpuDeviceCensus(page)).compile;
      record.rendererStatistics = await page.evaluate(
        pageReadRendererStatistics,
      );
      const settle = (frames) => page.evaluate(pageRenderFrames, { frames });
      await settle(settleFramesOf(rig));
      if (prime) {
        return record;
      }

      const base = `${entry.cell}-${entry.renderer}-run${run}`;
      // The morph is started, and the model added, before the capture, so the
      // captured frame is the morphing / model frame.
      if (entry.kind === "morph-hold") {
        record.morph = await runMorphHold({
          page,
          rig,
          moduleUrl: LANDING_STAGE_MODULE_URL,
        });
      }
      if (entry.kind === "sky-cube") {
        record.skyCube = await runSkyCubeSteps({
          page,
          rig,
          moduleUrl: LANDING_STAGE_MODULE_URL,
          // A variant page's faces carry the page in their file names, so the
          // pages of one run never overwrite each other's faces.
          base: entry.page === "scene" ? base : `${base}-${entry.page}`,
          outputDirectory,
        });
      }
      const captureOnce = async (name) => {
        const widgets = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
        if (
          !Array.isArray(widgets?.leftovers) ||
          widgets.leftovers.length > 0
        ) {
          throw new ProbeRefusal(
            "capture-chrome-over-canvas",
            `${name}: the viewer chrome strip left ${JSON.stringify(widgets?.leftovers ?? null)} over the scene canvas`,
            { widgets: widgets ?? null },
          );
        }
        const shot = await captureElement({
          page,
          selector: CANVAS_SELECTOR,
          name,
          outputDirectory,
          captures,
        });
        const image = decodePng(shot.buffer);
        // K5-2: a frame captured while pipelines compile shows the compile.
        const { pending } = await readPendingPipelines(page);
        if (record.pipelines) {
          record.pipelines.pendingAtCapture = pending;
        }
        return {
          name: shot.name,
          path: path.resolve(shot.path),
          // The capture-seam manifest records what was fetched and when.
          url: url.href,
          capturedAt: new Date().toISOString(),
          sha256: shot.sha256,
          width: image.width,
          height: image.height,
          liveness: shot.liveness,
          pipelinesPending: pending,
          invocation: INVOCATION_ID,
        };
      };
      const capture = withSecondCapture({
        page,
        rig,
        record,
        kind: entry.kind,
        capture: captureOnce,
      }); // lib/water-settle.mjs

      if (
        entry.kind === "capture" ||
        entry.kind === "weather-state" ||
        entry.kind === "morph-hold" ||
        entry.kind === "sky-cube"
      ) {
        record.capture = await capture(
          entry.page === "scene" ? base : `${base}-${entry.page}`,
        );
        if (OCEAN_FIELD_READBACKS.includes(cell.readback)) {
          // With values, so a mismatch reports maxAbsDelta and how many
          // values differ; the values never reach the written report.
          record.displacement = keepValuesOutOfReport(
            await readOceanDisplacement(page, {
              frames: OCEAN_READBACK_FRAMES,
              includeValues: true,
            }),
          );
          if (cell.evolvedReadbackSeconds > 0) {
            // The same field at a later wave time, the clock restored after.
            record.displacementEvolved = keepValuesOutOfReport(
              await readOceanDisplacementEvolved(page, {
                ...EVOLVED_READ,
                clockIso: rig.clock,
                advanceSeconds: cell.evolvedReadbackSeconds,
              }),
            );
          }
        }
      } else if (entry.kind === "clock-steps") {
        record.captureStart = await capture(`${base}-start`);
        record.steps = await runClockSteps({ page, rig, settle });
        record.capture = await capture(`${base}-end`);
      } else if (entry.kind === "dive-gate") {
        // The wheel steps first; the frame shows where the camera ended.
        Object.assign(record, await runDiveGateCellPage({ page, rig, settle }));
        record.capture = await capture(`${base}-${entry.page}`);
      } else if (["camera-steps", "frame-sequence"].includes(entry.kind)) {
        // The step captures carry the page name as the other kinds' do.
        const stepsBase =
          entry.page === "scene" ? base : `${base}-${entry.page}`;
        Object.assign(
          record,
          await runCameraStepsPage({
            page,
            rig,
            settle,
            capture,
            base: stepsBase,
          }),
        );
      }
      // The water proof cells' reads after the capture (FFT core, geoid).
      Object.assign(
        record,
        await runWaterProofPageReads({ page, cell, entry, staged }),
      );

      if (entry.kind === "weather-state") {
        // After the capture, so the first read is of the captured frame's state.
        Object.assign(record, await runWeatherStateSteps({ page }));
      }

      if (
        (options.perf === true ||
          (cell.perf === true && options.noCellPerf !== true)) &&
        entry.kind !== "device-loss" &&
        entry.kind !== "dive-gate"
      ) {
        record.perf = await measureLandingPerformance({
          page,
          readCensus: readGpuDeviceCensus,
          frames: options.frames,
          warmupFrames: options.warmup,
          passFrames: options.passFrames,
          clockStepSeconds: cell.perfClockStepSeconds ?? 0,
          frozenPassFrames: cell.perfFrozenPassFrames ?? 0,
          passFrameWindow: options.passFrameWindow ?? 0,
          // The per-frame window's time is left out of both CPU series.
          seriesToPause: [cpuSampler, invocationCpu].filter(Boolean),
        });
        if (cell.perfFrozenPassFrames > 0) {
          record.oceanSkip = await page.evaluate(pageReadOceanSkipCapability);
        }
      }

      if (traceCold) {
        const bankWitness = (image, suffix, unavailable) => {
          if (!image?.dataUrl) return { error: image?.error ?? unavailable };
          const { dataUrl, ...witness } = image;
          const shot = bankPngCapture(dataUrl, `${base}-${suffix}`, {
            outputDirectory,
            captures,
            url: url.href,
            liveness: witness.liveness,
          });
          return {
            ...witness,
            file: path.basename(shot.path),
            sha256: shot.sha256,
          };
        };
        record.firstCloudImage = bankWitness(
          await page.evaluate(pageTakeFirstCloudImage),
          "first-cloud",
          "A completed cloud draw supplied no image",
        );
        if (record.stage?.cloud?.truth?.config?.cloudWeatherMap === true) {
          const weather = await page.evaluate(pageTakeFirstWeatherImage);
          if (weather?.sharesFirstCloudImage === true) {
            const first = record.firstCloudImage;
            record.firstWeatherImage =
              first.file &&
              !weather.error &&
              weather.row.frameNumber === first.row.frameNumber &&
              weather.row.atMs === first.row.atMs
                ? { ...weather, file: first.file, sha256: first.sha256 }
                : {
                    error:
                      weather.error ??
                      "First weather frame has no matching banked cloud image",
                  };
          } else {
            record.firstWeatherImage = bankWitness(
              weather,
              "first-weather",
              "No completed draw with a current requested weather publication supplied an image",
            );
          }
        }
      }
      if (
        options.cloudStartupTrace === true &&
        entry.cell === "E-ZC-underside" &&
        entry.page === "clouds-off"
      ) {
        const { capture: clear } = await captureViewerCanvas({
          page,
          name: `${base}-clouds-off-canvas`,
          rigId: rig.id,
          outputDirectory,
          captures,
        });
        record.clearCloudImage = {
          file: path.basename(clear.path),
          sha256: clear.sha256,
        };
      }
      Object.assign(record, await readCellInitRecords(page, cell));
      Object.assign(
        record,
        await readReaderRecords(page, options, cell, record),
      );
      if (entry.kind === "device-loss") {
        if (entry.page === "teardown") {
          record.capture = await capture(base);
        }
        record.deviceLoss = await runDeviceLossSteps({
          page,
          rig,
          settle,
          mode: entry.page,
          readCensus: readGpuDeviceCensus,
          ownerLabels: readOwnerLabels(options),
          readPageLines: () => pageLinesFrom(diagnostics),
        });
        // The readers that look at the page after its viewer is destroyed.
        if (entry.page === "teardown" && readersOf(options).length > 0) {
          record.readers = {
            ...record.readers,
            ...(await readTeardownReaders(page, readersOf(options), {
              terminalAction: record.deviceLoss?.terminal?.action ?? null,
            })),
          };
        }
      } else {
        record.census = await readGpuDeviceCensus(page);
        if (Array.isArray(cell.ownerLabels)) {
          record.owners = liveRowsForLabels(record.census, cell.ownerLabels);
        }
      }
      const gate = await collectGateErrors(page);
      record.gate = {
        deviceLost: gate.deviceLost,
        errorCount: gate.errors.length,
        errors: gate.errors.slice(0, 10),
        armedDevices: gate.armedDevices,
      };
      const lines = pageLinesFrom(diagnostics);
      record.console = {
        errors: lines.filter((l) => l.type === "error").length,
        pageErrors: lines.filter((l) => l.type === "pageerror").length,
        first: lines
          .filter((l) => l.type === "error" || l.type === "pageerror")
          .slice(0, 10)
          .map((l) => `${l.type}: ${String(l.text).slice(0, 300)}`),
      };
      if (Array.isArray(cell.consoleLines)) {
        record.consoleLines = countNamedConsoleLines(lines, cell.consoleLines);
      }
      await rereadOnmessage();
      await runControl();
      return record;
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
    record.cpu = cpuSampler.stop();
  }
}

/**
 * The earlier single-arm reports `--merge-reports` names, checked against this
 * tree (F4; `lib/metrics/merge-landing-reports.mjs`). Node only.
 *
 * @param {object} options
 * @returns {Array<{path: string, sha256: string, report: object}>}
 */
export function readMergeReports(options) {
  return readMergeReportsFor(options, descriptor.servedArtifacts);
}

/**
 * This invocation's pages with the `--merge-reports` runs before them (F4).
 *
 * @param {object[]} cells
 * @param {object} options
 * @param {Array<{path: string, report: object}>} priors
 * @returns {object[]}
 */
export function pagesWithMergedRuns(cells, options, priors) {
  // A merged page is checked again: a banked page that ran on the other
  // renderer carries `notRun: null` and must not reach a pair or a floor.
  return markRendererMismatch(
    mergedPagesFor(cells, options, priors, descriptor.servedArtifacts),
  );
}

/**
 * Read the base report and the bands file named by the options. Node only.
 *
 * @param {{baseReport?: string, bands?: string}} options
 * @returns {{base: object|null, bands: object, overrides: object,
 *   bandsFile: object|null}} `bands` is the resolved set the receipt records;
 *   `overrides` is the wave's own `--bands` contents, which is what the
 *   comparison reads so a renderer's own PF-3 floor applies where the wave
 *   registered none.
 */
export function readComparisonInputs(options) {
  let bandsFile = null;
  let overrides = {};
  if (options.bands) {
    const bytes = fs.readFileSync(options.bands);
    overrides = JSON.parse(bytes.toString("utf8"));
    bandsFile = { path: path.resolve(options.bands), sha256: sha256(bytes) };
  }
  const bands = resolveBands(overrides);
  // Refuses --wait-pipelines with --no-wait-pipelines before anything else.
  const wait = pipelineWaitPlan(options);
  let base = null;
  if (options.baseReport) {
    base = JSON.parse(fs.readFileSync(options.baseReport, "utf8"));
    if (!base || typeof base.arms !== "object") {
      throw new ProbeRefusal(
        "base-report-invalid",
        `${options.baseReport} carries no arms; it is not a landing-cells report`,
        { baseReport: options.baseReport },
      );
    }
    // Per cell (lane LINDISSE): a cell that waited for pending pipelines on
    // one arm and not on the other has incomparable startup timelines.
    const mismatched = pipelineWaitMismatches(base, {
      pipelineWaitByCell: wait.byCell,
    });
    if (mismatched.length > 0) {
      const cell = mismatched[0];
      throw new ProbeRefusal(
        "base-report-invalid",
        `${options.baseReport} has waitForPendingPipelines ${waitedForCell(base, cell)} on ${mismatched.join(", ")}, this run ${wait.byCell[cell]} (${wait.mode}): the startup timelines are not comparable; pass --no-wait-pipelines (or --wait-pipelines) to match the base, or re-capture the base with this run's wait`,
        { baseReport: options.baseReport, cells: mismatched },
      );
    }
    // The frames resolve against the base report's own folder, so a banked
    // report read from a copy finds the frames beside it.
    base = resolveFramePaths(base, path.resolve(options.baseReport));
    // Regrouped with this tree's grouping, so the arms carry every input the
    // comparison reads (the CPU samples, K5-6) from the pages the report holds.
    // The base report's pages are checked for the renderer they ran on as
    // this invocation's are, so a base page that fell back to the other
    // renderer is NOT RUN and gives no capture to the pair or the floor.
    if (Array.isArray(base.pages)) {
      base.pages = markRendererMismatch(base.pages);
      base.arms = groupArms(base.pages);
    }
  }
  return { base, bands, overrides, bandsFile };
}

function plannedPageCount(options) {
  try {
    const ids = new Set(splitList(options.cells ?? DEFAULT_CELLS.join(",")));
    return Math.max(1, ids.size * 4);
  } catch {
    return DEFAULT_CELLS.length * 2;
  }
}

/**
 * True when the per-cell wait record names at least one cell and every one
 * waited. Pure.
 *
 * @param {Record<string, boolean>} byCell
 * @returns {boolean}
 */
export function allWaited(byCell) {
  const values = Object.values(byCell ?? {});
  return values.length > 0 && values.every((waited) => waited === true);
}

/** The receipt field of the water proof readings, absent when there are none. */
function waterProofReceiptField(pages) {
  const readings = waterProofReadings(pages).readings;
  return readings.length > 0 ? { waterProof: readings } : {};
}

/** The whole invocation's machine-CPU sampler (F3); stopped by the receipt. */
let invocationCpu = null;
/** The warm-up before this invocation's first page (`lib/cpu-warm-up.mjs`). */
let invocationWarmUp = null;
/** The unmeasured prime page after the warm-up (`lib/landing-pf-prime.mjs`). */
let invocationPrime = null;
/** The rig registry the pages ran from, for the receipt's capture manifest. */
let invocationRigs = null;

/** The manifest writer, its throw (a page whose rig is gone) reported. */
const landingManifestOrError = writeLandingCaptureManifestOrViolations;

/**
 * `--pass-frame-window` is read only by a performance leg, and is capped at
 * {@link PASS_FRAME_WINDOW_MAX_FRAMES}: a run that asks for it without one
 * (no `--perf`, and no requested cell that forces its PF window, or
 * `--no-cell-perf`), or for more frames, is a caller error.
 *
 * @param {object} parsed The parsed options.
 * @throws {ProbeUsageError}
 */
export function refusePassFrameWindowMisuse(parsed) {
  if (parsed.passFrameWindow === undefined) {
    return;
  }
  if (parsed.passFrameWindow > PASS_FRAME_WINDOW_MAX_FRAMES) {
    throw new ProbeUsageError(
      `--pass-frame-window must be at most ${PASS_FRAME_WINDOW_MAX_FRAMES}, got ${parsed.passFrameWindow}`,
    );
  }
  const forced =
    parsed.noCellPerf !== true &&
    splitList(parsed.cells ?? DEFAULT_CELLS.join(",")).some(
      (name) => LANDING_CELLS[name]?.perf === true,
    );
  if (parsed.perf !== true && !forced) {
    throw new ProbeUsageError(
      "--pass-frame-window needs --perf (or a requested cell that forces its PF window, without --no-cell-perf): no page of this run has a performance leg",
    );
  }
}

const PAGE_BUDGET_MS =
  NAVIGATION_BUDGET_MS + STARTUP_BUDGET_MS + STEPS_BUDGET_MS + PERF_BUDGET_MS;

export const descriptor = {
  name: "landing-cells",
  title: `Landing cells - the cloud and water landing program's Edge cells (${Object.keys(LANDING_CELLS).join(", ")}) with the PF-1..PF-4 performance leg`,
  outputSubdirectory: "landing-cells",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  args: {
    finalize: (parsed, context) => {
      // An unknown reader name is refused here, before any browser.
      parseReaders(parsed.readers);
      refusePassFrameWindowMisuse(parsed);
      return landingArgsFinalize(parsed, context);
    },
    extraOptions: [
      {
        flag: "--cells",
        key: "cells",
        kind: "string",
        default: DEFAULT_CELLS.join(","),
      },
      { flag: "--perf", key: "perf", kind: "boolean" },
      {
        flag: "--cloud-startup-trace",
        key: "cloudStartupTrace",
        kind: "boolean",
      },
      { flag: "--no-warm-up", key: "noWarmUp", kind: "boolean" },
      { flag: "--wait-pipelines", key: "waitPipelines", kind: "boolean" },
      { flag: "--no-wait-pipelines", key: "noWaitPipelines", kind: "boolean" },
      // Skips the PF window a cell forces (E-FFT-ifft), so its readback
      // identity can be captured on a machine too busy for a PF leg.
      { flag: "--no-cell-perf", key: "noCellPerf", kind: "boolean" },
      // The opt-in page readers (lib/landing-page-readers.mjs), a comma list.
      // No default: a run without readers records no `readers` option.
      { flag: "--readers", key: "readers", kind: "string" },
      // Assigns window.onmessage at the end of one identity page per run and
      // expects the sentinel to see it: proves the sentinel live in the run.
      {
        flag: "--sentinel-positive-control",
        key: "sentinelPositiveControl",
        kind: "boolean",
      },
      {
        flag: "--frames",
        key: "frames",
        kind: "positive-integer",
        default: 120,
      },
      {
        flag: "--warmup",
        key: "warmup",
        kind: "positive-integer",
        default: 30,
      },
      {
        flag: "--pass-frames",
        key: "passFrames",
        kind: "positive-integer",
        default: 60,
      },
      // Opt-in, no default: a PF window also renders this many frames one at a
      // time and records each frame's GPU pass times as `perf.passFrameWindow`
      // (lib/frame-timing-steps.mjs `pageSampleGpuPassFrames`). No verdict
      // reads it; a run without the flag records no such option or field.
      // Refused without a performance leg or above the cap
      // (`refusePassFrameWindowMisuse`).
      {
        flag: "--pass-frame-window",
        key: "passFrameWindow",
        kind: "positive-integer",
      },
      {
        flag: "--owner-labels",
        key: "ownerLabels",
        kind: "string",
        default: "",
      },
      { flag: "--base-report", key: "baseReport", kind: "string", default: "" },
      {
        flag: "--merge-reports",
        key: "mergeReports",
        kind: "string",
        default: "",
      },
      { flag: "--bands", key: "bands", kind: "string", default: "" },
      {
        flag: "--startup-field",
        key: "startupField",
        kind: "string",
        default: "",
      },
    ],
  },
  summary: (receipt, runtimeReceipt) =>
    buildLandingCellsSummary(receipt, runtimeReceipt, descriptor.title),
  // The prime pages are unmeasured loads of a real page, so they are budgeted.
  workBudgetMs: (options) =>
    (plannedPageCount(options) + PRIME_MAX_PAGES) * PAGE_BUDGET_MS +
    WARM_UP_DEFAULTS.timeoutMs,
  async cells({ browser, run, options, origin, outputDirectory, captures }) {
    // Fail before the first page on inputs that cannot be read.
    readComparisonInputs(options);
    readOwnerLabels(options);
    readMergeReports(options);
    const rigsForPlan = await loadRigs();
    positiveControlPageIndex(
      planLandingCells(options, new Map(rigsForPlan.map((r) => [r.id, r]))),
      options,
    );
    if (run === 0) {
      invocationCpu?.stop();
      invocationCpu = null;
      // Before the first page of a PF run, under the guard's own threshold.
      invocationWarmUp = await warmUpBeforeFirstArm({
        options,
        plan: planLandingCells(
          options,
          new Map(rigsForPlan.map((r) => [r.id, r])),
        ),
        bands: readComparisonInputs(options).overrides,
        // A spec's own series first, else what the launched browser carries.
        deps: descriptor.warmUpDeps ?? browser?.[WARM_UP_SEAM],
      });
    }
    const rigsById = new Map(rigsForPlan.map((rig) => [rig.id, rig]));
    invocationRigs = rigsById;
    const plan = planLandingCells(options, rigsById);
    const controlIndex = positiveControlPageIndex(plan, options);
    fs.mkdirSync(outputDirectory, { recursive: true });
    // A spec's own page runner first, else the real one.
    const runPage = descriptor.pageRunner ?? runLandingPage;
    const pageInputs = (entry) => ({
      browser,
      origin,
      entry,
      rig: rigForPage(rigsById.get(entry.rigId), entry),
      run,
      options,
      outputDirectory,
      captures,
    });
    if (run === 0) {
      // Unmeasured loads of the first PF page until the machine is quiet, so
      // the first measured arm does not carry the load seen after a start.
      const comparisonInputs = readComparisonInputs(options);
      invocationPrime = await primeBeforeFirstArm({
        options,
        plan,
        base: comparisonInputs.base,
        bands: comparisonInputs.overrides,
        deps: descriptor.warmUpDeps?.prime ?? browser?.[WARM_UP_SEAM]?.prime,
        runPage: (entry) => runPage({ ...pageInputs(entry), prime: true }),
      });
      invocationCpu = (descriptor.cpuSampler ?? startCpuSampler)();
    }
    const records = [];
    for (const [index, entry] of plan.entries()) {
      console.log(
        `[probe-landing-cells] ${entry.cell} ${entry.page} on ${entry.renderer} (run ${run})`,
      );
      records.push(
        await runPage({
          ...pageInputs(entry),
          positiveControl: index === controlIndex,
        }),
      );
    }
    return records;
  },
  receipt(cells, context) {
    const options = context.options;
    const { base, bands, overrides, bandsFile } = readComparisonInputs(options);
    const priors = readMergeReports(options);
    const pages = pagesWithMergedRuns(cells, options, priors);
    const arms = groupArms(pages);
    // The report stores each frame relative to its own folder; the comparison,
    // the manifest and the cross-renderer reads keep the absolute paths.
    const reportPages = context.outputDirectory
      ? relativizeFramePaths(pages, context.outputDirectory)
      : pages;
    const cpuSeries = invocationCpu ? invocationCpu.stop() : null;
    invocationCpu = null;
    const comparison = base
      ? compareArms(arms, base.arms, overrides, {
          startupField: options.startupField,
        })
      : null;
    const pipelineWait = pipelineWaitPlan(options);
    for (const [key, arm] of Object.entries(arms)) {
      console.log(
        `  ${key}: runs=${arm.runs} notRun=${arm.notRun.length} captures=${arm.captures.length}`,
      );
    }
    // The capture-seam manifest contact-sheet.mjs reads (refused, not
    // written, when it would not validate; the receipt says which).
    const captureManifest = context.outputDirectory
      ? landingManifestOrError({
          pages,
          baseReport: base,
          rigsById: invocationRigs ?? new Map(),
          origins: { AFTER: context.origin },
          generatedAt: context.generatedAt,
          servedBuildAssertion:
            options.servedBuild === false ? "waived" : "enforced",
          receipt: runtimeReportFileName(descriptor.name),
          outputDirectory: context.outputDirectory,
        })
      : null;
    if (captureManifest && !captureManifest.written) {
      console.warn(
        `[probe-landing-cells] capture manifest refused: ${captureManifest.violations.slice(0, 3).join("; ")}`,
      );
    }
    return {
      cellsRequested: splitList(options.cells),
      perf: options.perf === true,
      // True only when every requested cell waited (the run-wide reading a
      // report written before the per-cell record carried).
      waitForPendingPipelines: allWaited(pipelineWait.byCell),
      pipelineWait,
      pipelineWaitByCell: pipelineWait.byCell,
      capturesWhilePipelinesPending: capturesWhilePipelinesPending(pages),
      windows: {
        frames: options.frames,
        warmup: options.warmup,
        passFrames: options.passFrames,
      },
      ownerLabels: readOwnerLabels(options),
      bands,
      // `bands.startupBandFloor` is the WebGPU floor; a WebGL arm without a
      // pre-registered one reads its own, so the receipt names both.
      startupBandFloorByRenderer: {
        webgl: startupFloorOf("webgl", overrides),
        webgpu: startupFloorOf("webgpu", overrides),
      },
      bandsFile,
      baseReport: options.baseReport ? path.resolve(options.baseReport) : null,
      mergedReports: priors.map((prior) => ({
        path: prior.path,
        sha256: prior.sha256,
        generatedAt: prior.report.generatedAt ?? null,
        runs: prior.report.options?.runs ?? null,
      })),
      cpuSeries,
      warmUp: invocationWarmUp,
      prime: invocationPrime,
      contentionBasis: contentionBasisOf(base, overrides),
      pages: reportPages,
      arms: groupArms(reportPages),
      comparison,
      crossRenderer: crossRendererComparisons(pages),
      kernelIdentity: kernelIdentityComparisons(pages),
      weatherDial: weatherDialComparisons(pages),
      perfPassTimings: perfPassTimings(pages),
      variantControl: variantControlComparisons(pages),
      pipelineKeys: base
        ? pipelineKeyComparisons(pages, base.pages ?? [])
        : null,
      // The water proof cells' measured numbers, judged or recorded (a run
      // without a proof cell writes no such field).
      ...waterProofReceiptField(pages),
      // The model light-colour cell's readings per run (a run without the
      // cell writes no such field; lib/landing-model-light-cells.mjs).
      ...modelLightReceiptField(pages),
      captureManifest,
      // The switch cells' OFF-beside-ON manifest (a run without a switch cell
      // writes none and has no such field).
      ...switchPairReceiptField({
        pages,
        rigsById: invocationRigs ?? new Map(),
        origin: context.origin,
        generatedAt: context.generatedAt,
        servedBuildAssertion:
          options.servedBuild === false ? "waived" : "enforced",
        receipt: runtimeReportFileName(descriptor.name),
        outputDirectory: context.outputDirectory,
      }),
    };
  },
  verdicts(cells, context) {
    const { base, overrides } = readComparisonInputs(context.options);
    const pages = pagesWithMergedRuns(
      cells,
      context.options,
      readMergeReports(context.options),
    );
    const comparison = base
      ? compareArms(groupArms(pages), base.arms, overrides, {
          startupField: context.options.startupField,
        })
      : null;
    return [
      // Every PF verdict names how each arm's warm-up ended.
      ...markPfVerdicts(landingVerdicts(pages, comparison), {
        tip: invocationWarmUp,
        base: base?.warmUp ?? null,
        prime: invocationPrime,
        basis: contentionBasisOf(base, overrides),
      }),
      // This invocation's pages only: a merged report ran no control.
      ...positiveControlCoverage(
        cells,
        context.options.sentinelPositiveControl === true,
      ),
      ...variantControlVerdicts(variantControlComparisons(pages)),
      ...switchInstrumentVerdicts(pages),
      // A switch cell that says its pair must not move: FAIL beyond the off
      // page's own run-to-run band (lib/landing-switch-cells.mjs).
      ...switchExpectationVerdicts(variantControlComparisons(pages)),
      // An identity page against the same page of the base report: what it
      // loaded and computed (lib/landing-default-identity-census.mjs).
      ...defaultIdentityCensusVerdicts(
        pages,
        base ? (base.pages ?? []) : null,
        censusOptionPair(context.options, base),
      ),
      ...reconstructionTimelineVerdicts(pages),
      ...modelLightVerdicts(pages),
      ...crossPageVerdicts({
        weatherDial: weatherDialComparisons(pages),
        crossRenderer: crossRendererComparisons(pages),
        kernelIdentity: kernelIdentityComparisons(pages),
      }),
      ...waterProofReadings(pages).verdicts,
    ];
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
