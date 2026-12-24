# Maintainer rulings, 2026-10-22 (cloud + water landing program)

Seat: Gandalf. Each ruling answers a maintainer question (MQ-C*) in
`cloud-cartography/CLOUD_WATER_LANDING_PLAN_2026-10-21.md` or a decision the seat raised. The maintainer's words are
quoted where they add a condition. These rulings govern every lane of the program; a brief cites them by id. A tracked
copy belongs in `migration_doc/MAINTAINER_RULINGS_2026-10-22.md` in the first docs batch of the program.

| id | subject | ruling |
|---|---|---|
| R-2026-10-22-1 | landing order (Decision 1) | WATER FIRST: fold the two unprefixed water commits into Batch 1586 (same tree), land the reviewed water batch, then land the cloud core R3 tuple on top via the authors' worktree-overlay form, verified by the seat's own hash check of the 13 landed blobs against the authors' freeze (the Araman re-check stands in for their verifier). |
| R-2026-10-22-2 | define registry pre-claim (MQ-C6) | Option A with a condition: "make sure the words and bits actually get well organized. Nothing relies on this tech yet so we are free to change it currently, we just need the end result to be organized and fairly future proof." The core landing lane proposes a documented layout (lo word untouched; hi word and the new third word partitioned into named ranges per subsystem with owners; source ids likewise), applies it in the re-freeze, pins it with a spec, and shows the table in the packet. A reserved bit with no consumer may be renumbered before first use. |
| R-2026-10-22-3 | default moves (MQ-C7) | Option A plus performance: a default move lands as a default only when the three Edge cells (orbital full disc, flight, ground) complete base vs tip with same-build repeat controls, no new device error or loss and "no worse than base" on the contact sheet, AND a multi-metric performance leg (frame-time distribution, per-pass GPU cost, startup and shader-compile time against the under-2-second requirement, GPU memory) reads no worse than base within pre-registered bands. Otherwise the unit lands re-cut behind a default-off dial. "not only prove things work but prove they are performant before being defaulted on." |
| R-2026-10-22-4 | public surface (MQ-C8) | A and B: a whitelisted core set of user-facing dials lands on the public cloud volumetrics object with JSDoc and "WebGPU only"; everything else lands under an explicit experimental namespace tagged "may change without notice" with a release note; no new barrel exports in this program (3454 and 3552 re-cut without the build-script change); numeric sample-count dials are experimental until a quality-budget mechanism lands. The seat proposes the split per wave. |
| R-2026-10-22-5 | data and binaries (MQ-C9, MQ-C16, MQ-C3) | Option A, provenance or it does not ship: the 12 MB ISCCP JSON is not tracked (on-demand fetch into a gitignored cache, pinned sha256, licence recorded; the h5wasm tarball download replaced by the pinned npm dependency or a licence-checked vendored file); the water binaries are tracked only with a reproducible builder pinning source URLs and hashes plus a licence note per source; the 19.5 MB sky-box JPEGs are split out of 1586 into their own batch that pushes only after source and licence are confirmed; no identity in any fetch. Roadmap note: a lightweight local data set for offline use is wanted later. |
| R-2026-10-22-6 | WebGL fallback (MQ-C10) | Option A: 3490 is re-cut into WebGPU-only 3490a (lands in its wave) and WebGL 3490b; 3490b and the WebGL hunks of 3494/3534/3553 go to the single WebGL owner lane with WebGL capture-and-diff baselines on the three cells and WebGL frame timing; the parity gap is recorded in DEFERRED_WORK and FEATURE_INVENTORY §C until that lane lands. |
| R-2026-10-22-7 | audit documents (MQ-C4) | Option A: the five audit docs stay in Batch 1586 and are indexed in `migration_doc/README.md` as dated snapshots by the water batch; Argon's cloud audit `CLOUD_DEEP_DIVE_AUDIT_AND_REMEDIATION_2026-10-19.md` lands the same way, marked as a snapshot whose causal claims are the author's. |
| R-2026-10-22-8 | seat-owned files (R-7, package.json, guide) | Option A: lanes supply shared-file changes as data (runner tokens, seatbelt rows to drop with proof ESLint is green without them, guide paragraphs); the seat writes `package.json` (the hot `test-cloud-c13` line rewritten once per wave from the wave's union), `eslint.seatbelt.tsv` (shrink-only, each drop re-verified on the landed tree) and the guide appends at landing. |
| R-2026-10-22-9 | agent-doc section 10 (MQ-C15) | Option A: the water batch leaves `AGENTS.md`/`GEMINI.md` untouched; a separate governance batch adopts the prompt-injection-defence rule once (CLAUDE.md as authority, mirrors in AGENTS.md and GEMINI.md) and reconciles the provisioner-injected section to the same text; the maintainer reviews the wording. |
| R-2026-10-22-10 | author roles (MQ-C17) | Option B: the seat's lanes (Opus leads, Sonnet workers) own all fixes and regenerate units from the frozen patches; no Codex regeneration handoffs ("lets just fix the issues"); Sol or Argon may be used as workers only where useful (Gemini is out of usage; the Codex MCP is not reachable from the seat session). |
| R-2026-10-22-11 | governing rulings (MQ-C1) | Option A: the 2026-10-21 directive supersedes R-2026-09-26-8 and closes the 10-08 MQ-A1/MQ-A2 for this program; the object is the 122-unit stack on the current tip, the old frozen stack and the 09-27 chain are archived; R-4, R-6, R-7, R-1/F-14, R-10, R-11 and D9c keep governing; R-12's slot rule is restated for the 196-float cloud layout with the same intent. |
| R-2026-10-22-12 | test contracts (MQ-C11) | Option A: a stale source-shape assertion in 3463/3464/3470 may be replaced only by a behaviour contract written by the seat's reviewer lane; an inertness mutant must kill it; numeric budget checks are never waived; the old assertion stays until its replacement is green in the same batch. |
| R-2026-10-22-13 | unit 3528 (MQ-C12) | Option A, split: the comment-guard cleanup and grandfather-pair removal land as a small seat batch before W8b; the global texture-retirement reroute in `WebGPUContext.ts` lands only with a dedicated device-loss Edge leg (three cells plus the texture-lifetime resize/swap rig, same-build repeats, device-loss gate 0 before and after). |
| R-2026-10-22-14 | unit 3462 (MQ-C13) | Option A: re-cut so the sky LUT invalidation and the new bake-ready condition apply only while volumetric clouds are active; with clouds off the sky path is byte-identical to base, proven by a sky-only scene cell vs base in that wave. |
| R-2026-10-22-15 | red runners (MQ-C14) | Option A: no wave lands a red runner; every touched runner runs at base and tip; a spec a wave registers is green on the landed tree or fixed in the wave; a move into `test-cloud-c13-quarantine` only by maintainer ruling, per spec, recorded in the ledger and named in the packet; the quarantine runner runs in CI but is not a landing gate. |
| (MQ-C5) | freeze Argon | Resolved by the maintainer closing the Antigravity session on 2026-10-22 00:0x EDT ("Argon is done editing until we can get things into main"); the live set is banked under `argon-water-snapshot/` and applied in `cesium-lane-taniquetil-20261021`. |

Earlier decisions the same night: the maintainer also ruled that the seat takes the seat back from Argon and that everything
fully reviewed and tested is to be committed and landed ("If everything is solid lets commit and land"). Quiet hours
(weekday 07:00-19:00 ET) still govern commits and pushes unless lifted per day.

## Rulings of 2026-10-23/24

*(Appended 2026-10-24 by the records batch after the landings of Batches 1585-1594.)* The maintainer rulings
R-2026-10-23-M1..M4 below are copied verbatim from the program's archive file
(`cesium-webgpu-worker-archive/lanes-2026-10-21/MAINTAINER_RULINGS_2026-10-22.md`, lines 31-57; its lines 1-29 are this file's lines 1-29); the only
change is the heading level, one step down so the sections sit under this one. The seat rulings that follow are
one line each with their source; the archive file and the banked seat notes remain the text of record.

### Addendum 2026-10-23 (maintainer, ~08:5x EDT)

| id | ruling (maintainer's words quoted where given) | effect |
|---|---|---|
| R-2026-10-23-M1 | "For the levels lets go with the recommendation." = the seat's proof-bar recommendation: opt-in cloud waves carry ONE wave-group Edge job (the wave-end gate of R-2026-08-29-2) instead of a per-batch Edge leg; the full E11 (three cells + the multi-metric performance leg, R-2026-10-22-3) is reserved for DEFAULT moves. Node specs, inertness mutants and the adversarial Opus review stay per batch. | The Edge slot stops pacing the cloud waves; per-batch Edge legs in the plan's wave rows collapse into one job per wave group. |
| R-2026-10-23-M2 | "Feel free to use the Codex or Antigravity APIs/CLIs however you'd like or need to help stretch usage and capacity." | Supersedes R-2026-10-22-10's "seat lanes own all fixes" to the extent that Codex (Sol) and Antigravity (Gemini) may run BOUNDED lanes as tier-3 workers in their own clones, under the standing rules: Opus reviewer behind every batch, never the seat, never Edge, never git writes, no builds during an announced Edge job, never the maintainer's identity in any request. The seat (Fable) remains the only landing authority. |

### R-2026-10-23-M3 (maintainer, 2026-10-23 23:1x EDT, quoted): "Lets go with the recommendation: (a) Land tonight with the residual recorded and a follow-up lane to measure at ten runs and evaluate code-splitting the water modules."
- The water landing (round 9 cut: 1585 tree 1b57bfbc, 1586 tree 9e6bcfb7; Edge round 5 Calenhad HOLDS) lands tonight.
- The PF-3 WebGL startup residual (round 2 +6..13 %, round 4 +234.9 ms, round 5 +198.0 ms p=0.345 on E-D; E-H +67.4 ms; the two attributions
  finding no cut-side JavaScript) is recorded as NEW-WATER-STARTUP-COST in the ledger with its data.
- Follow-up lane: measure PF-3 at TEN interleaved runs on a quiet machine (BEFORE vs the landed tip) and evaluate code-splitting the water
  modules (lazy import of the water classification / bathymetry / facade modules) as the remedy if the residual is real.
- Opt-in residuals recorded, not gates: NEW-WATER-COAST-PARITY-RESIDUAL (2a 2.30 % vs 1.0 %), the great-lakes WebGPU black-frame candidate
  (1 of 4 pages), the E-T teardown proof open until F-4 lands in the same wave.

### R-2026-10-23-M4 (maintainer, 2026-10-23 23:4x EDT, quoted): "Let Codex continue on its original branch for new cloud work while the seat re-lands the stack with Opus leads. Faster for Codex today, but every new unit lands on a stale registry and adds to the re-base bill. Landing is taking forever and if we are going to do it piece by piece we might as well let Codex continue to work"
- Codex (Astra) works in its own workspace/branch (`cesium-astra-20260926` lineage) on NEW cloud work; the seat does not dispatch Codex onto
  the landing waves any more. The seat re-lands the banked 138-unit stack wave by wave (W2..W12) with Opus leads, Sonnet gate runners and
  Opus reviewers, per the plan.
- The re-base bill is accepted: new Codex units written against the pre-W1 registry are re-generated by the seat's waves later (the same
  cartography + regeneration method as W2 round 1).
- Coordination that stays: one build at a time on the machine and no builds during a seat Edge job (R-M2); the seat announces its builds and
  Edge jobs to Codex through the output-folder note; Codex's packet folder stays read-only to the seat.
- The candidate clone `cesium-codex-cloud-20261023` (water r9 + W0 + W1 + Codex's W2 round-1 regeneration) becomes the seat's W2 lane clone
  (Opus lead Mirrormere, reviewer Himling); Codex's round-1 work there is the lead's starting point, credited in the packet.


### Seat rulings S1-S11 (seat, 2026-10-22 to 2026-10-24)

Where a source below is under the gitignored `Tools/visual-regression/output/wave-end/`, its durable copy is named next to
it; `seat-scratchpad/` there is `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/`, where the seat's
`SEAT_RULINGS_R2.md` and `SEAT_RULINGS_R3.md` are banked as `SEAT_RULINGS_R2-20261023.md` and `SEAT_RULINGS_R3-20261023.md`
with the same line numbers. The round-1 verifier file has no durable copy.

| id | ruling, in one sentence | source |
|---|---|---|
| R-2026-10-22-S1 | Round 1's leg-1 cells 1a/1b/1e read NOT RUN, not PASS, because the historical gates were NON_CERTIFYING; it rules on the round-1 verifier's B3. | finding: `Tools/visual-regression/output/wave-end/water-landing/VERIFY_CALENHAD.md:41`; ruling: `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/SEAT_RULINGS_S1_20261022.md:7` (banked 2026-10-24 from the seat's record) |
| R-2026-10-22-S2 | For capture-and-diff legs, which emit no `servedBuildAssertion`, the executor's served-build preflight is admitted as the substitute when every artifact matches within 15 s of launch and the md5s equal the seat instructions, and the receipt names it. | first ruled 2026-10-22: `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/SEAT_RULINGS_S1_20261022.md:7`; restated 2026-10-23: `seat-scratchpad/SEAT_NOTE_NIMRAIS_R2_20261023.md:26-28`; met in round 2: `Tools/visual-regression/output/wave-end/water-landing-r2/SEAT_RULINGS_R2.md:6-8` (durable `seat-scratchpad/SEAT_RULINGS_R2-20261023.md:6-8`) |
| R-2026-10-22-S3 | The E11 pixel band is changedPx <= 2 x the larger same-build repeat floor for a WebGL arm and 0 for a WebGPU arm. | first ruled 2026-10-22 (WebGL arms, from round 2 on, not retroactive): `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/SEAT_RULINGS_S1_20261022.md:7`; restated 2026-10-23: `seat-scratchpad/SEAT_NOTE_NIMRAIS_R2_20261023.md:29` |
| R-2026-10-22-S4 | The E-H WebGPU cells are UNMEASURED for the water landing because the base render is bistable (F-2); they are run and banked as base-bug evidence, not gates. | `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/brief-edge-water-rerun.md:43-45`; `SEAT_NOTE_NIMRAIS_R2_20261023.md:30`; restated `Tools/visual-regression/output/wave-end/water-landing-r2/SEAT_RULINGS_R2.md:16` (durable `seat-scratchpad/SEAT_RULINGS_R2-20261023.md:16`) |
| S5 (bare id in its source) | Where a pass-1 run carried CPU samples above 60 %, the declared repeat pass governs (E-D-HDR PF-1/PF-3 read PASS on it), and the next pre-registration adds a sample-based contention clause (10 consecutive samples above 60 %). | `Tools/visual-regression/output/wave-end/water-landing-r2/SEAT_RULINGS_R2.md:9-12` (durable `seat-scratchpad/SEAT_RULINGS_R2-20261023.md:9-12`) |
| S6 (bare id in its source) | The orbit-disc cell 2c effect-area floor becomes 2 % (was 5 %) from the next pre-registration, not retroactively. | `Tools/visual-regression/output/wave-end/water-landing-r2/SEAT_RULINGS_R2.md:13-15` (durable `seat-scratchpad/SEAT_RULINGS_R2-20261023.md:13-15`) |
| D-1 (unnumbered admission) | A seat Karma rebuild of `Build/` from the same write-tree is admitted: under this program the tree id is the identity and served == disk is what certifies, since bundle md5s do not reproduce across rebuilds. | `Tools/visual-regression/output/wave-end/water-landing-r2/SEAT_RULINGS_R2.md:6-8` (durable `seat-scratchpad/SEAT_RULINGS_R2-20261023.md:6-8`); carried over `Tools/visual-regression/output/wave-end/water-landing-r3/SEAT_RULINGS_R3.md:6-7` (durable `seat-scratchpad/SEAT_RULINGS_R3-20261023.md:6-7`) |
| R-2026-10-23-S7 | Superseded by S8: keep round 5's default-arm wave law and update the C11-158 Karma spec to the corrected invariant. | `Tools/visual-regression/output/wave-end/water-landing-r3/SEAT_RULINGS_R3.md:15-24` (durable `seat-scratchpad/SEAT_RULINGS_R3-20261023.md:15-24`) |
| R-2026-10-23-S8 | No default move lands with the water: the three water-parity-r5 blocks go behind a provider-gated hi define bit, the default and ENHANCED_OCEAN variants return to base bytes, the C11-158 spec stays unchanged, and the default-ocean parity move is recorded as NEW-WATER-DEFAULT-OCEAN-PARITY. | `Tools/visual-regression/output/wave-end/water-landing-r3/SEAT_RULINGS_R3.md:27-33` (durable `seat-scratchpad/SEAT_RULINGS_R3-20261023.md:27-33`) |
| R-2026-10-23-S9 | The eager module-scope bathymetry survey tables (about 0.6 ms of module evaluation, disclosed in the packet) are accepted as they are; no lazy wrapping is ordered. | `cesium-webgpu-worker-archive/lanes-2026-10-21/water-review/_lane-out-20261023-1920-r8-REFUTED-B1-karma/SEAT_RULINGS_R7.md:3-4` |
| R-2026-10-23-S10 | Cell 3a runs from the probe tree that carries KT-2's `lib/sandcastle2-demo-capture.mjs`, with the sheet's rig declared as an untracked data file for the run and removed afterwards. | `cesium-webgpu-worker-archive/lanes-2026-10-21/water-review/_lane-out-20261023-1920-r8-REFUTED-B1-karma/SEAT_RULINGS_R7.md:5-7` |
| (unnumbered, after review pass 7) | Review B1 is not ruled acceptable: the enhanced-ocean path receives the facade's defaults without a `globe.water` read; the build-dependent gates and Karma run on the AFTER build of the round-8 tree. | `cesium-webgpu-worker-archive/lanes-2026-10-21/water-review/_lane-out-20261023-1920-r8-REFUTED-B1-karma/SEAT_RULINGS_R7.md:8-11` |
| (unnumbered, after review pass 8) | B1 is fixed by guarding both `Scene.js` call sites with `globe._bindWaterFacade?.(this, GlobeWater)` (not by changing spec fixtures), and the gate is the FULL Karma suite run to completion on the seat's AFTER build of the round-9 tree. | `cesium-webgpu-worker-archive/lanes-2026-10-21/water-review/_lane-out-20261023-1920-r8-REFUTED-B1-karma/SEAT_RULINGS_R7.md:13-17` |
| R-2026-10-24-S11 | The W1 layout-spec fixture repair lands as a seat-owned spec batch right after W1, not inside W2's delta (landed as Batch 1594). | `cesium-webgpu-worker-archive/lanes-2026-10-21/MAINTAINER_RULINGS_2026-10-22.md:58-64` |

## Rulings of 2026-10-24 to 2026-10-30

*(Appended 2026-10-30 by the records batch after the landings of Batches 1596-1607.)* The heading of R-2026-10-24-M5
below is copied verbatim from the program's archive file
(`cesium-webgpu-worker-archive/lanes-2026-10-21/MAINTAINER_RULINGS_2026-10-22.md`, line 66), one heading level down; the
paragraph under it is the seat's reading, condensed from the five levers on that file's lines 68-74. The seat rulings
S12-S18 follow, one line each with their source. S12 is the id the 2026-10-24 records batch already cites; S13-S18 are
numbered by the seat's records order, and the sources of S13-S16 carry no id. The archive file and the banked lane files
remain the text of record. *(Round 2 of the records batch, after Batch 1622, adds S17 and S18 and the pointer to the seat's
open decisions list.)*

### R-2026-10-24-M5 (maintainer, 2026-10-24 ~10:1x EDT, quoted): "This sounds like a really good start, are there any risks to this?" [on lever 1: one full lane round per wave with a scout phase, per-unit review and a two-repair cap] ... "Lets run it, we can always come back after we get everything landed and run more tests on the whole product instead of mass testing small individual changes"

Seat reading (Gandalf), applied from W3 on: each wave gets ONE lane round (a Sonnet scout, an Opus lead with the full
obligation list and tier-3 fan-out, Sonnet gate runners and an Opus review per unit tip), with at most two repair rounds
before the wave falls back to small rounds; the next wave's scout and lead phases overlap the current wave's Edge job and
landings, and only test-runner phases wait for the Edge slot (from W4 on, waves merge pairwise for one Edge job each);
each wave's Edge job is an IDENTITY job (the identity cells, E-T and E-W) whose CPU launch guard is soft, so it may run
beside a lane, while the per-change PF performance legs move to a whole-product performance campaign after W12 (or
earlier on suspicion) and each wave records them as PF-debt rows, so a default move lands as a default on identity proof
with its PF debt recorded (this amends R-2026-10-22-3 and R-2026-10-23-M1 in practice); and the intermediate batches of
a verified cut land LIGHT (hooks, catalog and doc verifiers only), the lane's per-tip gates being the proof of record,
with the full runner set on the wave's last engine batch. Lever 4 also named "the W2 F2 run (in flight) as the last per-wave
PF leg and the baseline" (the archive file, line 72); that run's PF leg never launched (the CPU guard could not be satisfied
beside the overlapped lanes, and the job was stopped and refuted on its identity cells), so neither W2 nor W3 has a PF
baseline (`DEFERRED_WORK.md` `NEW-CLOUD-W2-PF-DEBT`). Source: the archive file, lines 68-74. The soft guard as run:
`Tools/visual-regression/output/wave-end/w2-r7-identity/SUMMARY_Nimrais.txt:36` ("per the sheet the identity cells launch
when it times out"; gitignored, no durable copy) and `VERIFY_CALIMEHTAR.md:45` of the W3 identity job, durable in
`cesium-webgpu-worker-archive/lanes-2026-10-21/w3-cloud/edge-identity-20261029/`.

### Seat rulings S12-S18 (seat, 2026-10-24 to 2026-10-30)

| id | ruling, in one sentence | source |
|---|---|---|
| R-2026-10-24-S12 | `CAMPAIGN_STATE.md` carries the cloud + water re-landing program as one campaign-level section, and its C13 held-wave paragraph is corrected to R-2026-10-22-11 and R-2026-10-23-M4; this landed in Batch 1595 (`c7c7bc6d35`), and later records batches update that section in place. | ordered: `cesium-webgpu-worker-archive/lanes-2026-10-21/records-20261024/_lane-out-r2-seat-fixed-c702d88d/LANDING_PACKET_OVERHILL.md:142`, `:251-263`; landed: `CAMPAIGN_STATE.md:272` and its section "Cloud + water re-landing (W-waves)"; the 2026-10-24 review's note that the rulings table stopped at S11: `.../REVIEW_TARLANG_P2.md:154` |
| S13 | The context spine's contract and hazard output is a scoping lead and never a gate, and its `DIRECT_HIGH_PLUS_LOW_HAZARD` rule is retuned, not retired, so that a High+Low sum is a hazard only where it is the argument of an `mvp` / `modelViewProjection` / `viewProjection` `* vec4(...)` projection in shader source (landed in Batch 1606: 0 hazards and 51 review rows at `c7c7bc6d35`). | ruling: `F:/Dev/GH/cesium-lane-gemini-wip-20261029/_lane-out/LANDING_PACKET_GWIP.md:123-125` (round 2); the retune: `:152-156`; review: `REVIEW_NORA_P3.md:1` (same folder; HOLDS on round 3, which carries the retune; pass 2 was REFUTED, narrowly, on a guide sentence, though it found "The retune is correct against the corpus", `REVIEW_NORA_P2.md:1`); the guide paragraph as landed: `CONTEXT_SPINE_GUIDE.md:156` |
| S14 | W2 lands with unit 3450 as cut (the round-7 cut, landed as Batch 1599, `b6a18cc088`), its orbital seam and sky hatching recorded as ledger rows, and the orbital air-light anchor left to the maintainer, because the round-8 fix was refuted. | `cesium-webgpu-worker-archive/lanes-2026-10-21/w2-cloud/_lane-out-20261026-1505-r8-REFUTED-0c30e855/REVIEW_HIMLING_P7.md:1` ("Seat: land the round-7 cut tonight, as the brief's fallback says"), B1/B2 `:72-119`; the batch message as landed: `.../w2-cloud/cut-r7-landing-20261026/msg-w2-batch4.txt:56-72`; decision D1: `cesium-webgpu-worker-archive/lanes-2026-10-29/DECISIONS_FOR_MAINTAINER_2026-10-29.md:45-50`; rows: `DEFERRED_WORK.md` section "2026-10-30 — records batch 3" |
| S15 | Foreign agent work found uncommitted in the seat worktree is harvested byte-exactly to the worker archive (a binary diff of the modified tracked paths, a tar of the untracked ones and their md5 sums), the seat is then cleaned by positive list, and the work continues in a lane clone and is audited there; only the seat lands on main. | `cesium-webgpu-worker-archive/lanes-2026-10-29/gemini-wip-seat-transplant/MANIFEST.txt:1-3` (with `MD5SUMS` in the same folder); recommendation A1 to the maintainer: `lanes-2026-10-29/DECISIONS_FOR_MAINTAINER_2026-10-29.md:7-9`; applied to the Antigravity session of 2026-10-29, landed as Batches 1606-1607 (their "Provenance" lines) |
| S16 | Under R-2026-10-22-6, W3 unit 3463 wiring `lighting.enableSunLight` for the WebGPU-only volumetric deck is an admissible route, because WebGL has no volumetric deck and default-to-parity is vacuous there; the seat confirms the route pending the maintainer's ratification (unit 3463 landed as Batch 1613, `86fee24dd2`, on 2026-10-30; the ratification is still open). | the seat's confirmation: `cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/brief-records-batch-3.md:38-40` (item 1, S16) and `.../seat-scratchpad/LANDING_NIGHT_2_20261026.md:25`; the lead's seat-item list: `LANDING_PACKET_W3.md:292` and review N-10 `REVIEW_AMROTHOS_P2.md:160`, both in `cesium-webgpu-worker-archive/lanes-2026-10-21/w3-cloud/_lane-out-20261026-1358-r4-HOLDS-30640b4b/` |
| R-2026-10-30-S17 | The Antigravity (Gemini) water program continues in its own lanes untouched: the seat neither redirects nor interrupts it, every finished wave gets a read-only Opus review, and nothing lands except through the seat after review and the maintainer's word (by 2026-10-30 the seat had reviewed twelve waves, eleven REWORK and w1c REFUTED, and salvaged the parts the reviewers held into Batches 1616-1623 through its own lanes). | the maintainer's word of 2026-10-30 04:3x EDT, quoted in `cesium-webgpu-worker-archive/lanes-2026-10-30/salvage-night/DECISIONS_FOR_MAINTAINER_2026-10-29.md:69-70` ("I am going to let gemini finish its water improvement waves so keep an eye out for that additional work") with the seat's recording of it; named S17 by the seat's records brief, `.../salvage-night/brief-records-round2-dispatch.md:33`; the program index `lanes-2026-10-30/GEMINI_WATER_PROGRAM_INDEX.md` |
| R-2026-10-30-S18 | A runner red PROVEN pre-existing at the tip (the same failing test ids at HEAD and at HEAD plus the patch, measured in the landing log) does not block a landing: the runner runs minus the named spec file or files (the seat helpers refuse a misspelt name), every application is named in the landing log, and each red is recorded as a row with a fix-forward owner. Applied on 2026-10-30 three times: lane A's landing (Batch 1619) ran `test-visual-regression-node` minus `metrics-cloud-extraction.spec.mjs`, fixed forward the same night by Batch 1620 and the exclusion removed; lane B's landing (Batch 1623) ran `test-build-infra` minus `verify-package-smoke.spec.mjs` and `test-cloud-c13-quarantine` minus `cloud-observability-counters`, `cloud-reconstruction-attachments` and `cloud-shadow-rte` (`runner-minus-known-red.mjs`, seat kit), all red at the bare tip and not fixed that night (rows `DX-VERIFY-PACKAGE-SMOKE-RED-AT-SEAT` and `NEW-W3-QUARANTINE-PINS-STALE`, each with a fix-forward owner). The decision as first written (`:146`) said one named spec and a fix the same night; the general form is the seat's restatement for this record at 23:2x EDT, so the maintainer may overrule either. | `cesium-webgpu-worker-archive/lanes-2026-10-30/salvage-night/DECISIONS_FOR_MAINTAINER_2026-10-29.md:146` (overrule = hold every salvage landing until the fix lands); the landing logs `.../salvage-night/landing-logs/land-salvage-queue-1793406317.log:2` and `land-andustar-4.log:20` (the named-spec exclusion), `land-salvage-queue-1793406317.log:23-27` and `land-andustar-4.log:24-28` (the per-test allowance), and `baseline-runners-tip-9ac404eb46.log` with `baseline-test-build-infra.log` (the reds at the bare tip before lane B); `DEFERRED_WORK.md` `NEW-METRICS-CLOUD-EXTRACTION-ULP-RED`, `DX-VERIFY-PACKAGE-SMOKE-RED-AT-SEAT`, `NEW-W3-QUARANTINE-PINS-STALE` |

The seat's decisions list of 2026-10-29/30 (B9-B49, from the Antigravity water reviews and the salvage lanes; banked as
`cesium-webgpu-worker-archive/lanes-2026-10-30/salvage-night/DECISIONS_FOR_MAINTAINER_2026-10-29.md`) was open for the
maintainer until the rulings of 23:2x EDT below (R-2026-10-30-M1 … -M4), which answer B9-B44 with the groups M2-M4 name.
B45-B49 are none of those groups: B45, B46 and B49 stay seat defaults and B47 and B48 are rows (corrected by records round 4,
from the review of records batch 3, note Q1). Where the seat resolved an item by a conservative default for the landing night (B33/B36, B37, B38, B39, B40,
B42, B45 and B46; `salvage-night/PLAN_LANDING_NIGHT_2026-10-30.md` and the decisions file), the default is a seat decision the
maintainer may overrule, not a ruling, and none of these items is recorded here as one.

## Maintainer rulings of 2026-10-30 23:2x EDT (R-2026-10-30-M1 … -M4)

*(Appended by records batch 3, round 3.)* The maintainer answered the four groups of open decisions the seat listed at 23:2x
EDT. Each heading quotes the maintainer verbatim; the paragraph under it is the seat's reading. Source for all four: `cesium-webgpu-worker-archive/lanes-2026-10-30/salvage-night/DECISIONS_FOR_MAINTAINER_2026-10-29.md`, section
"Maintainer rulings 2026-10-30 23:2x EDT" (lines 153-157). With these rulings the decisions list of the paragraph above is no
longer simply open: B1-B44 read "open, resolved by the fix list" (M1); E1-E4, D1, C1-C5 and A1-A2 are accepted as the seat
recommended (M2); A1 and the B34/B41 boundary items are resolved in principle (M3); section F stays held (M4).

### R-2026-10-30-M1 (maintainer, 2026-10-30 23:2x EDT, quoted, on the Gemini water program, B1-B44): "There is still work Gemini is finishing up with this but this doesn't mean we can't review, audit, and suggest fixes for it. The goal is to make it as clean as possible so we can land it tomorrow."

Seat reading: no stop-stacking directive. The seat keeps reviewing every finished Antigravity wave read-only (S17 stands),
consolidates the twelve review files into ONE bottom-up fix list per wave with its recommended resolution for each B-item, and
prepares the landing path (rebase order, Edge cells) so that the program lands on Saturday 2026-10-31. Where a review found a
defect on main that the seat owns (B24, landed as Batch 1618; the B43 row), the seat fixes it itself. Decisions B1-B44 read
"open, resolved by the fix list" rather than waiting on a stop-stacking directive.

### R-2026-10-30-M2 (maintainer, 2026-10-30 23:2x EDT, quoted, on the seat-ready batches E1-E4, D1, C1-C5, A1-A2): "Can we fix these issues and land this tech? It feels like we are overthinking things here. The goal is the improved features in master not how broadly we can gate auditing, fixing, and commiting it. We need to work towards landing tech. Also the .md files should just have data pointers to one .md file that has all of the well refined context rules and information so that we are not double or triple loading the same context info."

Seat reading: fix and land. The seat's recommendations are accepted: E1 (accept Principle 13), E2 (not yet), E3 (pin CI to
Node 22.13 or later and add `test-context-spine` to the guards job), E4 (the cpu-profile pieces only with a consumer), D1 (the
physical orbital look with the night-limb guard), C1-C5 as recommended (C5 opt-in now), and A1/A2 as recommended. Gating stays
at the proof bar by change class (R-2026-08-29-1), with no extra rounds. New directive (rules consolidation): the governance
`.md` files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.clinerules` and any per-agent rules file) become pointers to ONE refined
rules file, so the content lives once and no agent loads the same context twice. It is queued as a docs batch (lane Lindorie,
dispatched by the seat on 2026-10-30), and the held context-spine governance batch 3 (E1, Principle 13) folds into it; the one
file is `CLAUDE.md` unless the batch's measurement argues for a neutral name.

### R-2026-10-30-M3 (maintainer, 2026-10-30 23:2x EDT, quoted, on the seat and clones): "Generally if a LLM does not have the seat it should work in a cloned copy, unless I override and say it can. If I decide another LLM can take the seat then the other LLMs just need to live with that and clean things up."

Seat reading: an LLM that does not hold the seat works in a clone unless the maintainer overrides; the maintainer may hand the
seat to another LLM, and the others adapt and clean up. This resolves decision A1 and the B34/B41 boundary items in principle
(`DEFERRED_WORK.md` `DX-SEAT-WORKTREE-FOREIGN-WIP`; seat ruling S15 stays the harvest procedure).

### R-2026-10-30-M4 (maintainer, 2026-10-30 23:2x EDT, quoted, on the housekeeping ASK list): "Hold on these for now, they are not blocking anything."

Seat reading: the ASK list (section F of the decisions file, and the stray `F:/Dev/GH/node_modules`) stays held; nothing is
deleted.

## Seat ruling proposal of 2026-10-31 (S19)

*(Appended by records round 4.)* This round records no new maintainer ruling (the seat named none after R-2026-10-30-M1 … -M4). The seat proposes one ruling
for the maintainer's overrule; it is not a maintainer ruling. The seat notes B50 (a frozen wave's `_lane-out` is immutable
until its review returns) and B51 (the seat's session scratchpad and memory directories are the seat's) are seat defaults,
recorded as notes in `DEFERRED_WORK.md` section "2026-10-31 — records round 4", not here.

| id | ruling, in one sentence | source |
|---|---|---|
| S19 (proposal) | The first capture of cell `E-C-chukotka` (rig `water-antimeridian-chukotka`, WebGPU against the same run's WebGL, Batch 1628) registers its band: PASS is a mismatch of at most 48.5 % at tolerance 0 AND 0 px with any channel delta of 8 or more, because the measured 47.7788 % is nearly all a 1-level base-colour floor (440,159 of 440,329 px; the same floor reads 37 % on E-M-water). The maintainer may overrule. | the seat's addendum `cesium-webgpu-worker-archive/lanes-2026-10-30/salvage-night/rows-for-records-r2-addendum.md` (section "S19"); the kit receipt `lanes-2026-10-30/kit-pieces/EDGE_RECEIPT_EOWYN_KIT.md` (section 1 cell 4; section 2 "E-C-chukotka", the executor's proposed band) |

## Maintainer rulings of 2026-10-31 (R-2026-10-31-M1, -M2)

*(Appended by records round 8.)* Each heading quotes the maintainer verbatim; the paragraph under it is the seat's reading.
Source for both: the seat's records round 8 brief, `cesium-webgpu-worker-archive/lanes-2026-10-31/round3/brief-records-round8.md`
(item 6), which carries the maintainer's words; M1's first sentence is also quoted in the seat's draft curation brief
`lanes-2026-10-31/context-diet/brief-evidence-curation-draft.md`, and M2 in the lane brief
`lanes-2026-10-31/context-diet/brief-diet2-curufinwe.md` (12:1x EDT).

### R-2026-10-31-M1 (maintainer, 2026-10-31, quoted, on the seat's evidence folder): "after we land everything, we can take a look at reducing this to only the best 30 screenshots at most per week, and then dumping everything else that has no value. For the screenshots to make the 30 cutlist, they need to show novel improvement over the previous weeks and just generally be cool or interesting" and, asked whether anything was unclear: "most of the files are OBE and we just want some visual history to track the progress of our updates"

Seat reading: evidence curation. After every landing is in, the seat's gitignored `Tools/visual-regression/output/` (measured
2026-10-31: 39.3 GB, 28,090 PNG of 112,379 files, 2026-04-29..2026-10-31) is reduced to at most 30 screenshots per week, each
showing novel improvement over the previous weeks and of general interest, kept as the visual history of the fork's progress, and
everything else in that folder is deleted. This lifts the `R-2026-10-30-M4` housekeeping hold for that folder only. Not in scope: the immutable bank
`cesium-webgpu-visual-evidence/` and the worker archive `cesium-webgpu-worker-archive/`. Irreversible, so two-phase (propose the
keep lists, then sweep by positive list after the maintainer approves them). Row: `DEFERRED_WORK.md`
`DX-EVIDENCE-OUTPUT-RETENTION` (decided, not yet run).

### R-2026-10-31-M2 (maintainer, 2026-10-31 12:1x EDT, quoted, on `DX-RULES-DIET-2`): "Yes Middle Path."

Seat reading: of the row's two options, the middle path: the seven engine-code sections of `CLAUDE.md` move into the on-demand
skill `engine-code-standards`, and the core keeps a five-line summary (RTE, file placement, language, the comment standard, file
size) with a line that routes any change under `packages/**` to the skill. Executed by Batch 1643 (`7399ee05ad`, lane Curufinwe,
reviewer Nolofinwe); `DX-RULES-DIET-2` is closed with the 33 KB target missed by 1,104 B.

**Seat note (no ruling id):** the three claude.ai-synced plugins, whose per-session cost the seat measured at about 1,300 tokens
(`DEFERRED_WORK.md` section "2026-10-31 — records round 7", Notes), stay as they are: the maintainer said "okay for now".

## Maintainer ruling of 2026-11-05 (R-2026-11-05-M1)

*(Appended by the context-load batch.)* The heading quotes the maintainer verbatim; the paragraph under it is the seat's reading.
Source: the seat's compose brief for the context-load lane (`BRIEF_COMPOSE.md` section 0), which carries the maintainer's words of
2026-11-05, given after the first context-load measurements that answered the maintainer's own question whether the skills and docs had been
made efficient enough to run orchestration with a low overhead.

### R-2026-11-05-M1 (maintainer, 2026-11-05 23:3x EST, quoted, on context load): "Both Codex and Gemini/AGY have made a bunch of updates but we can adress those after we optimize our context usage and move things to pointers and plugins that don't get loaded by every agent or task runner"

Seat reading: what it decides. (1) Order of work: the context-load optimization lands before the review of the Codex and Gemini
updates. (2) The always-loaded rules file keeps what binds every agent, plus routing; rules that bind one role or one task move to
on-demand homes (skills under `.claude/skills/`) that the agents they bind load before the act, each named by a trigger line in the
rules file. What it does not change: no rule is softened; `R-2026-10-31-M2`'s five engine non-negotiables stay in the core; the
seat note of 2026-10-31 that the account-synced plugins stay as they are stands until the maintainer says otherwise. Measured basis
(the seat's harness measurement of 2026-11-05, probe agents asked to quote from their own context without calling a tool, run totals
from the harness's token count): every general-purpose and workflow agent starts with the whole rules file (34,104 B in a CRLF
worktree, 33,682 B as git stores it), the seat's memory index (12,580 B), a git snapshot of the seat worktree (about 2.4 KB) and a
61-entry skills list (project descriptions 1,301 B; account-synced entries 14,610 characters); the built-in Explore type gets only
the skills list (run totals: general-purpose 62,070 tokens, workflow 54,923, Explore 21,742). A plugin has no per-agent-type scope,
and path-scoped rule files do not reach a lane in a sibling clone, so the levers are the rules file's contents, on-demand skills, and
agent types.

## Maintainer ruling of 2026-11-06 (R-2026-11-06-M1)

*(Appended by records round 15.)* The heading quotes the maintainer verbatim; the paragraph under it is the seat's reading.
Source: the seat's records round 15 brief, section 0, which carries the maintainer's words of 2026-11-06 (banked as
`cesium-webgpu-worker-archive/lanes-2026-11-06/landing-logs/brief-B4-records15-gildor.md`); the integration plan quotes an excerpt of the same
instruction and reads it the same way (`lanes-2026-11-06/integration-plan/ilbereth/INTEGRATION_PLAN.md`, the paragraph after the
header). No other `R-2026-11-06-*` id existed in this file or anywhere under `migration_doc/` before this entry (grep at Batch 1668).

### R-2026-11-06-M1 (maintainer, 2026-11-06, quoted, on landing the remaining Codex and Gemini work): "Okay, I see no active agents right now so lets make sure we get back to our three tiered orchestration. Then lets finish landing all of the remaining work & tech from Codex/Sol/Astra and Gemini/AGY that still needs to be integrated, reviewed, tested, fixed, and committed. We can integrate work in major batches or as entire features. We don't need to do it change by local change as there are thousands of those. Honestly we can take huge batches and work through them more effectly than doing each individual change."

Seat reading: what it decides. (1) The orchestration returns to its three tiers (the seat plans, reviews and lands; Opus leads;
tier-3 workers). (2) The program is all un-landed Codex (Sol, Astra, Irilde) and Gemini (Antigravity) work that still needs to be
integrated, reviewed, tested, fixed and committed. (3) The landing unit is a feature batch: one lane, one frozen patch per feature
part, one adversarial review, one Edge identity job for an engine batch, and the gates run once at the final tree; the attribution
of each source unit stays in the lane's packet as banked evidence. It answers the open item "one batch per default-path
unit" (the 10-24 Codex audit item that the plan's section 5, M-4, names as answered by this instruction): a batch may carry
several default moves, each attributed in its packet, so that item is no longer required. For a feature batch landed as one
commit, one review of the batch and the gates at the final tree take the place of the Opus review per unit tip and the LIGHT
intermediate batches of `R-2026-10-24-M5`, because there are no unit tips and no intermediate batches (the seat's confirmation of
this reading, records round 15, repair round 2). What it does not change: the proof bar by change class (`R-2026-08-29-1`), the
quiet hours (`CLAUDE.md`), the full gate set at landing, and `R-2026-10-24-M5`'s other levers (one lane round per wave with at
most two repair rounds, the identity-only Edge job, a default move landing with its PF debt recorded). The context-load
ruling `R-2026-11-05-M1` set the order (the context optimisation first, then the Codex and Gemini work); Batch 1668 executed that
first half. The batches the seat's integration plan derives from this ruling are recorded in `CAMPAIGN_STATE.md` (the W-waves
block) and `DEFERRED_WORK.md` (section "2026-11-06 — records round 15").

## Maintainer rulings of 2026-11-06, after R-2026-11-06-M1 (R-2026-11-06-M2, -M3)

*(Appended by records round 16, part a.)* Each heading quotes the maintainer verbatim; the paragraph under it is the seat's
reading. Source for both: the seat's facts file for records round 16,
`cesium-webgpu-worker-archive/lanes-2026-11-06/landing-logs/records16-facts.md`, section AI for `R-2026-11-06-M2` (the
maintainer's words, the seat's reading and the seat's own correction of the scope) and section AR for `R-2026-11-06-M3` (the
maintainer's words and the seat's reading). Before these entries a search for the ids in the clone at `f482074496`
(`grep -rn "R-2026-11-0[68]-M[2-5]\|R-2026-11-1[234]-M" migration_doc CLAUDE.md .claude`) printed nothing (exit 1), so neither
id appeared in this file, under `migration_doc`, in `CLAUDE.md` or under `.claude`. Two parts of the paragraph under `R-2026-11-06-M2` are this record's, not the seat's reading: its first sentence, written from the seat's report that section AI records, and the words that introduce the seat's correction. Both entries are decisions for that day, not standing rules: `R-2026-11-06-M2` is a go-ahead for one retirement, of the 21 clones its reading describes, after that night's pushes, and `R-2026-11-06-M3` lifts quiet hours for Friday 2026-11-06 only, its point (2) answering that day's low usage.

### R-2026-11-06-M2 (maintainer, 2026-11-06 about 14:57 EST, quoted, on retiring the Gemini water delivery clones): "Yup we can plan to run the cleanup after we commit and push once quiet hours end"

Seat reading: this answers the seat's report on retiring the 23 Gemini water delivery clones; the report's table of clones gave them as consolidated in the water batch's source patch, put the saving at roughly 55 GB and called the retirement destructive. A go-ahead for the retirement the seat proposed, to run AFTER tonight's commits and pushes (quiet hours end 19:00 ET), by the destructive protocol: harvest first, verify the harvest, a positive list read back from a file, a protected set, links unlinked without following, report then go. The seat's own correction of the scope, found at 15:01 while planning: The table's claim is false for two of the 23: `cesium-lane-water-w6b-20261029` and `-w6c-20261029` hold waves that are NOT in the water batch; their re-delivery is the held clone `vinyamar` (decision M-2). The integration plan (`INTEGRATION_PLAN.md` rows 70-72) says: the 13 wave clones are "superseded by Wave 6.5 (w1a-w6a) or held (w6b, w6c)", retire after the water batch (w6b, w6c after M-2), and `cesium-gemini-base-20261031` after M-2. So the approved scope shrinks to 21: the 11 superseded wave originals and the 10 delivery clones of 11-01. The two wave clones, `vinyamar` and the base clone are EXCLUDED and protected. The maintainer is told in the same reply. Not covered by the go-ahead: today's finished lane clones (their work lands tonight or is banked) and the four other older clones. Proposed separately.

### R-2026-11-06-M3 (maintainer, 2026-11-06 17:24 EST, quoted, on lifting quiet hours for that Friday and a plan for the hand-over to Cline): "Okay lets lift quiet hours, it is past 5pm on a Friday. I am greenlighting lifting quiet hours which should override any restrictions. Also we are running low on usage. Please create a plan on how to land the rest of the outstanding tech so that I can have Cline + API tokens handle the rest"

Seat reading: (1) The lift is for Friday 2026-11-06 only. Mechanics as on 09-11, 09-18 and 10-09: the tracked pre-push guard has no bypass and refuses in-window pushes and in-window commit dates, so the landings run now as LOCAL commits (`QUIET_HOURS_LIFTED=1 SKIP_PUSH=1`), and after 19:00 `redate-unpushed.sh --push` re-creates them tree-identical with a later date and pushes through the guard. Skipping the hook (`--no-verify`) needs the maintainer to say so in so many words; the seat reported this and did not infer it from "override any restrictions". (2) Usage is low: no new fan-outs; lanes are asked to finish the item in hand and hand back; running reviews finish.

## Maintainer rulings of 2026-11-08 (R-2026-11-08-M1 … -M5)

*(Appended by records round 16, part a.)* Source for all five: the seat's record of that day,
`cesium-webgpu-worker-archive/lanes-2026-11-08/SEAT_RECORD_2026-11-08.md`, lines 3 to 11, which introduces them as
"Maintainer rulings today (verbatim intent, in order)". `R-2026-11-08-M1` is quoted: its heading carries the maintainer's
words. `R-2026-11-08-M2` is not quoted apart from one fragment, which the source puts in quotation marks inside the seat's
sentence. `R-2026-11-08-M3`, `-M4` and `-M5` are not quoted: the source kept only the seat's sentence, so their headings say
"recorded by the seat of that day, not quoted" and give that sentence without quotation marks. The source marks `R-2026-11-08-M5`
as "(standing)" and gives no such mark to the other four.
Before these entries the search named in the section above printed nothing, and
a second search (`grep -rn "R-2026-11-08-M" migration_doc CLAUDE.md .claude`) printed nothing either (exit 1). What the other four are: `R-2026-11-08-M1` records the holder of the seat from that day (until `R-2026-11-12-M1`) and `R-2026-11-08-M3` the seat's taking over of the Gemini water stack from that day, neither of them a rule; `R-2026-11-08-M2` approves the transcript archaeology the seat dispatched that day (the source's dispatch table), and the fragment's "today" is 2026-11-08; `R-2026-11-08-M4` is a finding about one repository and names no end.

### R-2026-11-08-M1 (maintainer, 2026-11-08 10:20 EST, quoted, on the seat): "The Seat is free. You can take it."

Seat reading: Cline/Fable holds the seat for cesium-webgpu. This is the holder of the seat as recorded on 2026-11-08; `R-2026-11-12-M1` below records that Claude Fable 5.2 holds the seat again.

### R-2026-11-08-M2 (maintainer, 2026-11-08, recorded by the seat of that day, not quoted apart from the fragment in quotation marks, on the Antigravity conversation databases): Reading the Antigravity conversation DBs (copies) for transcript archaeology is approved ("safe to assume if the date of the last edit is today").

Seat reading: the source's sentence is the whole record of this ruling: an approval to read copies of the Antigravity conversation databases for transcript archaeology, with the fragment in quotation marks as the only words kept.

### R-2026-11-08-M3 (maintainer, 2026-11-08, recorded by the seat of that day, not quoted, on the Gemini water stack): The seat takes over the Gemini water stack (waves 7A–13); Argon is out of quota until 2026-11-14 07:28Z.

Seat reading: the seat of that day takes over the Gemini water stack (waves 7A–13); the source names Argon's quota date, 2026-11-14 07:28Z, in the same sentence and gives no end to the takeover.

### R-2026-11-08-M4 (maintainer, 2026-11-08, recorded by the seat of that day, not quoted, on the licence of the Nightscape repository): `WeebLabs/Nightscape` is not MIT — inspiration only; distil into our own code.

Seat reading: the source adds this note on what the seat fetched: (Fetched: the repo has no LICENSE file; README credits Three.js MIT and a NASA public-domain moon map; the code itself is all-rights-reserved.)

### R-2026-11-08-M5 (maintainer, 2026-11-08, recorded by the seat of that day, not quoted, marked standing in the source, on performance and scale): all tech must work streaming at global scale and load fast; async preferred; look for WASM / shader / WebGPU-compute candidates to increase performance.

Seat reading: the source marks this ruling standing and states it for all tech, with no case or end date.

## Maintainer rulings of 2026-11-12 (R-2026-11-12-M1 … -M3)

*(Appended by records round 16, part a.)* Each heading quotes the maintainer verbatim; where the source keeps a seat reading,
the paragraph under it is that reading. Source for all three: the seat's record of 2026-11-12 and 2026-11-13,
`cesium-webgpu-worker-archive/lanes-2026-11-13/SEAT_RECORD_2026-11-13.md`, section "Maintainer rulings", whose heading reads
"verbatim, in order; ids proposed by the seat, to be entered by records round 16". All three are quoted. The source gives 01:28
for the first and only "Thu" for the other two, and says its times are EST. The source keeps a reading for `R-2026-11-12-M1`
only; the paragraphs under the other two are sentences of this record, written from the source's line alone. None of the three is marked standing in the source: `R-2026-11-12-M1` names the holder of the seat from that day and describes the three tiers, and the maintainer may still hand the seat to another LLM (`R-2026-10-30-M3`); `R-2026-11-12-M2` asks for one restoration of the memory, which the same source records as done that day (14 index lines); `R-2026-11-12-M3` names no day or case. Before these
entries the search named in the first section above printed nothing.

### R-2026-11-12-M1 (maintainer, 2026-11-12 01:28 EST, quoted, on the seat and the tiered orchestration): "You Claude are usually the main seat and incharge of landing everything to git." and "We also run a tiered Orchestration system so that you Fable 5.2 can focus on high level architecture, final reviews, and git landings. The 2nd Tier is Opus 5.5 that handles major reviews, complex work, feature architecture, and gated browser testing in Edge, Tier 3 is Sonnet 5.5 and is the work horse for doing normal work, quick testing, and quick self reviews."

Seat reading: Claude Fable 5.2 holds the seat again (the 2026-11-08 Cline seat ended when API credit ran out). Gated Edge legs run on Opus (the 2026-11-08 record had reserved a Sonnet Edge executor).

### R-2026-11-12-M2 (maintainer, 2026-11-12, quoted, on restoring memory): "Can we restore some of the memory where it makes sense and is useful? There are likely some rules in there including to name all workers after Tolkien characters"

Seat reading: the source records this request as a ruling and keeps no reading of it; it asks that some of the memory be restored where that makes sense and is useful, and names the rule to name all workers after Tolkien characters as likely to be among the rules in it.

### R-2026-11-12-M3 (maintainer, 2026-11-12, quoted, on keeping context light): "We also want to keep our context usage for memory, rules, and skills light so make sure nothing is bloated and everything is useful"

Seat reading: the source records this as a ruling and keeps no reading of it; it asks that the context used for memory, rules and skills stay light, with nothing bloated and everything useful.

## Maintainer ruling of 2026-11-13 (R-2026-11-13-M1)

*(Appended by records round 16, part a.)* The heading quotes the maintainer verbatim; the paragraph under it is the seat's
reading, copied from the source. Source: the seat's record of 2026-11-12 and 2026-11-13,
`cesium-webgpu-worker-archive/lanes-2026-11-13/SEAT_RECORD_2026-11-13.md`, section "Maintainer rulings" (its heading: "verbatim,
in order; ids proposed by the seat, to be entered by records round 16"). Before this entry the search named in the first
section above printed nothing.

### R-2026-11-13-M1 (maintainer, 2026-11-13 17:20 EST, quoted, on auditing the new Codex work and resuming the landing): "Codex did some more work while we were away again... so lets audit everything, review what is new, make any fixes and then get back to our tiered orchestration landing of tech so we can commit everything."

Seat reading: (1) audit all of Codex's new work independently; (2) fix; (3) resume the 2026-11-06 landing program under the three tiers; it answers the 2026-11-08 open item 3 (taur and the freshness guard may go ahead of the Gemini audit). It changes no rule: quiet hours, the proof bar and the full gate set at landing stand.

## Maintainer rulings of 2026-11-14 (R-2026-11-14-M1 … -M3)

*(Appended by records round 16, part a.)* Sources: for `R-2026-11-14-M1` and `-M2`, the seat's record of 2026-11-12 and
2026-11-13, `cesium-webgpu-worker-archive/lanes-2026-11-13/SEAT_RECORD_2026-11-13.md`, section "Maintainer rulings" (the
maintainer's words in quotation marks, each followed by the seat's reading, copied, except that the last sentence under `R-2026-11-14-M1` is this record's and the source's last sentence for `R-2026-11-14-M2`, which names a lane file, is left out; the source's ids are proposals of the seat;
its times are EST); for `R-2026-11-14-M3`, the water kit lane's ruling file
`cesium-webgpu-worker-archive/lanes-2026-11-13/lanes/cesium-lane-belegost-20261114/MAINTAINER_RULING_WATER-KIT-R3.md`, with the
request it answers, `RULING_REQUEST_WATER-KIT-R3.md`, in the same folder. M1 and M2 are quoted. M3 is not the maintainer's
composition: the seat wrote the questions and the options, the question dialog offered them, and the maintainer chose one option for each of five requests; its heading names
the five chosen options in quotation marks as the ruling file gives them, and the reading gives each option's description word
for word. Paths of the form `lanes-...` inside the readings are under `cesium-webgpu-worker-archive/`. None of the three is marked standing in its source. `R-2026-11-14-M1` asks for the details on M-3, which `R-2026-11-14-M2` then decides for B3's part c alone, and the yes of `R-2026-11-14-M1` is for the recheck and clean-up of the clones that were finished when it was given: it is not a standing go-ahead to retire clones, and the seat's record of 2026-11-12 and 2026-11-13 keeps each retirement of a clone the maintainer's to approve (its sections "Snapshot and clones" and "Dispatch (evening)"). `R-2026-11-14-M3` covers the five readings of the water kit and, for RR-2, the ceiling for every identity cell, as its last section says. Before these entries the
search named in the first section above printed nothing.

### R-2026-11-14-M1 (maintainer, 2026-11-14 10:55 EST, quoted, on the experimental spatial proxy (M-3) and the finished lane clones): "Give me the details on: M-3: whether B3's experimental spatial proxy lands as default-off scaffolding (my recommendation) or is left out. B3 will not land before you answer" and "Then yes recheck the finished clones to confirm they were fully integrated and then clean them up"

Seat reading: (1) M-3 stays open: the details were given (11:00) and the maintainer has not chosen yet. (2) The maintainer's yes to retire the clones a recheck confirms as fully integrated, by the 2026-11-08 procedure (audit, harvest, notes, positive list, dry run, execute). It covers no clone that holds unlanded work, no clone in flight, not the Gemini stack, not `gemini-base`, not Codex's clone. Recheck and retirement: `lanes-2026-11-14/clone-retirement/`. `R-2026-11-14-M2` below records the maintainer's answer to M-3 at 11:33, and the yes in (2) is for the clones that were finished when it was given, at 10:55: it is not a standing go-ahead to retire clones (this section's first paragraph).

### R-2026-11-14-M2 (maintainer, 2026-11-14 11:33 EST, quoted, on M-3, the experimental spatial proxy of B3): "For M-3 - Option A — land it as named default-off scaffolding (my recommendation)."

Seat reading: B3's part c (the experimental spatial proxy and its formed moments) lands with B3 as named default-off scaffolding. Nothing is cut or re-partitioned. Owed with it: the three repairs (B-4, R-29, R-30), the inventory and deferred-work rows, an Edge cell with the proxy on (a kit change), and the measured size it adds to the single-file bundle. Codex's later spatial units (U13, U10) stay held.

### R-2026-11-14-M3 (maintainer, 2026-11-14 21:24 EST, chose the options named here in the question dialog, on the five ruling requests of the water kit): RR-1 "2x floor, as WebGL (Recommended)"; RR-2 "not-repeatable at 1 % (Recommended)"; RR-3 "Wait + refuse black (Recommended)"; RR-4 "NOT RUN + floor row (Recommended)"; RR-5 "Allocation + 86,660 B floor (Recommended)"

Seat reading: the maintainer granted five ruling requests of the water kit by choosing one offered option for each. The maintainer asked the seat at 21:19 to put the five to them "along with some good options and the recommendation", and answered in the question dialog. For each request, what was asked, then the chosen option's description word for word:

- RR-1 asked how the WebGPU identity cell I1 should be judged, when main's build and the water build differed by 1 px against a band of 0 and two captures of the same build also differ by up to 1 px on WebGPU. Chosen: "WebGPU gets the rule WebGL already has: band = twice the wider same-build repeat floor (2 px here); floors of 0 keep the band 0; a pass under a floor above 0 is recorded as passedUnderFloor. I1 then reads 'within'. I also file a row to find where the 1-px repeat noise comes from."
- RR-2 asked what the WebGPU own-mask identity page L13 should read, when the two builds differ by 500,158 px and the same build differs from itself by about as much (509,841 and 504,248 px); the rule would apply to every identity cell. Chosen: "When twice the same-build floor reaches 1 % of the frame, the cell reads 'not-repeatable': neither pass nor fail, listed on the sheet as unmeasured, with a row to build a rig that makes the page repeat. No cell can then pass under a band wider than 1 % of the frame."
- RR-3 asked how the probe should treat B5 on main's build, the FFT ocean's off-gate parity, which read 98.4654 FAIL in the third leg from a black capture taken before the ocean's pipelines were ready and reads 0 (PASS) with a wait for them. Chosen: "The probe waits for the pipelines. A black capture of a page that shows the globe refuses the run with exit 3 (capture-black): not scored, must be run again, never a pass. A black frame of the isolated ocean is still scored as the red it is."
- RR-4 asked what the verdict of L4 on the water build, the dive lamp at 30 m (WebGPU), should read, when 'lamp-stable' read 11.395 FAIL under a camera pan because the metric measured the seabed, not the lamp, and with the seabed eye-locked the lamp's contribution is flat (23.994, range 0.0003). Chosen: "The verdict reads NOT RUN when the lamp-off floor itself moves more than its bound, or the lamp is not drawn. It names the missing piece (a seabed of uniform albedo) as a row and carries the flat eye-locked reading as a reading, not a pass. Both lamp pairs read NOT RUN on the water build until that floor exists."
- RR-5 asked how PF-4 (GPU memory) on the FFT ocean page, rows B1 and L14, should be judged, when the page holds about 22.5 MB more GPU memory than main against a floor of 40,000 B that also lies under the cell's own same-build spread (up to 86,660 B). Chosen: "Register 22,579,072 B (with its formula) as the ocean's allocation, so the cell measures growth beyond it, and set the floor to the measured same-build spread, 86,660 B, no larger. Two banked residuals (+61,900 and +82,820 B) then read within - that is the de-score - and +123,800 B stays over until the terrain tile set is pinned. The commit message and the feature inventory state the cost."

The source's last section, "What the ruling does NOT cover", copied: It covers these five readings and, for RR-2, the ceiling for every identity cell. It does not cover any other measured red: the L5 region red, the twin group's new red on main's banked frames and every other row keep the reading the sittings measured. A later change that makes any measured red read differently needs its own request.

## Maintainer rulings of 2026-11-14 and 2026-11-15 (R-2026-11-14-M4, R-2026-11-15-M1 … -M3)

Copied word for word from the seat's record `SEAT_RECORD_2026-11-13.md` under
`cesium-webgpu-worker-archive/lanes-2026-11-13/` (lines 379-380, 431-439, 527-529 and 626-627), where the ids were the
seat's proposals; this record enters them. Each `###` heading is this record's; the text under it is the source's, its
list items kept as the source writes them and nothing changed. The source keeps the maintainer's words in quotation marks and the
seat's reading after them; for `R-2026-11-15-M1` the source quotes the maintainer's two questions and the words "Lets
implement all of these:", and gives the eight proposals they adopt in the seat's summary ("with the eight quoted
back"), followed by what the seat implemented. Paths of the form `x/...` in the text are under
`cesium-webgpu-worker-archive/lanes-2026-11-13/` or the seat's git-ignored `_lane-out/seat/`.

### R-2026-11-14-M4 (maintainer, 2026-11-14 about 23:56 EST, quoted): temp files, the seat's tooling beside the code, retiring a reviewed clone

- **MAINTAINER RULING, Sat 2026-11-14 about 23:56 (proposed id R-2026-11-14-M4), in answer to the seat's three questions of 23:5x (does a temp cleaner run on this machine; may the landing kit and the slot tool move into the repository as tracked tools; the retirement of the nargil clone and the reach of RR-1), verbatim:** "1. Yes I have started too because you, Codex, and AGY leave too many files just chilling in temp for days. If it needs to last a long time why do you use the temp folder?" "2. Doesn't need to be tracked, maybe it should actually be co-located and git ignored?" "3. If you've reviewed it and made sure it was clean of anything that needed harvested then retire it"
  Seat reading: (1) The cleanup of 23:25 was the maintainer's own cleaner, started because the three LLM systems leave files in temp for days. Standing: nothing that has to last lives in the temp directory, and what a lane or the seat puts there is removed when its step is done. (2) The seat's tooling moves beside the code into a folder git ignores; it is not tracked. Done at 00:02 (below). (3) The retirement of `cesium-lane-nargil-20261114` is ratified: it had been rechecked three times and every lane file, its patch and its loose blobs were banked and verified before it went. The seat reads the sentence as the condition for retiring a finished clone from now on: reviewed, and everything that needs harvesting banked and verified; it tells the maintainer that this is how it reads it, so that a narrower meaning can be said. RR-1's reach was not answered: the chosen option's own words stand ("WebGPU gets the rule WebGL already has"), and only I1 is affected today.

### R-2026-11-15-M1 (maintainer, 2026-11-15 about 11:25 and 11:50 EST, quoted): the lean loop

- **MAINTAINER RULING, Sun 2026-11-15 about 11:25 and 11:50 EST (proposed id R-2026-11-15-M1), verbatim.** First: "Hey Fable, our usage reset. Before we get back to work quick. Our three tiered orchestration, is it the most optimal way for us to work right now? Are we spending too much on context for each worker? are we reusing workers?" and "How could we tweak our orchestration to both produce better results but also burn less tokens?" The seat answered with measurements (the last five runs: 14 agents, about 4.6 million subagent tokens as the harness reports them, about 330k each; about 140 KB of lane history, 26 to 37 KB of skills and 20 KB of `CLAUDE.md` read by each agent before any code, and two 150 KB files for anyone on the ocean code; no agent ever reused; ten rounds on the water engine batch; 52 hand-written mutant drivers in two lanes in one night) and eight proposals. Then: "Lets implement all of these:" with the eight quoted back: keep agents alive within a lane (the owner continues across rounds, the reviewer who refuted confirms its own findings, a fresh reviewer only for the final sign-off); close the whole class per finding (a table-driven spec over every case, the reviewer's mutants added, and for engine work the reviewer writes the acceptance cases before the owner starts); one shared mutant-runner tool; a lane capsule of 150 lines or less, and briefs that name the skill sections that apply; short fixed-form reports; serial, not side by side, when a review can move the base; right-sized model and effort (Opus at top effort for engine owners and reviewers only); split the two 150 KB files. And: "Then Antigravity has something new called swarm, what is this? Would this work well in our orchestration?"
- **Implemented by the seat, 11:55 to 12:10** (the seat's own hands, by the maintainer's direction; no engine or spec code):
    - **Continuing an agent is verified.** A probe agent started with the Agent tool was continued with a message and answered from its first turn's context. Measured: 41,051 subagent tokens for a cold agent that reads nothing and answers one word; 333 more for the continuation. Workflow agents are not addressable afterwards, so lane agents are now started with the Agent tool; their ids are in `_lane-out/seat/AGENTS.md`.
    - **`_lane-out/seat/tools/mutants.mjs`**, the one mutant runner (a lane's JSON list in; a baseline, then per mutant one edit, each spec alone, restore by sha256, a lock and a journal; a table out). First run 12:02 to 12:03 in the water lane (`_lane-out/mutants-globe-walk.json`): in 56 seconds it reproduced passes 8 and 10a: Y1, Y4, Y2, W5 killed as expected, E1 killed but not on the pin, **E2 SURVIVED**; every file restored equal.
    - **`_lane-out/seat/templates/`**: `RULES_LANE.md` (41 lines: the rules every lane agent reads once), `CAPSULE.md` (the form), `REPORT_OWNER.md` (at most 80 lines), `REPORT_REVIEW.md` (at most 120 lines).
    - **Capsules**: `cesium-lane-vingilot-20261106/_lane-out/CAPSULE.md` (104 lines) and `cesium-lane-littledelf-20261114/_lane-out/CAPSULE.md` (80 lines). A new agent now reads about 200 lines (rules, capsule, brief) instead of about 140 KB of history.
    - **Dispatched 12:08, serially per lane, one owner each, both Sonnet at high effort and continuable:** Khand (water round 4h: the real-`Globe` pin over its class; `BRIEF_WATER-AB-R4H.md`, 41 lines) and Silverlode (tools 17a round 2: both findings and three small rows; `BRIEF_TOOLS-17A-R2.md`, 57 lines). After each: the seat runs the gates and the mutant list, cuts, and ONE fresh Opus reviewer signs off (water: rounds 4g and 4h together).
    - **Point 8 is scheduled, not done:** the ocean spec (3,993 lines) is split in its own lane right after `water-ab` lands; the renderer (3,292 lines) after B3, whose patch also touches it. Splitting either now would rewrite files that are under review.
    - **Owed to a records batch:** the tracked rules that describe dispatch (`ORCHESTRATION_HANDBOOK.md`, the handoff document's section 8, the worker-rules and seat-duties skills) still describe the old loop; they get the lean loop with the ruling's entry, together with R-2026-11-14-M4.

### R-2026-11-15-M2 (maintainer, 2026-11-15 about 15:55 EST, quoted, in a dialog): build the frame-sequence probe piece before the water patches land

- **MAINTAINER RULING, Sun 2026-11-15, asked 14:29 and answered about 15:55 EST in a dialog (proposed id R-2026-11-15-M2).** The seat's question, verbatim: "The water engine patch is now signed off by its reviewer, but five of the Edge checks I ruled for it cannot be run yet: they need a probe-kit piece that flips a setting mid-run and captures every frame (across an enhanced-ocean flip, under the terrain debug views, on a translucent globe, and with the inspector's wireframe), and the kit has no such piece. The steady-state Edge checks (including the 40 m seabed column that failed before the fix) can run today, and the frame-by-frame behaviour is pinned in Node tests through the real render loop. The piece costs the same whether it is built before or after landing (about 2-3 hours and roughly 1M tokens). How should the water patches land?" Options: "Build the piece first (Recommended)" and "Land on steady-state checks". **Answer: "Build the piece first (Recommended)".**
    - The dialog held the seat for 85 minutes while the kit gates and round 6 waited, and every agent's cache lapsed. A question of this kind goes into the status message with the strict path as the default, or is asked when nothing is pending.
    - Also asked by the maintainer at 14:27 and answered in the same turn: what compacting a conversation keeps and when to clear instead (compact while a lane is in flight; clear at a park point when the state memory and the record are current).

### R-2026-11-15-M3 (maintainer, 2026-11-15 about 21:27 EST, quoted): B3's Edge leg

- **MAINTAINER RULING, Sun 2026-11-15 about 21:27 EST (proposed id R-2026-11-15-M3), verbatim:** "For B3 lets do option 1" and "Give me the other decisions that need made along with good options and the recommendation". Together with the words of about 20:13 ("Okay, but why Monday evening landing? We can finish up water tonight and land B3 tonight as well").
  Seat reading: B3's Edge leg is the thirteen cloud cells that exist, run on both builds, plus three new cells (teardown with no validation errors; the first cloud frame on a cold page; the experimental spatial proxy on); the other five missing pieces (two contexts on one pooled device, a View destroy, the cold-start stall of repair B-1, the long task of repair B-2, typed materials and previews on) stay owed in the row `NEW-B3-EDGE-CELLS-OWED` of B3's patch. S-1113-34 item 7 is amended to that. The wish to land both batches tonight lifts neither the quiet hours nor the proof bar. Written into the B3 capsule and the standing-directions memory.

## Maintainer rulings of 2026-11-16 and 2026-11-17 (R-2026-11-16-M1 … -M3, R-2026-11-17-M1 … -M5)

Copied word for word from the seat's decisions files `MAINTAINER_DECISIONS_2026-11-16.md` and
`MAINTAINER_DECISIONS_2026-11-17.md` under `cesium-webgpu-worker-archive/lanes-2026-11-13/`, where the ids were the
seat's proposals; this record enters them. Each `###` heading is this record's; the text under it is the source's, its
headings moved down to `####` and nothing else changed. The 2026-11-16 rulings were answers chosen in question dialogs:
each table row gives the question as shown, the options and the answer word for word. The full text of dialog 1
(`R-2026-11-16-M1`) is `lanes/cesium-lane-belegost-20261114/MAINTAINER_RULING_WATER-2026-11-16.md` in the same folder
(the source's own pointer names that clone's `_lane-out/`); the seat's reading of dialogs 1 to 5 is the section "What the
seat takes from them" under `R-2026-11-16-M2`.

### R-2026-11-16-M1 (maintainer, 2026-11-16 about 00:58 EST, chosen in a question dialog): the water landing

The maintainer asked (about 00:08): "Prompt me with all the decisions that need to be made, only good options, and give
a recommendation". Seventeen questions followed in five dialogs. Each row: the question as shown (shortened only where
marked), the options by label, and the answer word for word. Proposed ids: **R-2026-11-16-M1** for dialog 1 (the water
landing; its full text is in `cesium-lane-belegost-20261114/_lane-out/MAINTAINER_RULING_WATER-2026-11-16.md`) and
**R-2026-11-16-M2** for dialogs 2 to 5. The ids are the seat's proposals until a records round enters them in a tracked
rulings file.

#### Dialog 1 (answered about 00:58): the water landing

| # | question (short) | options | answer |
| --- | --- | --- | --- |
| 1 | How the three ready water patches land, with the debug-view fix refuted and six pages of its leg red on the landing bytes | "Land three tonight (Recommended)" / "Keep all four together" | **"Land three tonight (Recommended)"**: as soon as the sitting is complete with no unexpected red and the kit's reviewer has signed; the six pages stay red with a tracked row that closes when the fix lands |
| 2 | RR-6, the FFT ocean's memory budget after the third full-frame texture | "Register three, add a row (Recommended)" / "Register three only" | **"Register three, add a row (Recommended)"**: 26.3 MB at 1280 x 720, floor unchanged, only if the census attributes the whole difference to that one texture; a row to try folding it into the depth snapshot |
| 3 | If the chains cannot all finish before 07:00 | "Stop at 06:55 (Recommended)" / "Lift for these chains" | **"Stop at 06:55 (Recommended)"**: quiet hours are not lifted |
| 4 | The Edge checks of the debug-view fix when it lands later | "Its own leg (Recommended)" / "The whole sheet again" | **"Its own leg (Recommended)"**: the debug-view leg on both paths, the identity cells on both renderers, the Karma row with its two suites |

### R-2026-11-16-M2 (maintainer, 2026-11-16 about 01:01 to 01:06 EST, chosen in question dialogs): the batch, how the seat works, the ion token, the post-process wave

#### Dialog 2 (answered about 01:01): the batch

| # | question | options | answer |
| --- | --- | --- | --- |
| 5 | "Cold start: the new frame-by-frame kit cannot capture the first ~50 frames (about 4 seconds) of a cold page load; it starts watching inside the shader-compile window. The flip and new-key pages do watch a full window from the change itself. How should that gap be handled?" | "Tracked row (Recommended)" / "Row now, build it next" | **"Tracked row (Recommended)"** |
| 6 | "Wireframe overlay over the new FFT ocean: after tonight's repair, with the Inspector's wireframe overlay on, the ocean near the camera shows as plain ocean, with no wireframe mesh and no seabed through it. ... Is that acceptable for this batch?" | "Accept, tracked row (Recommended)" / "Accept, fix as next lane" | **"Accept, tracked row (Recommended)"** |
| 7 | "Codex's default-path weather changes (packer geometry, concurrent fetches), found in Saturday's audit, are not part of the reviewed B3 cloud batch. Where do they go?" | "Own lane later (Recommended)" / "Fold into B3" | **"Own lane later (Recommended)"**: their own lane after B3 lands, with their own review and Edge cell |
| 8 | "Reach of the identity-band rule you granted Saturday (RR-1, 'WebGPU gets the rule WebGL already has': the pixel band is twice the same-build repeat floor instead of 0). It was asked for cell I1; the kit implements it for every WebGPU identity cell. Which reach do you mean?" | "Every WebGPU cell (Recommended)" / "Cell I1 only" | **"Every WebGPU cell (Recommended)"** |

#### Dialog 3 (answered about 01:03): how the seat works

| # | question | options | answer |
| --- | --- | --- | --- |
| 9 | "Ultracode (multi-agent workflows): how should I use it from here on?" | "As run now (Recommended)" / "Fully on" / "Off unless asked" | **"As run now (Recommended)"**: lane owners and reviewers are continued agents; workflows only for independent one-shot fan-outs |
| 10 | "Retiring or reusing a finished lane clone (your Saturday answer: 'If you've reviewed it and made sure it was clean of anything that needed harvested then retire it'). Is that a standing condition or a one-time approval? Either way it never covers Codex's clone, the Gemini clones or anything in flight." | "Standing condition (Recommended)" / "Ask per clone" | **"Standing condition (Recommended)"**: once a clone's code and rows are on main and its lane files and evidence are banked and verified, the seat may retire or reuse it and report afterwards, from a positive list, never recursively through a link |
| 11 | "The Gemini-stack clones (the Gemini family and gemini-base) hold the water waves that have not landed yet. What happens to them now?" | "Leave until waves land (Recommended)" / "Bank and retire now" | **"Leave until waves land (Recommended)"** |
| 12 | "Node version: CI runs Node 22 ..., this machine runs Node 26, and package.json promises '>=22'. ... What should CI do?" | "Pin CI to 22.x (Recommended)" / "CI matrix: 22 and 26" | **"Pin CI to 22.x (Recommended)"**: one explicit 22.x at or above 22.13 for the guard and test jobs, and the context-spine test added to the guards job, in one small batch |

#### Dialog 4 (answered about 01:05): the ion token and the fableflight plan

| # | question | options | answer |
| --- | --- | --- | --- |
| 13 | "Cesium ion token for local probes: the build's default token answers HTTP 401, so every Edge row that streams real terrain or imagery reads NOT RUN ... How should those rows get coverage?" | "Local probe token (Recommended)" / "Offline rigs only" | **the maintainer's own words: "We can get the latest ion token from upstream"** (neither listed option). The seat's reading: refresh the build's default ion token from upstream CesiumGS (its `Ion.js` default), as its own small batch; no private token on this machine |
| 14 | "fableflight side quest: Google's Map Tiles terms on altering imagery decide whether two candidates (relit photogrammetry, and water drawn through photogrammetry) may be built at all. How do we settle the terms question?" | "I fetch the clauses (Recommended)" / "You read them yourself" / "Drop both candidates" | **"I fetch the clauses (Recommended)"**: nothing in that wave starts before the maintainer's decision |
| 15 | "fableflight side quest: city skyglow (light pollution brightening the night sky near cities). The star field's own text currently rules light pollution out of scope. Should the plan include it?" | "Keep out for now (Recommended)" / "Rule it in scope" | **"Rule it in scope"** (not the seat's recommendation): one lane of the lighting wave, and the star field's text that rules it out is changed |
| 16 | "fableflight side quest: AgX tonemapping. Adding it as a selectable tonemapper is a small public API difference from upstream CesiumJS. How should it be exposed?" | "Opt-in public value (Recommended)" / "Experimental only" / "Do not add it" | **"Opt-in public value (Recommended)"**: default unchanged, both renderers |

#### Dialog 5 (answered about 01:06): fableflight's first wave

| # | question | options | answer |
| --- | --- | --- | --- |
| 17 | "Last one. fableflight side quest: when and how wide should its first wave (the post-process chain: a TAA probe cell, TAA resolve, sharpening, AgX, a shader sweep, an ambient-occlusion radius) start? ..." | "First two lanes (Recommended)" / "Whole post-process wave" / "Not yet" | **"Whole post-process wave"** (not the seat's recommendation): all six lanes of the first wave start after tonight's landings |

#### What the seat takes from them

- The landing: `water-k`, `water-ab`, then the kit, tonight if the sitting is complete with no unexpected red and the
  kit is signed before the chains run out of window at 06:55; `karma-pin` after them if the window allows; the rest
  Monday after 19:00. `water-dbg` lands on its own leg when signed.
- Rows to write (the rows batch): the six red pages of the debug-view leg (closes with `water-dbg`); the third texture
  folded into the depth snapshot; the cold start's unobserved head; the wireframe overlay drawn on top of the ocean.
- Lanes to open after tonight: fableflight wave 1, all six lanes (file overlap with B5, B6 and the Gemini waves checked
  first); the CI Node pin with the context-spine test; the default ion token refreshed from upstream; Codex's weather
  changes after B3; city skyglow in the lighting wave; AgX as an opt-in public tonemapper value.
- The seat fetches Google's Map Tiles clauses on altering imagery and puts them to the maintainer.
- RR-1 reaches every WebGPU identity cell; the clone rule is a standing condition; the Gemini clones stay untouched.

### R-2026-11-16-M3 (maintainer, 2026-11-16 about 20:57 EST, chosen and typed in a question dialog): B3's performance lines; a performance round

#### The maintainer's rulings of Mon 2026-11-16, about 20:57 EST (one dialog, two questions; recorded by the seat, Gandalf)

Proposed id: **R-2026-11-16-M3**. The maintainer asked at 20:55 "Did we get B3 landed?"; the seat answered no and put the
two rulings that held it (`cesium-lane-dorcuarthol-20261114/_lane-out/RULING_REQUEST_B3-PERF.md`, RR-10 and RR-11) in a dialog.
Each row: the question as shown, the options by label, the answer word for word.

| # | question | options | answer |
| --- | --- | --- | --- |
| RR-10 | "RR-10: B3's browser leg read three performance lines 'over', and an independent check traced none of them to B3 (WebGL globe startup: main itself exceeds the 2,500 ms ceiling in 2 of 5 runs; one page's compile total: 50.0 s on main vs 48.8 s with B3 once everything has finished; one page's startup: +199 ms before the viewer exists, on one run, siblings -6% to +2%). What do you rule?" | "Accept, land (Recommended)" / "Hold B3" / "Land with lines red" | **"Accept, land, then queue a performance improvement round to fix the issues, maintain visual quality, improve render performance, and reduce shader compile time. Remember we have options to use WASM, WebGPU Shaders, WebGPU Compute, or web workers to help us out with the performance improvements. Shaders can also be loaded async in stages to improve quality while already running."** (the maintainer's own text, typed in place of an option) |
| RR-11 | "RR-11: The cold cloud page's startup could not be measured (the kit's contention guard counts the probe's own browser, so it rejected every run on both builds). Raw readings, three alternating pairs, first cloud frame after clouds on: main 3,548 / 3,616 / 3,563 ms; B3 3,470 / 3,806 / 3,940 ms (median +243 ms, the direction B3 intends; size not established). What do you rule?" | "Accept up to 700 ms (Recommended)" / "Hold B3" | **"Accept up to 700 ms (Recommended)"** |

#### What the seat takes from them

- **`b3` lands** (chain 3 started 20:59), then `b3-kit`, then the debug-view patch on its own leg.
- **The three `over` lines are accepted as not caused by B3**; the rows the recommendation named are filed (the WebGL
  startup ceiling has no headroom above main on this machine; the compile line must compare settled totals; a startup
  line needs interleaved repeats before it judges).
- **B3's later first cloud frame on a cold page is accepted up to 700 ms.** Rows: start the noise bake at the scene's
  creation; repair the contention guard and then measure the cold page (and the other lines the guard turned down)
  properly. A measurement over 700 ms goes back to the maintainer.
- **A performance improvement round is queued, by the maintainer's own words:** fix the issues, maintain visual
  quality, improve render performance, reduce shader compile time; the means named: WASM, WebGPU shaders, WebGPU compute,
  web workers; shaders loaded asynchronously in stages so that quality improves while the scene already runs. The seat
  scopes it (a preflight first: where the startup and compile time goes, and an instrument that can measure it) and
  brings the plan back before lanes open.

### R-2026-11-17-M1 (maintainer, 2026-11-17 about 01:36 EST, quoted): the performance round is run by the seat itself

At about 01:35 the seat put its plan for the performance improvement round before the maintainer
(`perf-round/PLAN_PERF_ROUND_2026-11-17.md`: an instrument wave of three kit lanes, a measuring leg, engine lanes, staged
visuals, frame time; three questions). The maintainer's answer, at about 01:36, in their own words:

> Fable I want you to run the performance round directly and make the performance fixes directly as well

**The seat's reading (the seat's words, not the maintainer's):** the seat itself builds the measuring pieces, runs the
measurements and writes the engine fixes, instead of dispatching kit lanes and engine lanes to other agents. It works in
a clone of its own, so that main stays clean for the landings. The answer starts the round (question 1). It does not
speak to the proof bar or the landing gates: they stand (a separate reviewer reads what the seat writes; every landing
goes through the same gates and its own browser leg). Questions 2 and 3 of the plan are not answered: the seat measures
both the development and the release bundle, and brings captures before any staged visual becomes a default.

### R-2026-11-17-M2 (maintainer, 2026-11-17 answered by 01:47 EST, in a dialog, quoted): the debug-view fix and the two WebGL cells that read `not-repeatable`

Asked by the seat in a dialog at about 01:37 and answered by 01:47, because the maintainer was present and the seat had registered (S-1113-123)
that this outcome needs their word:

> The debug-view fix (water-dbg) passed its browser leg on WebGPU (0 px, no FAIL). On WebGL, two identity cells (E-D,
> E-D-HDR) read 'not-repeatable' on BOTH arms: the default view shows two render states that do not depend on the build
> (frames of the two arms are byte-identical within each state, and the fix changes no line WebGL runs). A quiet
> re-measure is queued. If it reads 'not-repeatable' again, how should water-dbg proceed?

Options offered: "Land on the frame evidence (Recommended)": land water-dbg tonight if everything else holds; file a row
for the second WebGL render state on main (it may date from the cloud batch: 3 of 25 frames with it, 0 of about 25
without) and trace it as the first item of the seat's performance round. "Hold water-dbg". "Hold water-dbg and the push".

The maintainer's answer: **"Land on the frame evidence (Recommended)"**.

**What it covers:** the landing of `water-dbg` if hold D3w reads `not-repeatable` again on the two WebGL cells, every
other condition of the landing holding. **What it does not cover:** a cross-arm change outside the band (a measured red);
any other patch; the cause of the second render state, which is owed as the first item of the performance round, with a
row on main.

### R-2026-11-17-M3 (maintainer, 2026-11-17 about 01:52 EST, quoted): the scope and the order of the performance round

Sent by the maintainer at about 01:52 while the seat was setting the round up, in their own words:

> Lets work on both WebGL and WebGPU performance, with Clouds & Water being the newest tech lets start with those features but if any obvious other performance improvements become clear lets make those too

**The seat's reading (the seat's words):** both renderers are in scope; the first measurements and the first fixes are on
the cloud and the water features (startup, compile and frame time of their pages); an improvement elsewhere that the
measurements make obvious is made too, without a new ruling. It changes the order of the seat's plan, not its proof
bar: every fix still shows its gain by a probe reading and keeps the settled frame.

### R-2026-11-17-M4 (maintainer, 2026-11-17 about 11:27 EST, quoted): a queue of further performance work, performance bugs and easy visual fixes

Sent by the maintainer at about 11:27, while the second cut of the round's first patch was in its gate run, in their own
words:

> Are there other obvious performance improvements across the code base we should be looking at? Are there known bugs that effect performance? Are the obvious visual issues that we could easily fix with clouds, water, or other features? We can queue this up as part of our current work to do while we continue to land tech from AGY & Codex and our other performance improve + additional work
>
> Work on this after we get out current performance fixes into a good spot that we can continue

**The seat's reading (the seat's words):** three ranked lists, each item with its evidence and a size, for the maintainer
to pick from, worked beside the landings and the performance round; after the current patch is cut, frozen and with its
reviewer and its browser leg. No rule changes. Done 11:59: `survey-1117/LISTS_2026-11-17.md` (record S-1113-157, -158).

### R-2026-11-17-M5 (maintainer, 2026-11-17 about 12:25 EST, quoted): two decisions on that queue

The seat put the lists to the maintainer at 12:00 with two questions: whether cloud quality `auto` should follow frame
time rather than altitude (the seat's recommendation: yes; changing only the altitude rule is the small version), and
whether a lane for the small fixes should be dispatched and to which agent. The maintainer, at about 12:25, in their own
words:

> Recommend for cloud auto, for the quick fixes you can decide what fits the task

**The seat's reading (the seat's words):** (1) cloud `auto`: the recommended option, that is, `auto` follows frame time
and not altitude alone. It is built as a patch of the performance round, the seat's own work, with its gain shown by a
probe reading and captures of every tier brought before a default changes what a user sees. (2) The small fixes: the
seat chooses the agent and the shape of the lane. Neither answer changes a rule: the proof bar, the quiet hours and the
landing gates stand.

## Maintainer rulings of 2026-11-26 to 2026-11-29 (R-2026-11-26-M1 … R-2026-11-29-M9)

Copied word for word from the seat's decisions file `MAINTAINER_DECISIONS_2026-11-26.md` under
`cesium-webgpu-worker-archive/lanes-2026-11-13/` (lines 6-492), where the ids were the seat's proposals; this record
enters them. Each `###` heading is this record's (the source's heading with "(proposed id)" dropped); the text under
it is the source's, unchanged: what the seat had asked, the maintainer's words, then the seat's reading. Paths of the
form `x/...` in the text are under that folder or the seat's git-ignored `_lane-out/seat/`.

### R-2026-11-26-M1 (maintainer, 2026-11-26 about 23:25 EST, quoted): land Codex's work first; the default of the new cloud variant

At about 19:20 the seat (then Opus 5.5) reported the four read-only reviews and put four decisions before the
maintainer: (1) "Is Codex's new cloud variant allowed to be on by default? That is the expectation change in `astra`.";
(2) "Should Antigravity freeze at Wave 10 and hand over per-wave patches? I recommend yes."; (3) "The SSR water probe
ruling Antigravity asks for (the measured value is 0.245 % against a provisional 1.0 % bound)."; (4) "Still open from
before: the push, `.comment-archive/`, and splat memory." The maintainer's answer, at about 23:25, in their own words:

> Hey Fable, lets pick up landing this work. Antigravity is still going so lets land the codex work first. It is okay
> for clouds to be on by default if they pass your review for performance and realistic quality in orbit, in flight,
> and on the ground. If they don't meet those quality standard then off by default.
>
> Wait on 2 & 3, also explain 4 better

**The seat's reading (the seat's words, not the maintainer's).**

- Order: Codex's work lands before Antigravity's: first the `astra` delta (31 paths on the tip), then the remainder
  of the `irilde` stack, unit by unit.
- The default: the seat reviews, in a browser, performance and realism at three camera heights (orbit, flight,
  ground). What passes may be on by default; what does not pass is off by default. The seat applies this to the thing
  it asked about, the new march variant `CLOUD_SINGLE_DECK_FULL` (it engages only when a scene has turned the
  volumetric clouds on, on the full-resolution tier, with one deck and no weather map).
- A correction the seat owes the maintainer: its question said "every default viewer" compiles the new pipeline. That
  was wrong. Volumetric clouds are off in a default viewer (`CloudVolumetrics.js:56`, `enabled ?? false`); the variant
  is the default only for a scene that enables them. Whether the clouds THEMSELVES become on in a default viewer is a
  larger change of default; the same review measures what that decision needs, and the seat brings the result back
  rather than flipping `enabled` on a sentence that answered a mis-stated question.
- Decisions 2 and 3 (Antigravity's freeze and per-wave patches; the `SSR-WATER-PROVISIONAL-BAND` ruling) WAIT.
- Decision 4 is to be explained again in plainer terms: the push, `.comment-archive/`, the splat memory count.
- Quiet hours, the proof bar and the account rule are not changed by any of this.

### R-2026-11-26-M2 (maintainer, 2026-11-26 about 23:44 EST, quoted): review, audit, fix and improve before landing

At about 23:44, while the seat's browser review of Codex's `astra` delta was measuring, the maintainer wrote, in their own words:

> Review audit fix and improve the tech before it lands

**The seat's reading (the seat's words, not the maintainer's).** Codex's work is not carried through as it came. Each piece is audited by a reviewer that runs it (specs, gates, mutants), what is wrong is repaired by an owner in the seat's lane clone, and what can be made better inside the piece's own purpose is made better, each improvement measured; then a fresh sign-off and the landing. It applies to `astra` and to every unit of the `irilde` remainder. The proof bar, quiet hours and the account rule are unchanged; a larger idea that the audit turns up becomes a row or a lane of its own, not a silent widening of the patch.

### R-2026-11-27-M1 (maintainer, 2026-11-27 about 15:50 EST, quoted): quiet time, the account, two decisions asked for

On Friday 2026-11-27 at about 15:50 the maintainer wrote, in their own words:

> okay we have some quiet time with nothing else running.
> You can switch the account
> Give me the comment-archive decision with the recommendation, pros and cons
> Give me the splat memory count decision with the recommendation, pros and cons

**The seat's reading (the seat's words, not the maintainer's).** The machine is free for the cost measurements that
needed it. The seat may switch the gh account to the origin owner: one switch, on these words, done at about 15:52
(the check reads MATCH); it is not a standing permission to switch again. Quiet hours are unchanged, so the push goes
with the landing after 19:00. The two decisions were set out with options, pros and cons.

### R-2026-11-27-M2 (maintainer, 2026-11-27 about 16:05 EST, quoted): the two decisions answered

At about 16:05 the maintainer wrote, in their own words:

> 1. A - but... does this actually need landed after it is updated? Shouldn't we be improving our comments to meet the upstream standards?
> 2. A
>
> okay the machine should be quieter now

**The seat's reading (the seat's words, not the maintainer's).**

- Decision 2, the splat memory count: A, count it. The parked repair lands as its own small lane after `astra`, and
  upstream's test that pins 0 is changed under this ruling.
- Decision 1, `.comment-archive/`: A was chosen together with a doubt about landing it at all. The seat answered that
  it does not need to land (the ledger is a receipt for comment work that already landed) and now recommends moving
  the whole folder to the archive folder beside the repo, with nothing landed. The seat tried that move; the session's
  permission check refused it and the seat did not work around it. The folder is untouched and stays protected until
  the maintainer says to move it or moves it themselves.
- The comments themselves: the standard and its guard are in force; the guard's whole-tree scan of 16:55 finds 176
  markers left in 82 files (from 6,450 in 556), none on the enforced paths. The seat queues that tail as a small lane
  after Codex's landings.

### R-2026-11-28-M1 (maintainer, 2026-11-28 about 01:55 to 02:20 EST, quoted): run the timing work now

The maintainer's words, in order, verbatim:

1. (about 01:55) "I see 0 agents running are we just waiting on me?"
2. (about 02:03) "The machine was doing absolutely nothing for the past 6 hours.... I just started antigravity to do more
   work, it shouldn't eat a ton of performance so please run anything that needs quiet time ASAP"
3. (about 02:19) "Just run it now...."

The seat's reading (not the maintainer's words): the timing sitting that waited behind a 10 % quiet gate is to run at
once, with the other assistant working on the machine. Done under amendment 1 of the sitting's sheet (the 35 % gate;
every pair labelled from the logs; read-out rules written before the run): seat record S-1113-189 and S-1113-190. The
seat did not read these words as a ruling on what under-load readings may support: that question was put to the
maintainer on Sat 03:05 and is open.

### R-2026-11-28-M2 (maintainer, 2026-11-28 about 07:17 EST, quoted): move the comment archive; the other programs retire their own clones

The maintainer's words, verbatim:

"\"move it\" for .comment-archive
Then for the codex and antigravity clones, just tell me the names of the clones and I will have codex and antigravity do these themselves"

Done by the seat at 07:19: `F:/Dev/GH/cesium-webgpu/.comment-archive` moved whole to
`F:/Dev/GH/cesium-webgpu-worker-archive/comment-archive-c16-2026-10` (104 files, 2,907,091 bytes; an md5 manifest
taken before the move equals the one taken after, file by file; the manifest is kept beside the folder as
`comment-archive-c16-2026-10.manifest.md5.txt`). The `eslint.config.js` ignore entry for the folder is now stale and
is dropped in a later landing.

The seat's reading (not the maintainer's words): the seat names the clones that belong to Codex and to Antigravity
and says for each whether its work is on main; it retires none of them. Named to the maintainer at 07:25: Codex's
`cesium-astra-20261120` (its 31 changed paths are the change landed as Batch 1698: may be retired) and
`cesium-lane-irilde-20261104` (121 files of its work are not on main: keep); Antigravity's
`cesium-lane-eldacar-20261122` (live, nothing of it on main: keep). The seat's own finished lane clones stay the
seat's to retire under the standing condition.

### R-2026-11-28-M3 (maintainer, 2026-11-28 about 07:45 and 07:55 EST, quoted): Antigravity hands over after Wave 15; the 1 % floor stays

At about 07:45 the maintainer asked, in their own words: "So what are the antigravity decisions that need to be
made?" The seat restated the two decisions of 2026-11-26 as they stand today: (2) should Antigravity stop adding
waves and hand over per-wave patches (the seat recommended a freeze at its last certified wave; its clone had grown
from 790 changed files at Wave 10 to 860, with Wave 14 and 15 files present); (3) the water reflection probe ruling
(`SSR-WATER-PROVISIONAL-BAND`: 0.245 % measured against a provisional floor of 1.0 %; Antigravity's own packet now says
Wave 13 repaired the shader and the probe reads 3.97 % with the floor unchanged; the seat recommended no ruling and
the floor kept). The maintainer's answer, at about 07:55, verbatim:

"Antigravity is almost done with Wave 15 of water improvements then we can hand over. I will update you when it is ready.
Then yes 1% is fine"

The seat's reading (not the maintainer's words): Antigravity finishes its Wave 15 and then hands over; the maintainer
says when. The seat starts no Antigravity lane before that word and asks, at the handover, for one patch per wave
with each wave's packet. The floor of the water reflection probe stays 1.0 %: nothing is relaxed, and the claimed
repair is verified when its wave is reviewed. Codex's `irilde` remainder still lands before Antigravity's work.

### R-2026-11-28-M4 (maintainer, 2026-11-28 13:50 EST, quoted): `perf-1` lands on the under-load readings

The seat had asked since Sat 03:05 whether the timing readings of `perf-1`'s part B, all taken behind the 35 % gate
and all labelled READ UNDER LOAD (26 of 26 pairs; every readable line agrees by two to three times its threshold; E4
NOT RUN), are enough to land the patch, and recommended yes. The maintainer's answer, verbatim:

"Yes land it
AGY is likely done, when was the last update to the branch?"

The seat's reading (not the maintainer's words): the under-load readings are accepted as the timing evidence of
`perf-1` and the patch lands; the commit message says that the readings were taken under load, against the patch's own
base, and that E4 did not run. The ruling covers this patch and its sheet (`EDGE_SHEET_PERF-1_S2.md`, sections 5 and
6); it is not a standing acceptance of under-load readings for other lanes. The second line is a question, not the
handover word of R-2026-11-28-M3: the seat answered it (the last write in Antigravity's clone was at 09:29 that
morning: the Wave 15 landing packet, an audit and the Wave 15 patches) and still starts no Antigravity lane until the
maintainer says the handover is ready.

### R-2026-11-28-M5 (maintainer, 2026-11-28 between 15:48 and 16:14 EST, quoted): Antigravity's handover is ready

The seat had reported that Antigravity's clone `cesium-lane-eldacar-20261122` was last written at 09:29 that morning
(a Wave 15 landing packet, a Wave 15 audit, the Wave 15 patches; an incremental patch for every wave from 5 to 15)
and that it would start nothing on Antigravity's work until the maintainer said the handover was ready
(R-2026-11-28-M3). The maintainer's answer, verbatim:

"Yup it is ready"

The seat's reading (not the maintainer's words): Antigravity has stopped at its Wave 15 and its work is handed over
for landing. The clone is no longer live; it stays Antigravity's (read only for the seat, and Antigravity's to
retire, R-2026-11-28-M2), so the seat first banks what the landing needs from it (the per-wave patches, packets,
audits and visual evidence) and takes every lane from those banked files, in clones of its own. The order of
R-2026-11-26-M2 binds every lane: "Review audit fix and improve the tech before it lands"; the water reflection
probe's floor stays 1.0 % (R-2026-11-28-M3) and the claimed repair is verified when its wave is reviewed. The handover
does not change the order between the two streams by itself: Codex's remainder continues, and the seat says which
lane runs when.

### R-2026-11-28-M6 (maintainer, 2026-11-28 between 17:31 and 17:39 EST, quoted): the seat rebases Antigravity's work and makes the repairs; ask questions directly

The seat had asked two questions about Antigravity's work: who brings it onto the current main (the seat's merge
lane, or Antigravity rebasing and handing over again), and which proof bar applies to about 180,000 lines (the full
bar everywhere, or the full bar only where default behaviour changes). The maintainer's answer, verbatim:

"Give me the questions more directly instead of vague questions. I get you want to know who rebases? Well that one is you Fable. Then if the second one is who needs to make the improvements to pass the proof bar? Then that is also you Fable

Are there other questions?"

The seat's reading (not the maintainer's words): (1) the seat rebases Antigravity's work onto main and owns the merged
tree; (2) the seat makes the repairs and improvements each batch needs to pass the proof bar; neither goes back to
Antigravity. (3) The proof-bar question itself was not understood as asked and is NOT answered: the standing ruling
R-2026-08-29-1 (the full bar for every engine change) therefore still binds every Antigravity landing until the
maintainer says otherwise. (4) A direction on form: a question to the maintainer is asked directly: one question, the
options named, what each costs, the seat's recommendation, and a word to answer with. The seat asked again in that
form at 17:39: A or B for the amount of checking per landing; whether Antigravity's new features land switched off by
default; whether Antigravity's work goes ahead of the rest of Codex's.

### R-2026-11-28-M7 (maintainer, 2026-11-28 between 18:32 and 18:33 EST, quoted): the three recommendations are taken; compare Antigravity's and Codex's work

The seat had asked three direct questions about landing Antigravity's work (about 180,000 lines), each with a
recommendation: (1) how much checking per landing: A, the full rule (spec, mutants, a separate reviewer and an Edge
run for every engine change) on all of it, about 30 to 60 landings and 40 to 90 million tokens, or B, the full rule
only where default behaviour changes, with code that only moves between files and features that are switched off by
default landing on the test suites plus a check that no pixel changes, about 12 to 15 landings and 10 to 20 million
tokens (recommended B); (2) Antigravity's new features land switched off by default until the seat has reviewed each
in the browser (recommended yes); (3) Antigravity's work goes ahead of the rest of Codex's (recommended yes). The
maintainer's answer, verbatim:

"Go with the recommendations on the questions. Compare antigravity's and codex's work for how to cleanly land both and if one has better approaches than the other. Most of antigravity's work should be water and most of codex's should be clouds"

The seat's reading (not the maintainer's words): (1) B: for Antigravity's work the full proof bar of R-2026-08-29-1
applies where a batch changes default behaviour; a batch that only moves code between files lands on export parity,
every gate and a zero-pixel identity check, and a new feature lands switched off by default on its specs, the gates
and the same identity check. This is a ruling about Antigravity's handed-over work; it does not change the bar for
other lanes. (2) Yes: every new Antigravity feature is off by default until the seat's own browser review passes for
it (the rule of R-2026-11-26-M2 for clouds, extended). (3) Yes: Antigravity's work lands ahead of the rest of Codex's
remainder. (4) A new task: compare the two bodies of work, for how to land both cleanly and for which has the better
approach where they overlap. The maintainer expects Antigravity's work to be mostly water and Codex's mostly clouds:
an expectation the comparison checks against the files, not a premise.

### R-2026-11-28-M8 (maintainer, 2026-11-28 between 18:38 and 18:43 EST, quoted): keep a post-landing improvement plan

The maintainer, verbatim:

"As we are landing everything can we keep track of any duplication or obvious deduplication, performance improvements, or streamlining we can do? Lets start working on a post landing plan for what we can improve"

The seat's reading (not the maintainer's words): while Antigravity's and Codex's work lands, the seat keeps a living
plan of what can be improved afterwards, in three kinds: duplication (and what could be shared), performance, and
streamlining. It started the plan the same hour: `_lane-out/seat/POST_LANDING_PLAN.md` (git-ignored; to enter the
repository as a `migration_doc` plan in a docs batch of its own). Every owner report and review report now carries a
section "Improvement candidates" (the seat's report forms; lane rule 14), which the seat moves into the plan after
each lane, with an evidence grade. Nothing in the plan blocks a landing or is fixed in passing; the improvement work
is picked from it when the landing program is through.

### R-2026-11-28-M9 (maintainer, 2026-11-28 between 18:57 and 19:11 EST, quoted): every duplicate gets a deep comparison and the best of both lands

The seat had reported the comparison of Antigravity's and Codex's work: where both (or one of them and main) built
the same thing, which form reads as the better one, and that it would keep main's landed forms, drop Antigravity's
duplicates, and not port two pieces of Codex's. The maintainer's answer, verbatim:

"For each duplicate feature or improvement run a deep comparision and take the best parts of either, be it all of one or combined. We want to land the best overall tech and features."

The seat's reading (not the maintainer's words): (1) no duplicate is settled by "main's form wins" or by a
recommendation to drop: each duplicated feature or improvement is compared in depth (the code read on every side,
and measured where reading cannot decide: pixels, frame time, start-up time, results against a fallback), and what
lands is the best of the candidates: all of one, or a combination of parts of each. (2) This overrides the seat's two
recommendations not to port (Codex's byte-comparison kernel; its cloud proof) and its plan to drop Antigravity's
single-deck march, prefetch and yield: each is now a comparison with a recorded verdict. (3) It does not change the
merge that brings Antigravity's work onto the tip, which keeps main's reviewed behaviour as the baseline and lists
every place where Antigravity's form differs: that list feeds the comparisons. (4) The proof bar for what the
comparison produces is the one of R-2026-11-28-M7: a combination that changes a default goes to the full bar, and a
new default stays off until the seat's browser review.

### R-2026-11-28-M10 (maintainer, 2026-11-28 between 20:41 and 21:05 EST (four messages while the seat worked), quoted): the quality programme, queued after the landing; an upstream sync to be planned

The maintainer, verbatim, in the order sent:

"SO one thing to queue onto the end of the landing is that we are aiming for Flight Simulator 2024 / Star Citizen level quality clouds and Red Dead 2 / Sea of Thieves level water, globally. On top of those we want variety in weather, cloud type, and water type. With different behaviors depending on the weather, cloud type, and water type.

We need to do an architectural review of all of these features and our full architecture to see how we are progressing and what is still TODO. We should also look at the performance of our architecture and see where we can improve. As part of this we need to run visual quality comparisons and reviews.

Queue this task on post landing."

"We should also look at even more recent games like Subnautica 2, Crimson Desert, GTA 6, AC Blackflag Resync, Halo 2026, and Death Stranding 2

We have the huge restriction that we need to run in a browsers, with only WebGPU, WASM, and Service workers to aid us. So performant versions of the latest tech will need to be how we conquer this."

"Add Horizon Forbidden West to the list of games for visual comparison and to look at what techniques were used"

"We really need to work on a plan of how to our our visual tech and performance forward. We also need to plan a rebase or pull from upstream at some point as well."

The seat's reading (not the maintainer's words): (1) the quality TARGETS of the fork's sky and water: clouds at the
level of Flight Simulator 2024 and Star Citizen; water at the level of Red Dead Redemption 2 and Sea of Thieves; both
GLOBALLY (a whole planet, every altitude), with VARIETY (kinds of weather, kinds of cloud, kinds of water) and
behaviour that depends on the kind. (2) Reference titles for the visual comparison and for a study of the techniques
used: those four, and Subnautica 2, Crimson Desert, GTA 6, the Black Flag remake, the 2026 Halo, Death Stranding 2
and Horizon Forbidden West. (3) The hard constraint: a browser, with WebGPU, WebAssembly and service workers only:
the answer has to be performant versions of current techniques. (4) QUEUED AFTER THE LANDING PROGRAMME, as one task:
an architectural review of these features and of the whole architecture (how far it is, what is still to do), a
performance review of the architecture (where it can improve), and visual quality comparisons and reviews; out of
it, a plan for moving the visual technology and the performance forward. (5) A rebase onto, or a pull from, upstream
CesiumJS is to be PLANNED (not started). The reference titles are studied for technique and compared by eye; nothing
of theirs is copied.

### R-2026-11-29-M1 (maintainer, 2026-11-29 about 05:28 EST, quoted): the pause is lifted

The session had been paused on the maintainer's word of Sun 00:46 ("Lets find a spot to pause for a bit"). The
maintainer's message, verbatim:

"Machine is quiet again, lets pick this back up and keep going"

The seat's reading (not the maintainer's words): work resumes; the machine is not in use by the maintainer, so
browser sittings may run. The question the seat had asked about the lane gpu-window before the pause (one more
repair round, or land with the gap as a row) was not answered by this message; the seat took its own recommendation
(one more round) and said so.

### R-2026-11-29-M2 (maintainer, 2026-11-29 between 11:15 and 11:18 EST, quoted): the two lanes the seat had stopped on its own rule

The seat had stopped two lanes after repeated refutations by their reviewers and asked one question for each, with
options, their cost and a recommendation: (1) the lane ag-context (the first batch of Antigravity's handed-over work):
`ctx-repair` (one more spec-only round, then a sixth review pass and the landing; recommended), `ctx-land` (land the
fourth cut with three surviving mutants in an open row), `ctx-park`; (2) the lane gpu-window (a Tools-only probe
flag, six review passes, three checks of its spec's last test not covered by the spec's negative control):
`gpu-land` (land the sixth cut with the gap as an open row; recommended), `gpu-round` (one more round and a seventh
pass), `gpu-park`. The maintainer's answer, verbatim:

"Ctx repair
Gpu-land but record what needs repaired for later"

The seat's reading (not the maintainer's words): (1) ag-context gets one more spec-only repair round and then goes
on to review and landing. (2) gpu-window LANDS as its sixth cut although its reviewer's last verdict reads REFUTED:
the maintainer rules that the remaining gap in the spec's checks on itself does not hold the landing. What is not
repaired is to be RECORDED so that it can be repaired later: an open row that names the three checks, the three
surviving mutants and the repair the reviewer named, and the commit message says the same. This ruling is about that
one lane and that one gap; it does not change the bar for other lanes.

### R-2026-11-29-M3 (maintainer, 2026-11-29 between 12:53 and 13:00 EST, quoted): work goes on; a side quest is queued

After Batch 1705 landed the maintainer wrote, verbatim:

"Lets get working again, do any decisions need to be made before we continue?"

The seat answered that none blocks the next batch, named one optional yes or no (retiring eleven finished lane
clones; not answered) and two decisions that come up with later batches (the WebAssembly floor; third-party
licences), and started the second batch of Antigravity's work. While the seat worked the maintainer added, verbatim:

"Also quick side quest - For clouds, water, or any other system we simulate across the globe would Monte Carlo Geometry Processing be useful?

Queue this once we are at a good spot to run check"

The seat's reading (not the maintainer's words): (1) work resumes with no new ruling. (2) A side quest, queued and
to be run at the next natural pause, not at once: a CHECK (a research answer with sources, not an implementation)
of whether Monte Carlo geometry processing (the grid-free walk-on-spheres family of estimators for Laplace, Poisson
and related equations on geometry) would be useful for the fork's clouds, water or any other system simulated
across the globe, under the fork's constraint (a browser, with WebGPU, WebAssembly and service workers only). The
answer is given to the maintainer and its outcome is added to the post-landing plan beside the quality programme of
R-2026-11-28-M10.

### R-2026-11-29-M4 (maintainer, 2026-11-29 about 13:48 EST, quoted): a second side quest, what the three Monte Carlo candidates would cost

While the seat ran its gates on the second batch of Antigravity's work, the maintainer wrote, verbatim (the three
quoted paragraphs are the seat's own candidates of plan item Q-MC, quoted back):

"Side Quest - What would be the performance overhead of adding these?
"Coastal exposure for swell and shelter: how much open ocean a water point "sees", as a Laplace problem on the sea surface with the coast as boundary. This could sit beside or replace the distance-based shelter heuristic in Antigravity's water work.
Infill and seam blending of gapped or sparse fields (bathymetry, hydro masks, weather stations), evaluated per tile.
Steady wind around terrain for fog, snow drift or cloud advection, baked per tile in a worker.""

The seat's reading (not the maintainer's words): an ESTIMATE of the cost of each candidate is asked for, not an
implementation and not a decision to build one. Answered in the same turn as arithmetic from a stated cost model
(no measurement was taken), and added to plan item Q-MC as Q-MC-COST.

### R-2026-11-29-M5 (maintainer, 2026-11-29 about 14:26 EST, quoted): is the landing too slow and too restrictive; how big is the fork beside upstream; a debloat pass to queue after the landing

While the seat's chain ran on the second batch of Antigravity's work, the maintainer wrote, verbatim:

"Are we landing batches from codex & antigravity too slowly? Are we too restrictive in landing the new tech?

Also the line counts on both are MASSIVE. How many lines of code is the upstream compared to our WebGPU port as it is today?

We likely need to queue up a debloat, streamline, harmonized, unify, optimized post landing pass."

The seat's reading (not the maintainer's words): (1) two QUESTIONS about pace and about the bar, asking for the
seat's own judgement, not yet a ruling that changes the bar: the seat answers with its measurements and ONE direct
question (keep the present bar, or return to R-2026-11-28-M7 as it was written, with larger batches), and changes
nothing about the bar until the maintainer answers. (2) A MEASUREMENT asked for: upstream at the fork's last sync
against the fork's tip, in lines; taken the same hour with `seat/s/loc-compare.mjs` and given in the reply. (3) A
DIRECTION ("likely need to queue up"): a post-landing pass to debloat, streamline, harmonize, unify and optimize
is QUEUED in the post-landing plan (section G), beside the quality programme of R-2026-11-28-M10 and the upstream
sync; its order among them is the maintainer's to say when the landing is done. Nothing of it starts now.

### R-2026-11-29-M6 (maintainer, 2026-11-29 about 14:37 EST, quoted): the faster bar for the handed-over work

The seat had answered R-2026-11-29-M5 with its measurements and one direct question, a table of two options
("Faster", recommended, and "Keep"), to be answered with one word. The maintainer answered, verbatim:

"Lets go with the faster recommendations."

What "Faster" was in the seat's table (the seat's own words, as the maintainer read them):

| | Faster (recommended) |
| --- | --- |
| Bar | M7 as you wrote it: hunk read with everything off, my build/suites/Karma, pixel identity, one review pass on "does a default page behave differently" |
| Tests | Switch table plus the generated export list; unpinned code goes in one row per batch |
| Batch size | One subsystem, 30 to 60 files |
| Risk | A default change with no pixel effect (transport, start-up, memory) can slip through inside rewritten code |

The seat's reading (not the maintainer's words), which is how the handed-over work lands from here:

1. SCOPE: Antigravity's handed-over work only, as R-2026-11-28-M7 is. Every other lane keeps the full bar.
2. A batch is ONE SUBSYSTEM of 30 to 60 files (fewer where a subsystem is smaller), not a handful of files.
3. THE OWNER reads every hunk against main and makes every new behaviour an option that defaults to main's (or
   leaves the piece OUT); it lists every default difference it found.
4. THE SPEC is the table of switches (each off: main's value) and the generated list of exports through the kit
   helper. NO row and NO mutant per rewritten default-path statement. What is not pinned is named in ONE row a batch.
5. THE SEAT'S GATES as before: the build, the engine type check, the Node suites, the Karma suites of what the batch
   touches, and PIXEL IDENTITY against main on the landing cells.
6. ONE REVIEW PASS, briefed to refute one claim: a page that sets nothing behaves as on main. An engine default it
   finds wrong is fixed and re-gated (the review is not repeated for it unless the fix is more than the finding);
   a gap in the tests goes into the batch's row. No later pass on the spec's own coverage.
7. UNCHANGED: a new feature stays OFF by default until the seat's own browser review (M7); a measured red is never
   de-scored; quiet hours; the dead-code checks; the rows and the inventory entry with every batch.
8. The batch in flight when the ruling came (`ag-resource`, cut and gated under the earlier bar) keeps what it has;
   its review, not yet dispatched, is the ONE pass of item 6.

The risk the maintainer accepted with it, as the table stated: a default change with no pixel effect (transport,
start-up, memory) can slip through inside rewritten code. It is to be looked for again in the debloat pass and the
quality programme (plan sections G and E).

### R-2026-11-29-M7 (maintainer, 2026-11-29 about 16:14 EST, quoted): finished clones may be retired, AFTER a double check

The seat had asked twice, as one direct question ("Retire" or "Keep"), about eleven finished lane clones still on
the drive (18 GB free; a built clone is about 2.7 GB), naming what "Retire" meant: "I delete those eleven now, and
from here on each lane clone once its batch is on main and banked. I report what was removed each time." The
maintainer answered, verbatim:

"Double check the branches and work to makes sure they are fully integrated and ready to harvest. If so then we can retire them, just make sure to double check and compare against what Antigravity or Codex said would be in the branch or code to make sure it landed and was wired"

The seat's reading (not the maintainer's words):

1. A CONDITIONAL YES for the clones the question named, the eleven that were finished when it was asked
   (`lugdush`, `duinhir`, `damrod`, `anborn`, `ingold`, `khazaddum`, `minasanor`, `ethring`, `othrod`, `grishnakh`,
   `limlaith`): each is retired only after it passes the double check; a clone that does not pass stays, and the
   seat says why.
2. THE DOUBLE CHECK, per clone: (a) fully integrated: everything the clone holds beyond its HEAD is on main (the
   retirement kit's read-only integration audit), and the follow-up rows of every round's reviews are filed on main
   (the seat's ruling S-1113-32); (b) ready to harvest: its lane files and its evidence are banked in the archive
   and verified there; (c) NEW IN THIS RULING: where the lane carried Codex's or Antigravity's work, what THEY said
   the branch or the code would contain (their own hand-over notes, reports, commit texts and documentation) is
   compared with what landed, and that what landed is WIRED (reached by the engine, not only present).
3. "The branches": the repository has one local branch, `main`, and one on origin; the check says so with the
   command's output.
4. It does NOT cover: a clone made or finished after the question (`felakgundu`, `dairuin`, any later lane: each
   needs the maintainer's new yes, as the seat's standing rule says); Codex's and Antigravity's own clones
   (`cesium-astra-20261120`, `cesium-lane-irilde-20261104`, `cesium-lane-eldacar-20261122`: theirs to retire); the
   merged tree `tauremornalome` (in use); the older clones on the drive that the question did not name; the seat's
   `gandalf-20261117`. The seat reports those separately and asks.
5. The act itself follows the standing procedure: a positive list read back, the harvest banked and verified
   first, a dry run read before the execute, link entries unlinked and never recursed through.

### R-2026-11-29-M8 (maintainer, 2026-11-29 about 18:46 EST, quoted): `felakgundu` may be retired after the same check; the ten older clones are CHECKED and REPORTED, not retired

The seat had asked two direct questions, each with a word to answer with: "1. Retire `felakgundu` after the same
check? Yes / No" and "2. The ten older clones: Check / Leave" (the ten: `ascar`, `belegost`, `dorcuarthol`,
`ecthelion`, `elendil`, `ilbereth`, `littledelf`, `nenuial`, `palisor`, `vingilot`). The maintainer answered,
verbatim:

"1. yes after the same check
2. Check these to see if there is anything useful that should be harvested, also give me a rundown of what is in them and from when before I decide"

The seat's reading (not the maintainer's words):

1. `cesium-lane-felakgundu-20261129` (the lane `ag-resource`, Batch 1706): A CONDITIONAL YES. It is retired only
   after the double check of R-2026-11-29-M7 passes for it (the integration audit, the harvest banked and
   verified, a refuter's reading of every round's follow-ups and of what the handed-over work said it would
   contain against what landed and is wired), and then by the standing procedure (a positive list read back, a dry
   run read before the execute). If it does not pass it stays, and the seat says why.
2. The ten older clones: NO YES TO RETIRE. The seat checks each for anything useful that is not on main or banked
   (code, patches, reports, rows never filed, evidence), harvests what is worth keeping into the archive (a copy;
   nothing is deleted or changed in a clone), and reports to the maintainer what each holds and from when. The
   maintainer decides after that report; until they do, all ten stay.
3. It does not cover any other clone: the lanes in flight (`dairuin`, `saelon`, `berelach`), the merged tree
   `tauremornalome`, `shagrat`, the seat's `gandalf-20261117`, the four `cesium-review-*` clones, or Codex's and
   Antigravity's own clones. The seat lists the four review clones in the same report so that the picture of the
   drive is whole, and deletes none of them.

### R-2026-11-29-M9 (maintainer, 2026-11-29 about 20:08 EST, quoted): the thirteen older clones may be retired, as the seat recommended

The seat had reported what each of fourteen older clones holds and from when (two scouts' rundowns,
`clone-check-1129b/RUNDOWN_GORMADOC.md` and `RUNDOWN_ORGULAS.md`, and the seat's audit), and had asked one direct
question: "Retire the thirteen once their copies are verified? Retire / Keep", with "Retire (recommended): I delete
the thirteen (all but `nenuial`) only after each copy replays to the same tree and the audit agrees with the scouts.
The unlanded work survives as archived patches plus plan entries; the unfiled rows stay owed in the plan rather than
on main." The maintainer answered, verbatim:

"Go with the recommendations for the 13 older clones"

The seat's reading (not the maintainer's words):

1. A YES, ON THE RECOMMENDATION'S OWN CONDITIONS, for exactly these thirteen: `cesium-lane-ascar-20261113`,
   `cesium-lane-belegost-20261114`, `cesium-lane-dorcuarthol-20261114`, `cesium-lane-ecthelion-20261106`,
   `cesium-lane-elendil-20261106`, `cesium-lane-ilbereth-20261106`, `cesium-lane-littledelf-20261114`,
   `cesium-lane-palisor-20261106`, `cesium-lane-vingilot-20261106`, `cesium-review-b3-20261106`,
   `cesium-review-bp-20261106`, `cesium-review-cx-20261113`, `cesium-review-cxstack-20261113`.
2. The conditions, each checked before the act: (a) the clone's copy is in the archive and its replay gave the same
   tree (the harvest's manifest), its `_lane-out` and `_review` copied whole, `belegost`'s probe files included;
   (b) the audit agrees with the scouts' account of that clone; (c) the unlanded work (the model-continuity fix,
   Codex's B5, the two probe-kit lanes) and the unfiled rows are entries of the post-landing plan that name where the
   banked files are (done: U-1 to U-8). A clone that fails a condition stays, and the seat says why.
3. `cesium-lane-nenuial-20261128` STAYS (the seat's comparison tree). `dorcuarthol` and the two clones that lend it
   git objects go in the same act.
4. The act follows the standing procedure: a positive list read back, a dry run read before the execute, the
   execute as its own command with the list file only, link entries unlinked and never recursed through. It does not
   cover any other clone: `felakgundu` has its own conditional yes (R-2026-11-29-M8), the six of the morning's
   recheck wait for their rows to land.

## Maintainer rulings of 2026-11-30 (R-2026-11-30-M1 … -M6)

Recorded by the seat with the batch that carries them, copied word for word from the seat's decisions file
(`MAINTAINER_DECISIONS_2026-11-26.md` under `cesium-webgpu-worker-archive/lanes-2026-11-13/`). The maintainer
rulings between `R-2026-11-14-M3` and these are in the three sections above, and the later ones in the section below.

### R-2026-11-30-M1 (maintainer, 2026-11-30 about 05:50 EST, quoted, on four proposals and three questions of the seat about landing faster): "1. "A delivery contract for Codex and Antigravity. " - Too limiting 2. Yes, please add this as a rule and lets do this from now on 3. Yes 4. Yes" and "1. Free 2. Extend 3. I already started code, land them now and I will have codex rebase again"

Seat reading: the seat had proposed (1) a delivery contract for the two other assistants, (2) landing in trains (several ready patches on one tree, the suites and the pixel check once, a red bisected), (3) one suite run, on the landing tree, and (4) less seat overhead (one command a landing, short records, one reused landing clone), and had asked three questions (Contract or Free; Extend or Keep the lighter bar for off-by-default features to every producer's new work; Land first or Rebase now for two parked split lanes). The ruling: no contract; trains are a rule from now on, written into `/seat-duties` ("Landing") by the batch that carries this record, with a pointer in `CLAUDE.md` (its size ratchet leaves no room for the text); one suite run and the leaner seat routine are granted; a feature that is off by default lands on the suites, pixel identity and one review pass whoever built it, and the full bar applies when a default flips; the two split lanes land at once.

### R-2026-11-30-M2 (maintainer, 2026-11-30 about 06:05 EST, quoted, on quiet hours for that landing): "Lift quiet hours to land this."

Seat reading: a lift of the GitHub quiet hours for the landing of that one train on Monday 2026-11-30, and for nothing else that day or any other day. Not used in the end: the seat parked that morning at the maintainer's request while another program's build used the machine, and the train was committed after 19:00 that day, outside quiet hours.

### R-2026-11-30-M3 (maintainer, 2026-11-30 about 06:12 EST, quoted, on the push hook, which has no lift switch): "Yup just skip, get everything we can landed"

Seat reading: the push hook may be skipped (`git push --no-verify`) for the landing that `R-2026-11-30-M2` lifted quiet hours for; the seat runs the guard's other checks by hand before the push, and `npm run verify-landing` shows the in-window commit, which is this ruling's. It lowers no gate and lifts no other day. Not used in the end: the push went through the hook after 19:00.

### R-2026-11-30-M4 (maintainer, 2026-11-30 about 19:44 EST, quoted, three messages, on finishing the train's landing): "Okay Fable lets get going again, lets try to land this quickly please.", "Actually can we land all 4 and then review after?", "Land all 4 at once"

Seat reading: the seat had listed four steps still to run (the gates and the cut, the pixel sitting, the browser suites, the landing run). The ruling is read as: land first, and run the checks that are not part of the landing run after it. So the train's patch was cut from its staged tree without a second gate run in the lane's clone, the landing run (the build, the type check, the keys and the browser suites on the landing tree, before the commit) was the gate, and the pixel sitting follows the landing. It is not read as permission to commit without the landing run's own gates.

### R-2026-11-30-M5 (maintainer, 2026-11-30 about 21:47 EST, quoted, on a landing gate stopped twice by an intermittent test): "Allow, land, and the fix with the next batches"

Seat reading: two full landing runs of the train had stopped at one key, each on another test of the build-freshness spec: a build step killed at its fixed time limit under machine load, then the tracked intermittent overlap case (`NEW-BUILD-WATCH-OVERLAP-CASE-INTERMITTENT`). The seat had offered Allow, Retry or Fix first, and had answered the maintainer's question ("How bad is the issue? Does it need an immediate fix?") that it is a pre-existing race in the build script's watch mode, developer tooling, with nothing that ships touched. The ruling: while that row is open, a red of exactly that one test, by spec file and full test name, does not stop a landing; any other red still does; the train lands; the fix is the next work, and the batch that closes the row removes the allowance. The time-limit red is not allowed: it still stops a landing and is attributed first.

### R-2026-11-30-M6 (maintainer, 2026-11-30 about 23:00 EST, quoted, on a browser suite that is red on main): "Compare, I really just want this landed more so if there is only 1 regression compared to main"

Seat reading: the fourth landing run read every Node key green and stopped at the browser suite `Scene/Model/Model`, 2 of 755 specs failed; main with no patch failed the same two, measured at once (`NEW-KARMA-SCENE-MODEL-TWO-SPECS-RED-ON-MAIN`). The seat had offered Compare, Drop or Fix first. The ruling: a browser suite in which main itself fails specs is gated in a landing as "no failed spec title that main does not fail", against main's failed titles measured in the same sitting and kept by name; main's reds get a tracked row and stay red; a suite that is green on main is gated green as before. The second half of the sentence is read as urgency to land and not as permission to land a failure main does not have: the seat said so at once and stops on one.

## Maintainer rulings of 2026-12-01 and 2026-12-03 (R-2026-12-01-M1, -M2, R-2026-12-03-M1 … -M4)

Copied word for word from the seat's decisions file `MAINTAINER_DECISIONS_2026-11-26.md` under
`cesium-webgpu-worker-archive/lanes-2026-11-13/` (lines 634-715), where the ids were the seat's proposals; this record
enters them. Each `###` heading is this record's. The four rulings of 2026-12-03 were one message answering four
questions; the source's question, the maintainer's whole message and the seat's reading are copied under
`R-2026-12-03-M1`, and each of the other three carries its own question, its line of the answer and its reading,
copied from the same lines.

### R-2026-12-01-M1 (maintainer, 2026-12-01 about 01:15 EST, quoted): the four landed lane clones may be retired, after a double check

Batch 1710 was on origin (`30f4550f65`) and the pixel sitting after it had read no change. The seat asked: "Retire
the four landed clones (`dairuin`, `wilcome`, `saelon`, `berelach`)? All four are landed and banked. Yes or No." and
"The pinned member check from Batches 1707/1708: Keep or Retire. I recommend Retire." The maintainer answered,
verbatim:

"1. yes double check then retire them
2. Pinned member check? What was this?"

The seat's reading (not the maintainer's words):

1. A YES for exactly these four clones: `cesium-lane-dairuin-20261129` (Batches 1707 and 1708),
   `cesium-lane-wilcome-20261129` (Batch 1709; it also served as the base tree of the pixel sitting after 1710),
   `cesium-lane-saelon-20261129` and `cesium-lane-berelach-20261129` (Batch 1710), AFTER the double check of the
   standing procedure (R-2026-11-29-M7): the audit, the harvest with its replay, the byte check of the archive
   copies, the blobs found only in the clone banked, and a closure refuter who reads that every follow-up of the
   clones' reports is on main; a positive list read back, a dry run read, the execute as its own command. A clone
   that fails a check stays, and the seat says why. It covers no other clone (not `cotman`, which is in flight, nor
   `nenuial`, `tauremornalome`, `shagrat`, `gandalf-20261117`, nor Codex's or Antigravity's own).
2. The pinned member check is NOT decided: the maintainer asked what it is; the seat explained it and asked again
   (Keep / Retire).

### R-2026-12-01-M2 (maintainer, 2026-12-01 about 01:25 EST, quoted): the pinned member check stays a few days and is retired on the weekend

The seat had explained the pinned member check (the comparison of the 207 members of the two split scene-renderer
classes with their text at a fixed commit before the split, in
`Tools/visual-regression/webgpu-scene-renderer-split-default-config.spec.mjs`, added by Batch 1707 and pinned by
Batch 1708; it fails any later intended edit of those members) and had asked Keep or Retire, recommending Retire.
The maintainer answered, verbatim:

"Lets hold onto it for a few days and then retire it this weekend. It is pretty small right?"

The seat's reading (not the maintainer's words): KEEP the check as it is until the weekend of Sat 2026-12-05 and
Sun 2026-12-06, then RETIRE it in a small Tools batch (about 400 of the spec's 799 lines; the rest of the spec
stays; the comparison keeps running at cut time in the seat's split tool). The seat answered that it is small, and
said that if a batch which intentionally changes one of those members comes up before the weekend, it will say so
and retire the check in that batch.

### R-2026-12-03-M1 (maintainer, 2026-12-03 about 18:10 EST, quoted): train 2 goes on

The seat (Opus 5.5 this session) put four questions after the review round (summary
`F:/Dev/GH/cesium-webgpu/_lane-out/seat/reviews-1203/SUMMARY_REVIEWS-1203.md`), each with a recommendation:
(1) fix the CRLF-leg kit defect, re-run train 2 and land Batch 1712 after 19:00 ("land" / "wait"); (2) the doc hold:
lift it for phase 1 only (the no-blocker archives, after a tools batch) and approve the recreate list, or keep it and
fix only the wrong-instruction docs ("lift" / "hold"); (3) Antigravity's new clone `voronwe`: the seat lands it in
subsystem batches after train 2 once Antigravity fixes its rows, or Antigravity re-cuts it ("seat" / "agy");
(4) the fork's WebGPU-only features: reduced WebGL ports owed, or WebGPU-only with a one-time WebGL warning
("warn" / "port"). The maintainer answered, verbatim:

"1. Yes, keep going
2. Lift
3. Just run the reviews for now and if there is feedback for antigravity I can share it
4. quick port, it doesn't need to be perfect or as feature rich. WebGPU is allowed to exceed WebGL in quality of functionality.

Do these 4 make sense?"

The seat's reading (not the maintainer's words):

1. **M1:** train 2 (`ag-moves-train2`, Batch 1712) goes on: the kit defect is fixed (`seat/s/crlf-leg.mjs`
   removes an empty backup folder; `lanex-chain.sh` prints the line the gates log holds), the gate chain re-runs
   (run 3 from 18:19), then the sitting, Karma, the probe comparisons and the landing in a window, under the usual
   bar. It changes no rule.

### R-2026-12-03-M2 (maintainer, 2026-12-03 about 18:10 EST, quoted): the doc archival hold of 2026-06-30 is lifted for phase 1 only

The seat's question (2), verbatim from the same source: "the doc hold: lift it for phase 1 only (the no-blocker
archives, after a tools batch) and approve the recreate list, or keep it and fix only the wrong-instruction docs
("lift" / "hold")". The maintainer's answer to it, verbatim: "2. Lift".

The seat's reading (not the maintainer's words):

2. **M2: THE DOC ARCHIVAL HOLD OF 2026-06-30 IS LIFTED** in the form the seat proposed: phase 1 first (the
   archives that break nothing but their README row), after a small tools batch for the docs that tools read by
   path; the recreate list (generated open-items list, rulings index, parity ledger, branch/clone inventory,
   CAMPAIGN_STATE in place, an orchestration doc, a live debugging log, the overview and feature guide) is
   approved. Limits that stay: rulings files and the live queues stay in the root (the spine reads them there);
   archive means move under `migration_doc/archive/`, never delete; each phase is a reviewed docs batch. The
   tracked text that names the hold (`CLAUDE.md` "Rules Files and Routing", CAMPAIGN_STATE §0) is updated in the
   records batch that records this ruling.
   Correction by the seat (2026-12-03, before landing): the option the maintainer answered "Lift" to read "lift it
   for phase 1 only"; a later phase goes back to the maintainer before it runs.

### R-2026-12-03-M3 (maintainer, 2026-12-03 about 18:10 EST, quoted): no intake of Antigravity's new clone; reviews only

The seat's question (3), verbatim from the same source: "Antigravity's new clone `voronwe`: the seat lands it in
subsystem batches after train 2 once Antigravity fixes its rows, or Antigravity re-cuts it ("seat" / "agy")". The
maintainer's answer to it, verbatim: "3. Just run the reviews for now and if there is feedback for antigravity I can
share it".

The seat's reading (not the maintainer's words):

3. **M3:** NO intake of `voronwe` now. The seat reviews; the feedback goes to the maintainer, who shares it with
   Antigravity: `reviews-1203/FEEDBACK_FOR_ANTIGRAVITY_2026-12-03.md`. The handed-over body (eldacar) keeps its
   landing program (R-2026-11-28-M5 to -M7) unchanged.

### R-2026-12-03-M4 (maintainer, 2026-12-03 about 18:10 EST, quoted): Principle 5 refined: a quick, reduced WebGL port

The seat's question (4), verbatim from the same source: "the fork's WebGPU-only features: reduced WebGL ports owed,
or WebGPU-only with a one-time WebGL warning ("warn" / "port")". The maintainer's answer to it, verbatim: "4. quick
port, it doesn't need to be perfect or as feature rich. WebGPU is allowed to exceed WebGL in quality of
functionality."

The seat's reading (not the maintainer's words):

4. **M4: PRINCIPLE 5 REFINED.** A renderer-agnostic feature owes WebGL2 a path, but a QUICK, REDUCED one: it need
   not match WebGPU in quality or features, and WebGPU may exceed WebGL. The seat's reading of the edges: a feature
   that cannot run without compute still gets the cheapest WebGL2 stand-in that draws something sensible, or, where
   none exists, a one-time warning and a documented reason; a port that changes what a WebGL page draws by default
   (the managed default clouds, the default ocean) is a default change and keeps the full bar. The tracked
   principle text is updated in a records batch (governance; `CLAUDE.md` has about 3 bytes of headroom, so the
   wording goes to `/engine-code-standards`' parity checklist with a pointer).

## Maintainer rulings of 2026-12-04 to 2026-12-06 (R-2026-12-04-M1 … -M3, R-2026-12-05-M1 … -M7, R-2026-12-06-M1 … -M12)

Copied word for word from the seat's decisions file `MAINTAINER_DECISIONS_2026-11-26.md` under
`cesium-webgpu-worker-archive/lanes-2026-11-13/` (lines 718-962), where the ids were the seat's proposals; this record
enters them. Each `###` heading is this record's. Every quotation is verbatim, spelling included; "the seat's reading"
is not the maintainer's words. Where one message answered several questions, the source's question, the whole message
and the whole reading are copied under the first id, and each later id carries its own line of the answer and its
part of the reading, copied from the same lines. Entered on 2026-12-13, after the landing these rulings governed
(Batches 1717 to 1721); where a later ruling changed one of them, the heading says so.

### R-2026-12-04-M1 (maintainer, 2026-12-04 08:56 EST, quoted): the seven landed clones are retired after a double check

Asked in the seat's overnight report; answered in two messages (this one and R-2026-12-04-M2).

"Yes - Retire the 7 landed clones (17.1 GB) after we double check they are fully landed". The seven, and no other:
cesium-lane-bungo-20261203, cesium-lane-isengar-20261203, cesium-lane-falco-20261203, cesium-lane-salvia-20261203,
cesium-lane-blanco-20261201, cesium-lane-erling-20261201, cesium-lane-cotman-20261201. The double check is the 12-01
procedure: integration audit, harvest, bank byte check, closure check of every round's owed rows, then the retire
tool on the positive list.

### R-2026-12-04-M2 (maintainer, 2026-12-04 08:56 EST, quoted): loose temp images are banked, then cleared

"Yes - Bank the loose temp images, then clear them?". The offer it answers: the temp cleanup banks loose image files
in the Temp root, as it already banks image folders, before it deletes them.

### R-2026-12-04-M3 (maintainer, 2026-12-04 11:40 EST, quoted): R-2026-10-22-14 is amended: with clouds off, the atmosphere tables re-bake when the camera travels

Asked as a ruling request in the seat's reports; explained with two charts (`rebake-ruling-AB.png`,
`rebake-steps.png`, in the seat's wrap-up folder of that day).

"Okay sounds fair, sorry for not immediate understanding B but you finally gave a good explanation after my
questions. Yes B is the answer". The question: with volumetric clouds off, should the atmosphere's inscatter tables
re-bake when the camera moves? A = keep R-2026-10-22-14 as is (clouds off, observer motion bakes nothing; file the
staleness as an open row). B = amend it.

The seat's reading. R-2026-10-22-14 is AMENDED: with clouds off, the observer re-bake runs as it does with clouds on.
The trigger is the existing per-frame check, the sun's cosine zenith at the camera moving more than 0.002 since the
last bake (`WebGPUSkyAtmosphereRenderer.js` `observerCosZenith`, `observerZenithMoved`); the change removes the
clouds-active gate around it. The rest of R-14 stands: no other clouds-only invalidation applies with clouds off. The
contract `cloud-curved-air-transport.spec.mjs` "clouds off: observer motion bakes nothing" is re-pinned to the amended
behaviour in the same unit. No rate cap or coarser tolerance until the bake's cost is measured, and a timing run waits
for the maintainer's word. Owner: lane atmo-inscatter-sun (Elphir), round 2.

### R-2026-12-05-M1 (maintainer, 2026-12-05 13:10 EST, quoted): a proposal to land Neon's whole tree in one go

Typed at the start of the session.

"Hey Fable, we are back. Both Codex and Antigravity did a ton of work in addtion to everything we've already been
trying to land. Neon in Antigravity went out of its way to try and prep everything in its latest branch full rebased
with the best work from Astra cherry picked into the branch. This should actually be pretty easy to land in main."
"Lets audit and review everything first so we get a solid baseline of where we are at. Then lets look at building the
tests, audit scripts, and review procedures for landing Neon's entire branch in one go. I know this sounds risky but
we might actually get better return on time spent doing a one go landing and then spending time post landing reviewing
and testing everything." "Push back if this doesn't make sense or if you want to go about this a different way."

The seat's reading. A proposal with an invitation to push back, not yet an order to land. "Neon's latest branch" is
the uncommitted tree of Antigravity's clone `cesium-lane-voronwe-20261205` on `a16e672608`. It lifts "no voronwe
intake" (R-2026-12-03-M3) for that clone: the seat may copy its delta into a clone of its own and measure it. It does
not lift quiet hours, the off-by-default rule (R-2026-11-30-M1) or Charter 1.1. The seat's answer and the two
decisions it put back are in the seat's one-go procedure, section 5.

### R-2026-12-05-M2 (maintainer, 2026-12-05 about 13:33 EST, quoted): train 4 lands first, then Neon's tree in one go

The seat had asked: (1) "Order": train 4 first (recommended) or Neon first; (2) "Default-on switches": the seat turns
every new one off before landing (recommended), or Neon's defaults stay wherever pixels and the census match main.

"1. Yup go with the recommended 2. Lets start with off but as we A/B test provide me images of features on and off,
plus create a doc with the images for me to review. If the state of a feature really is that good and that much of an
improvement there is a chance we default it on"

The seat's reading.

- **M2: train 4 lands first** (Batch 1716, as reviewed); the seat then merges Neon's tree onto it (44 shared paths)
  and train 4's specs check the merge. The one-go landing of Neon's tree goes ahead under the seat's one-go
  procedure.
- **M3: every new default-on switch is turned OFF before the landing.** Each feature that is A/B tested gets captures
  with the feature ON and OFF, and the captures go into ONE REVIEW DOCUMENT WITH THE IMAGES for the maintainer.
  Whether a feature becomes a default is the maintainer's decision, feature by feature, after seeing them ("there is
  a chance", not a promise). The seat's own browser review (R-2026-11-30-M1) still comes first; the document is how
  its result reaches the maintainer.
- Not changed: quiet hours, the proof bar when a default flips, Charter 1.1.

### R-2026-12-05-M3 (maintainer, 2026-12-05 about 13:33 EST, quoted): every new default-on switch starts OFF; ON and OFF images go into one review document

The answer's second item, from the message copied under R-2026-12-05-M2: "2. Lets start with off but as we A/B test
provide me images of features on and off, plus create a doc with the images for me to review. If the state of a
feature really is that good and that much of an improvement there is a chance we default it on"

The seat's reading: every new default-on switch is turned OFF before the landing. Each feature that is A/B tested
gets captures with the feature ON and OFF, and the captures go into ONE REVIEW DOCUMENT WITH THE IMAGES for the
maintainer. Whether a feature becomes a default is the maintainer's decision, feature by feature, after seeing them
("there is a chance", not a promise). The seat's own browser review (R-2026-11-30-M1) still comes first; the document
is how its result reaches the maintainer.

### R-2026-12-05-M4 (maintainer, 2026-12-05, read at 14:52 EST, quoted): the seat repairs Neon's tree

The seat had put three items: (1) who repairs before the landing, `seat` (in progress) or `neon`; (2) the default ion
token, main's or Neon's newer one (default: main's); (3) two carve-outs from the one-go landing: the `knip` and
`jscpd` dev dependencies with their audit scripts, and Neon's edit to `GEMINI.md`.

"1. Seat aka you Fable, make the fixes that you see as needed and queue the validation for them 2. We should get the
newest one from upstream. We honestly need to pull or rebase from upstream after we finish landing all of our branched
tech. 3. We can run all of these after and evaluate them individually. I do like knip & jscpd because the provide a
free offline way or finding issues and reducing duplication and bloat"

The seat's reading.

- **M4: the seat repairs.** The seat's agents make the fixes the seat judges needed in Neon's tree (the merge, the
  neutral groups, the red tests) and the seat queues their validation. No work list goes to Neon for a second cut.
  "Queue the validation" is read as: the fixes go in now, their checks (gates, browser sittings, reviews) are lined up
  and run in order; it is not read as leave to land an unvalidated fix.
- **M5: the default ion token is the NEWEST ONE FROM UPSTREAM** (CesiumGS `main`), not main's old one and not Neon's
  as such. The seat reads upstream's `Ion.js` and puts that value in the landing tree; the token text goes into no
  other file. **AN UPSTREAM PULL OR REBASE FOLLOWS** once all the branched work (Neon's tree, Codex's remainder, the
  trains) has landed: to be planned under `/upstream-sync`, after the landing, not before.
- **M6: the carve-outs stay out of the one-go landing and are each evaluated afterwards, one by one.** The maintainer
  wants `knip` and `jscpd` (offline, free, they find defects, duplication and bloat): they come in as their own small
  reviewed lane after the landing (dependencies reconciled in one batch), not dropped. The `GEMINI.md` edit is
  evaluated the same way.
- Not changed: quiet hours, the off-by-default rule and R-2026-12-05-M3, Charter 1.1.

### R-2026-12-05-M5 (maintainer, 2026-12-05, read at 14:52 EST, quoted): the default ion token is upstream's newest; an upstream sync follows the landings

The answer's second item, from the message copied under R-2026-12-05-M4: "2. We should get the newest one from
upstream. We honestly need to pull or rebase from upstream after we finish landing all of our branched tech."

The seat's reading: the default ion token is the NEWEST ONE FROM UPSTREAM (CesiumGS `main`), not main's old one and
not Neon's as such. The seat reads upstream's `Ion.js` and puts that value in the landing tree; the token text goes
into no other file. AN UPSTREAM PULL OR REBASE FOLLOWS once all the branched work (Neon's tree, Codex's remainder, the
trains) has landed: to be planned under `/upstream-sync`, after the landing, not before.

### R-2026-12-05-M6 (maintainer, 2026-12-05, read at 14:52 EST, quoted): `knip`, `jscpd` and the `GEMINI.md` edit are evaluated after the landing, one by one (lifted for five paths by R-2026-12-06-M12)

The answer's third item, from the message copied under R-2026-12-05-M4: "3. We can run all of these after and
evaluate them individually. I do like knip & jscpd because the provide a free offline way or finding issues and
reducing duplication and bloat"

The seat's reading: the carve-outs stay out of the one-go landing and are each evaluated afterwards, one by one. The
maintainer wants `knip` and `jscpd` (offline, free, they find defects, duplication and bloat): they come in as their
own small reviewed lane after the landing (dependencies reconciled in one batch), not dropped. The `GEMINI.md` edit is
evaluated the same way.

### R-2026-12-05-M7 (maintainer, 2026-12-05 about 16:37 EST, quoted): we make our own AgX tone mapper and tuning

In answer to the seat's AgX question (options `replace`, `replace-full`, `honest`, `hold`, with A/B charts sent
16:09). Verbatim:

> Does upstream have AGX? Either way lets just make our own awesome AGX toneamapper & tuning

The seat's reading. (1) Upstream has none: CesiumGS `main`'s `Tonemapper.js` lists REINHARD, MODIFIED_REINHARD,
FILMIC, ACES and PBR_NEUTRAL (read live at 16:38, and in the local `upstream/main` `95021cbc66` of 2026-11-13). (2)
The four options are replaced by one direction: an AgX-family operator that is ours throughout, with no constant
copied from another implementation, derived by our own generator from public colorimetry and parameters we choose,
tunable by a page, and judged by the maintainer on image pairs. (3) It stays opt-in; the default tone mapper is not
changed by this direction. (4) The licence-clean operator belongs to the one-go landing; tuning that is not ready does
not hold the landing.

### R-2026-12-06-M1 (maintainer, 2026-12-06 about 03:24 EST, quoted): one allowlist row for the context-spine fixture

The seat had four decisions open and, at the maintainer's request ("Prompt me with ... an explanation, good decisions,
and the recommendation"), put them as four questions with options. The answers, verbatim:

1. **The fixture** (the shader-read hygiene scan flags `Tools/context-spine/context-spine.spec.mjs`, which writes a
   fake shader path into a throwaway repo and reads nothing; the scan's allowlist is shrink-only):
   > Allow the fixture (Recommended)
2. **Disk space** (five finished clones of the one-go landing, araglas, aranuir, marhari, mallor, brand, hold about
   3.4 GB of build output; F: had 5.8 GB free):
   > Double check we have everything banked first then free
3. **The ocean** (Neon's rework of the enhanced-ocean shader; already opt-in on main through
   `globe.enableEnhancedOcean`; a page that turns it on gets Neon's version with no extra switch):
   > As delivered (Recommended)
4. **The model colour** (Neon's tree makes WebGPU decode glTF colour textures as sRGB as WebGL does; measured 13.3
   levels a channel from WebGL on main, 5.3 with the fix):
   > Keep the fix but queue and investigation pass as to why it draws them washed out. If we need to pad and update
   > the bit profile of the data in a shader before it renders then lets do that as the fix but I want to know why
   > we need to do that and if it is really a WebGPU specific reason core to WebGPU and not our project.
   >
   > So keep the fix, find out why, make them both render the same via a shader fix so they use the same data

The seat's reading (the seat's words, not the maintainer's).

- **M1.** ONE row for that one spec file may be added to `Tools/visual-regression/lib/shader-reader-allowlist.mjs`,
  with its reason. The allowlist stays shrink-only for everything else; this is not a general permission to add rows.
  A scanner rule that tells a written fixture from a read goes to the post-landing plan.
- **M2.** A conditional yes. First the double check, per clone: the lane's work is in a banked frozen patch whose md5
  matches, its reports and evidence are in the archive, nothing unique lives in the three build folders, and nothing
  is being served from them. Only then remove `Build/`, `packages/engine/Build/` and `packages/widgets/Build/` in
  those five clones, and nothing else. A clone that fails the check keeps its builds and is reported. The clones
  themselves stay; retiring them is a separate yes.
- **M3.** The seat's ruling stands: no second switch for the enhanced ocean; the main-against-Neon pair goes into the
  review document.
- **M4.** The fix stays in the landing. Owed: (a) an investigation that answers WHY main's WebGPU drew the colours
  washed out, and whether the cause is a property of WebGPU itself or of this project's code; (b) the direction for
  the lasting fix: both renderers are given THE SAME texture data and decode it THE SAME way in the shader, so they
  render the same; if that needs the data's bit layout padded or converted before it is drawn, that is acceptable,
  once the reason is known. The seat reads "queue" as: the investigation is queued now (read-only, it holds nothing
  up); the shader change that follows it is its own reviewed change with the full bar, not slipped into the one-go
  landing. The seat reports the mechanism to the maintainer before any such change is written.

### R-2026-12-06-M2 (maintainer, 2026-12-06 about 03:24 EST, quoted): the five clones' build folders are freed after a double check of the bank

The second answer of the message copied under R-2026-12-06-M1: "Double check we have everything banked first then
free".

The seat's reading: a conditional yes. First the double check, per clone: the lane's work is in a banked frozen patch
whose md5 matches, its reports and evidence are in the archive, nothing unique lives in the three build folders, and
nothing is being served from them. Only then remove `Build/`, `packages/engine/Build/` and `packages/widgets/Build/`
in those five clones, and nothing else. A clone that fails the check keeps its builds and is reported. The clones
themselves stay; retiring them is a separate yes.

### R-2026-12-06-M3 (maintainer, 2026-12-06 about 03:24 EST, quoted): the enhanced ocean lands as delivered, with no second switch

The third answer of the message copied under R-2026-12-06-M1: "As delivered (Recommended)".

The seat's reading: the seat's ruling stands: no second switch for the enhanced ocean; the main-against-Neon pair goes
into the review document.

### R-2026-12-06-M4 (maintainer, 2026-12-06 about 03:24 EST, quoted): the model-colour fix stays; find out why WebGPU drew washed out, then one shader fix so both renderers use the same data

The fourth answer of the message copied under R-2026-12-06-M1: "Keep the fix but queue and investigation pass as to
why it draws them washed out. If we need to pad and update the bit profile of the data in a shader before it renders
then lets do that as the fix but I want to know why we need to do that and if it is really a WebGPU specific reason
core to WebGPU and not our project." "So keep the fix, find out why, make them both render the same via a shader fix
so they use the same data"

The seat's reading: the fix stays in the landing. Owed: (a) an investigation that answers WHY main's WebGPU drew the
colours washed out, and whether the cause is a property of WebGPU itself or of this project's code; (b) the direction
for the lasting fix: both renderers are given THE SAME texture data and decode it THE SAME way in the shader, so they
render the same; if that needs the data's bit layout padded or converted before it is drawn, that is acceptable, once
the reason is known. The seat reads "queue" as: the investigation is queued now (read-only, it holds nothing up); the
shader change that follows it is its own reviewed change with the full bar, not slipped into the one-go landing. The
seat reports the mechanism to the maintainer before any such change is written.

The seat's note of 2026-12-06 05:03 EST on its own reading (the seat's words; no new answer from the maintainer). The
reading above says two things the seat then did differently, and this note corrects the record instead of erasing it.

- It says "The seat reports the mechanism to the maintainer before any such change is written." At 04:54 the seat
  dispatched the shader change into a clone (lane `onego-model-colour`, owner Lagduf) BEFORE that report had been
  sent. The reason: the investigation (scout Ufthak) found that the fix already in the landing tree declares an sRGB
  view format on EVERY texture the WebGL-compat stub allocates, which is valid only on a device with
  `core-features-and-limits`; so the landing itself would carry a likely defect on a compatibility-only device (not
  measured), and the change the maintainer ordered removes that line. Writing it in a clone lands nothing.
- What stands unchanged: the mechanism is reported in the seat's next message and in the review document; nothing
  lands before the maintainer has seen that document; the shader change carries the full bar (a behaviour spec on the
  real paths, inertness mutants, a separate verifier, the seat's own Edge measurement of WebGL against WebGPU).
- It says the change is "not slipped into the one-go landing". That stands: the change lands as ITS OWN COMMIT on top
  of the one-go commit, in the same push if it is sound by then, later if not. The suites and the pixel sitting run on
  the tip a page gets.

### R-2026-12-06-M5 (maintainer, 2026-12-06 04:06 EST, quoted): fourteen banked clones are retired now; the nine one-go lane clones after the landing

Context: the maintainer's message of 03:26 ("We have very little room on F: ... we must have a lot more clones that
need banked & retired"). The seat banked fifteen more finished seat-owned clones (harvest, replay equal, byte check),
re-checked Saturday's bank of the eight 12-04 clones, removed the build folders of five clones under M2 (3,349 MB),
and asked two questions in one dialog.

**Question 1 (verbatim).** "F: is at 7.7 GB free (3.3 GB of build folders already removed). 23 finished lane clones
that I own are now banked in the archive and byte-checked (each bank replays to the clone's exact tree): 9 one-go lane
clones of 12-05 (20.3 GB), the 8 clones of 12-04 (21.5 GB), and 6 older ones: gandalf-1117, shagrat-1117,
tauremornalome-1128, nenuial-1128, prisca-1203, togo-1203 (15.4 GB). Not on the list: the two live clones (jessamine,
caliondo) and Codex's and Antigravity's clones. Which of the 23 may I delete?"

**The maintainer's answer (verbatim, the option they chose):** "14 now, 9 after landing". The option's own text:
"Frees about 37 GB now: the 8 of 12-04 and the 6 older ones. The 9 one-go lane clones of 12-05 (20 GB) stay until
Neon's tree has landed, in case a frozen patch needs rework in its own clone."

The seat's reading: the yes covers exactly fourteen named clones that existed and were finished when it was given:
`borlad`, `dunhere`, `eldun`, `elphir`, `grimbold`, `hirluin`, `hurin`, `labadal` (all `-20261204`),
`gandalf-20261117`, `shagrat-20261117`, `tauremornalome-20261128`, `nenuial-20261128`, `prisca-20261203`,
`togo-20261203`. The basis is BANKED, not "fully landed": six of them hold lanes that never landed (train 5 material
and `pfix-c`), and their work lives on as the banked patches. The nine one-go lane clones of 12-05 are NOT covered:
they need the maintainer's word again after Neon's tree has landed (the answer names the condition, it is not a
standing yes). That word came as R-2026-12-13-M1.

### R-2026-12-06-M6 (maintainer, 2026-12-06 04:06 EST, quoted): the archive and the evidence stay on F:; Codex's clones are handled through Codex

**Question 2 (verbatim).** "The biggest space on F: is not in my clones. Codex's three clones hold 61.8 GB
(cesium-astra-20261120 alone is 29.7 GB, of which 27.7 GB is lane output; it landed as Batch 1698), and my own archive
(35 GB) plus old probe evidence in the main repo (24 GB) hold 59 GB. C: has 251 GB free. Shall I move the archive to
C: and leave a junction at the old path, so every tool keeps working and nothing is deleted?"

**The maintainer's answer (verbatim, the option they chose):** "Leave everything on F:". The option's own text: "No
move. I only retire clones. You handle Codex's clones through Codex."

The seat's reading: the archive and the probe evidence stay on F:. Codex's and Antigravity's clones are theirs to
retire, through the maintainer; the seat touches none.

### R-2026-12-06-M7 (maintainer, 2026-12-06 about 10:00 EST, quoted): the Cline session holds the seat and picks the order; a progress document is kept

Five answers to the seat in Cline (R-2026-12-06-M7 to -M11), written by the seat (Fable, in Cline: the seat's Claude
Code session reached its usage cap at about 09:45). Each answer is verbatim; the reading under it is the seat's. The
clock is that of the seat's progress document of that day, which holds the question each answer replies to.

"Yup you get the seat and you pick the order fable, lets rock and roll. Just make sure we keep a progress doc that we
update every 5 or so minutes". Reading: the Cline session holds the seat for the one-go landing and what follows it;
the order is the seat's (Batch 1717, Batch 1718, then the WebGL against WebGPU sweep, then upstream); the progress
document is kept as the work goes.

### R-2026-12-06-M8 (maintainer, 2026-12-06 about 10:40 EST, quoted): the Karma repair delta is reviewed by the seat as an adversary, then by the maintainer

"Lets review, personally and adversarially review the change and then present it to me as well so I can give a final
review". Reading: Cline has no second agent, so the seat reviews its own delta as an adversary and the maintainer's
review is the final one. It is not an independent review and no record calls it one.

### R-2026-12-06-M9 (maintainer, 2026-12-06 about 12:25 EST, quoted): a GLSL custom shader on WebGPU needs no switch

"A switch is fine but is there a reason we'd want a user to toggle the switch to run the conversion of the GLSL
customshader to WGSL? It seems like if they try to use a custom shader then that is enough of indication of desire to
use as any. Or was your description of the issue to vague?" Reading: a question with a stated leaning, and the seat's
decision under it: NO switch. A model's `CustomShader` with GLSL fragment text being translated and applied on WebGPU
is a correction (WebGPU catching up with WebGL), listed in FEATURE_INVENTORY.md B.12 and CHANGES.md. The seat read the
translator first: pending or failed, the model draws without the shader, as on Batch 1716.

### R-2026-12-06-M10 (maintainer, 2026-12-06 about 12:25 EST, quoted): no push for now (ended by R-2026-12-13-M2)

"Locally only for now". Reading: Batches 1717 and 1718 are committed on local main and not pushed until the
maintainer says so. The seat's landing scripts push, so they are not run as they are.

### R-2026-12-06-M11 (maintainer, 2026-12-06 about 12:25 EST, quoted): the tree may be frozen again with the Karma repair delta

"Yeah refreeze is fine so we can continue, if everything is committed and banked locally then we can keep going".
Reading: the Karma repair delta is accepted; the tree is frozen again with it, the gates and the three sittings run
again on the new tree, then the commits.

### R-2026-12-06-M12 (maintainer, 2026-12-06 between 14:32 and 14:44 EST, the option chosen): the carve-outs of R-2026-12-05-M6 that are in the frozen tree land with it

(No clock was read when the answer arrived; the seat's clock reads on either side of the question are 14:32:14 and
14:44:11.) Written by the seat (Fable, in Cline). The question and its five options were the seat's words; the
maintainer chose one option, so the "verbatim" below is the text of the option chosen, not a sentence the maintainer
typed.

The seat had found that tree `367df09abed8` (and both earlier frozen trees) still holds what M6 as recorded keeps out
of the one-go landing: the `knip` and `jscpd` devDependencies and four `audit:*` scripts in `package.json`,
`knip.json`, `migration_doc/DEAD_CODE_AND_CLONE_AUDIT_2026-12-04.md` with its README row, and the edit to `GEMINI.md`.
Options put: take them out and re-run the checks that read them; take them out and re-run everything; leave them in;
keep the tools and take out the `GEMINI.md` edit; hold the commit for the census attribution and the atmosphere-table
finding. **The option chosen, verbatim:** "Leave them in: land 1717 as frozen, M6 is lifted for these paths".

- **The seat's reading.** Batch 1717 commits tree `367df09abed8` unchanged. M6 no longer keeps these five paths out.
  Still true and to be said in the commit message: neither package is installed (the manifest declares them, no
  install was run or captured), and `GEMINI.md` points at `.claude/skills/context-spine-graphify/SKILL.md`, a file in
  neither tree.
- **Read as following from the choice, and NOT said by it:** the maintainer passed over the option to hold the commit
  for the census attribution and the atmosphere-table finding, so the LOCAL commit does not wait for either. Both stay
  open, are named in the commit message, and are settled before any push (the seat's plan of 12:56). If that reading
  is wrong, the commit is local and is taken back.
- Not changed: no push (M10), quiet hours, the seat's bar for the four logs of the second sittings.

The seat's note of 2026-12-13 (not the maintainer's words): the landing that followed differs from this plan, as
recorded under R-2026-12-13-M1. The work was put onto the CesiumJS 1.148.1 line first, so on main Batch 1717 is the
upstream merge, Batch 1718 the handed-over tree and Batch 1721 the seat's own delta; tree `367df09abed8` is banked
with its clone's retirement record, not a commit on main.

## Maintainer rulings of 2026-12-13 (R-2026-12-13-M1 … -M4)

Typed by the maintainer in the seat session on Sunday 2026-12-13; the times are the machine clock (`date`), US
Eastern. The ids are the seat's. Each quotation is verbatim; "the seat's reading" is not the maintainer's words. The
maintainer's directions of 2026-12-04 to 2026-12-06 are in the section before this one.

### R-2026-12-13-M1 (maintainer, 2026-12-13 about 12:50 EST, quoted): the nine lane clones are retired; then land first and validate after

"Double check all of the branches are safe to retire. Then lets bank a diff of all of the changes in those branches
before we retire them just so we have a backup copy. Then retire them." and, on the landing: "lets land the changes we
already have planned to land, then lets review and validate. After we will need to look at the latest work from Neon
and Astra but lets start with the easy stuff."

The seat's reading (not the maintainer's words):

1. The nine lane clones of 2026-12-05 were retired after a re-derived check of each against its banked harvest and a
   banked diff. The word covered those nine clones and no other.
2. The handed-over tree landed as Batch 1717 (the CesiumJS 1.148.1 merge) and Batch 1718 (the tree itself, squashed).
   Validation and the seat's repairs follow as their own batches; a red measured after the landing is repaired or
   carried with a row, never de-scored (Charter §1.1).

### R-2026-12-13-M2 (maintainer, 2026-12-13 14:39 EST, quoted): the landings are pushed, and the seat keeps pushing

The seat had asked whether to push Batch 1717 and Batch 1718, which it held under the word of 2026-12-06 "Locally only
for now". The maintainer's answer, verbatim: "Yes lets push. Then you have permission to keep pushing - I am on PTO all
week."

The seat's reading (not the maintainer's words):

1. "Locally only for now" has ended. The seat pushes each landed batch to `origin main` without asking again.
2. It is a permission to push landings. It is not a permission to push another ref, to force, to switch the account,
   or to skip a hook: the push guard runs on every push.

### R-2026-12-13-M3 (maintainer, 2026-12-13 14:39 EST, quoted): quiet hours are lifted until Monday 2027-01-11 07:00 US Eastern

Verbatim, from the same message: "Actually I am PTO from Dec 14th to January 10th 2027 so quiet hours are officially
lifted until January 11th 7 AM".

The seat's reading (not the maintainer's words):

1. From the ruling's own instant until Monday 2027-01-11 07:00 US Eastern, a commit or a push on a weekday between
   07:00 and 19:00 US Eastern is allowed. At that instant the rule of `CLAUDE.md` ("GitHub Quiet Hours") is in force
   again by itself; nobody has to restore it.
2. The lift is encoded, with this ruling's id and both ends as fixed instants, as one row of `QUIET_HOURS_LIFTS` in
   `Tools/landing-rules.mjs`. The push guard and the after-the-fact detector read that table, so no hook is skipped
   during the lift (compare R-2026-11-30-M3, where the hook had no lift switch). A row is added only on a maintainer
   ruling that names the period, and a row never outlives its end.
3. The maintainer is away for the whole period. The seat makes its own calls and records them; it keeps for the
   maintainer what only the maintainer decides (a clone's deletion, a default that flips after review, the account).

### R-2026-12-13-M4 (maintainer, 2026-12-13 about 16:57 EST, quoted): clones that are ready are retired once nothing is left to harvest

"double check any clones that are ready for retirement and if there is nothing left to harvest run the retirement"

The seat's reading (not the maintainer's words):

1. "Ready" was read as the seat's own three finished clones of the one-go landing
   (`cesium-lane-gandalf-20261206`, `cesium-lane-jessamine-20261205`, `cesium-lane-caliondo-20261205`), whose work
   landed as Batch 1721. Each was harvested whole (its tree as a patch against its head, replay equal), checked byte
   for byte against the bank and re-derived, and then retired at 17:25 EST. The record is
   `lanes-2026-11-13/clone-retirement-1213/THREE_DIFF_BANK.md` in the worker archive.
2. Not ready, and kept: the seat's landing clone and port clone of 2026-12-13, which were in use.
3. Not covered: the clones of the other agents. They stay theirs to retire (R-2026-11-28-M2, R-2026-12-06-M6); the
   seat reported their sizes and asked about the two largest by name.

## Maintainer rulings of 2026-12-18 (R-2026-12-18-M2 … -M10)

Typed by the maintainer in the seat session on Friday 2026-12-18; the times are the machine clock (`date`), US
Eastern, and "about" marks a time read from the session's order and not from the clock. The ids are the seat's. Each
quotation is verbatim, spelling included; "the seat's reading" is not the maintainer's words. Not yet in this file:
the directions of 2026-12-14 to 2026-12-17 and R-2026-12-18-M1 (the clone-retirement word of that morning), which are
in the seat record.

### R-2026-12-18-M2 (maintainer, 2026-12-18 about 17:35 EST, quoted): Antigravity's tree is handed over; review it adversarially, fix it, land it

"Neon just ran out of usage and Astra is pretty close to out of usage as well. Neon cherry picked a lot of what Astra
has done so far and has the changes that are closest to landing. [the path of Neon's handoff file] Lets review all of
the changes and review them adversarially, then lets make any needed fixes and land them on main."

The seat's reading (not the maintainer's words):

1. It is the hand-over word for the clone `cesium-lane-neon-20261214` (the contributor's cycles 1 to 14). The seat
   reads that clone and never writes in it. Codex's own tree stays parked.
2. It landed as Batch 1751.

### R-2026-12-18-M3 (maintainer, 2026-12-18 about 17:55 EST, quoted): one package, landed first, its features tested after

"One quick note, no sandbagging this! We should try to land this as one larger package then test individual features
touched by the changes after we land it."

The seat's reading (not the maintainer's words):

1. Before the landing the seat kept what the commit needed: the merge, one adversarial review pass aimed at landing
   blockers, the gates against main's known reds, a default-page identity row, and every new switch off.
2. Every feature-level finding became a row, and the per-feature review with the switch on follows the landing
   (`NEW-NEON-CYCLES-ONOFF-REVIEW-OWED` in `DEFERRED_WORK.md`).

### R-2026-12-18-M4 (maintainer, 2026-12-18 about 18:05 EST, quoted): review what the previous seat landed

"After we finish the landing, lets look over everything Opus landed over the past two days as well and do some
additional reviews"

The seat's reading (not the maintainer's words): a read-only review of Batches 1728 to 1750 after Batch 1751, and
fix batches for what it finds.

### R-2026-12-18-M5 (maintainer, 2026-12-18 about 18:15 EST, quoted): pipelines load asynchronously; a defective asynchronous form is repaired, not replaced by a synchronous one

The seat had said it would restore main's synchronous cloud shadow pipeline and file the contributor's asynchronous
form as a row. The maintainer, verbatim: "So we will fix the async issues and get this working async correct? The sync
version is just temporary? If not we are introducing a large amount of loading time from something that is suppose to
load async and WMTS style"

The seat's reading (not the maintainer's words):

1. Pipelines load asynchronously and progressively: the last good result stays in use until its replacement is ready,
   as a parent tile does.
2. When a review finds an asynchronous pipeline path defective, the repair is its failure path and its keep-last-good,
   in the same batch. A synchronous fallback is at most temporary and is said to be so.
3. The synchronous compiles still on main are named in `NEW-SYNCHRONOUS-PIPELINE-COMPILES-LEFT`.

### R-2026-12-18-M6 (maintainer, 2026-12-18 about 21:20 EST, quoted): the two cloud shader hash fixtures are recorded again, for Batch 1751

The seat had asked whether to record again the two cloud shader hash fixtures that still pinned the text of Batch
1750, or to land with their three tests red. The maintainer, verbatim: "Lets roll with repin."

The seat's reading (not the maintainer's words): the word is for Batch 1751 only: hash values only, computed by the
specs' own code paths, with the executed OFF and ON equivalence tests passing. A later change of cloud shader text
asks again, until the maintainer says otherwise.

### R-2026-12-18-M7 (maintainer, 2026-12-18 about 21:27 EST, quoted): the same place at the same epoch looks the same on two systems

"Yes the goal is the same location at the same epoch would look identical between two systems outside of random gpu
float drift or graphics settings."

### R-2026-12-18-M8 (maintainer, 2026-12-18 about 21:35 EST, quoted): a user who joins later sees the same view

"It also needs to work if a third user, after the first two users started advancing time, also wanted the same view at
the new epoch the first two users had advanced from the original one to the new current one. If the third user started
at the new current one all three should have the same view"

### R-2026-12-18-M9 (maintainer, 2026-12-18 about 21:45 EST, quoted): no cost, everything from the seed or from shared data, fine detail exempt

"This seed functionality must also not effect performance. Since nothing is random, everything is either procedurally
generated from the seed OR comes from shared data sources like open-meteo, everything that isn't a subtle variation
should be repeatable and predictable for a given location and timestamp. Including lightning strinkes." and "Each drop
or rain, each bubble of foam, or each snowflake does not need to be the same across multiple machines."

The seat's reading of M7 to M9 (not the maintainer's words):

1. Environment determinism is a goal. The picture at a scene time depends on one shared seed, that time and the place:
   not on when a session started, how fast or in what steps it advanced, or whether it jumped there.
2. Nothing that reaches a pixel reads a wall clock, a first-frame epoch or an unseeded random source. Per-particle
   detail (a raindrop, a foam bubble, a snowflake) is exempt.
3. The work is the row `NEW-ENVIRONMENT-SHARED-SEED-AND-EPOCH`; its first deliverable is a census of environment state
   by how much history each piece carries.

### R-2026-12-18-M10 (maintainer, 2026-12-18 23:37 EST, quoted): moonlight is on by default, and its strength follows the Moon's phase

The maintainer had asked "Okay, did we fix black night clouds?". They were not fixed: Batch 1751 landed
`atmosphericConditions.lighting.enableMoonLight` off, as it landed every new switch. The seat asked "Should moonlight
be on by default once the moonlit pictures pass?". The maintainer, verbatim: "Yeah moonlight should be on by default
but it should work with the phases of the moon which will modulate how much light is reflected onto earth"

The seat's reading (not the maintainer's words):

1. The default of `enableMoonLight` is `true`. This is the maintainer's route for a default-on switch whose readers
   are WebGPU only (volumetric clouds, the scattering-table sky and the ocean's reflection probe have no WebGL
   counterpart).
2. The strength of moonlight follows the Moon's integrated brightness against phase angle, a published photometric
   law, and not the lit fraction of the disc: a half-lit Moon gives about a tenth of a full Moon's light.
3. The flip carries the full bar of a default change. Other readers of the Moon's phase that scale light their own
   way are brought to the same law in a later batch, each with its own pictures
   (`NEW-MOON-PHASE-ONE-LAW-FOR-EVERY-READER`).
4. A Moon below the camera's horizon lights no cloud. This is the seat's rule and not the maintainer's words: the
   review of the flip found the clouds' lunar sky bounce lit by a Moon that had set, which a default-on light may not
   do. Batch 1752 applies it once a frame, where the strength is uploaded; the test for each cloud sample is a row of
   its own, because it changes cloud shader text.

## Maintainer rulings of 2026-12-19 (R-2026-12-19-M1 to -M5)

Typed by the maintainer in the seat session on Saturday 2026-12-19, under the same conventions as the section above.

### R-2026-12-19-M1 (maintainer, 2026-12-19 about 00:45 EST, quoted): the timing readings are taken again on a quiet machine

The seat had reported that the before/after browser run of Batch 1751 took its timing readings while five lanes
shared the machine. The maintainer, verbatim: "We should plan to run the tests again on a quiet machine."

The seat's reading (not the maintainer's words):

1. A timing verdict taken while lanes or other runs share the machine is a lead, never a finding.
2. After the lanes and the browser run have ended, with nothing else running, the default pages are timed again on
   both renderers in the probe's timing mode, on main before Batch 1751, on Batch 1751 and on the next landed tree;
   a reading over its band is repeated before it is reported.

### R-2026-12-19-M2 (maintainer, 2026-12-19 about 00:53 EST, quoted): compare our sky, weather and water with two public renderers, and keep improving

"I am having Astra do this as well but look over https://github.com/Fishypants/cloudscape &
https://github.com/Noniv/web-ocean for cloud, atmosphere, weater, water, etc improvements that we should be looking
at and comparing against our features and code. We want to keep figuring out ways to improve our features"

The seat's reading (not the maintainer's words):

1. Both repositories were read at a fixed revision by two read-only lanes and compared with our own lines; nothing
   was copied, and a constant of theirs is never taken as ours (R-2026-12-05-M7 holds for every tuning).
2. The result is a ranked list of candidates in the seat's record and in the post-landing plan. A candidate becomes
   a tracker row when its own lines in our tree have been re-read at the tip, and a lane when it is scheduled.
3. Codex makes its own comparison; the two lists are merged when both exist.

### R-2026-12-19-M3 (maintainer, 2026-12-19 07:01 EST, quoted): cloud shaders may be reordered where the benefit is proven

The seat had reported that Batch 1751 made the cloud pass about 62 % dearer on the quiet machine, and that the text
of a cloud shader may not change without the maintainer's word (R-2026-12-18-M6 was for Batch 1751 only). The
maintainer, verbatim: "You can reorder cloud shaders if you can prove why it would be a benefit"

The seat's reading (not the maintainer's words):

1. Cloud WGSL may be restructured (a computation hoisted, a branch put back, a block moved) when the benefit is
   measured: the pass's GPU time before and after on the cells the change touches, and the pictures shown unchanged
   or the difference stated.
2. A landing that carries such a reorder records the cloud shader hash fixtures it moves again and says so in its
   report. This item is the seat's inference; the maintainer has not said it.
3. A change to what the clouds compute is not a reorder. It goes to the maintainer with its measured difference.
4. Not used yet. The measurements of 2026-12-19 (`NEW-CLOUD-WIND-OFFSET-PER-SAMPLE-COST` in `DEFERRED_WORK.md`)
   found no exact reorder that recovers the cost; the form that would recover it moves sample coordinates at second
   order, so it waits for the maintainer.

### R-2026-12-19-M4 (maintainer, 2026-12-19 07:02 EST, quoted): the temp folder is to be clean

"Temp folders clean, for this is there anything still useful in the temp folder?"

The seat's reading (not the maintainer's words):

1. The seat listed what the temp root held and found nothing of use in it: nine scratch folders of one spec
   (9.73 GB in 458 files, the newest of 2026-12-18 02:32) and thirteen empty folders of another.
2. Those 22 folders were removed by a positive list at 07:06:53 EST, none refused. Folders of other programs, of this
   session and of the lane temp root were left where they were.
3. The word covers that removal and the seat's ordinary sweep after a push; it is not a standing licence to delete.

### R-2026-12-19-M5 (maintainer, 2026-12-19 07:56 EST, quoted): pause after Batch 1753 lands, for a restart

"Okay lets plan to pause after this batch lands. We will stop for a restart"

The seat's reading (not the maintainer's words):

1. Batch 1753 lands, and then the seat stops: nothing running, the machine slot free, the landing clone and the seat
   worktree clean on main and pushed, the sweep after the push run, and the seat's record saying where to resume.
2. The agents of the session cannot be continued after a restart; what they found is in their reports on disk.
3. Nothing new is started before the restart. The cloud cost of M3 is put to the maintainer as a decision and is
   taken up after it.

### R-2026-12-24-M1 (maintainer, 2026-12-24, quoted): no GPU until they say the other LLM is done

"Current Neon is still doing lots of rendering and A/B usage so lets not use the GPU for now until Neon runs out of
context, I will let you know if & when that happens."

The seat's reading (not the maintainer's words): no browser and no GPU run on this machine until that word. Hosted CI
runs elsewhere and is not covered. The seat's inference, wider than the quote: no build either, because the other LLM's
timings share this machine's processor.

### R-2026-12-24-M2 (maintainer, 2026-12-24, quoted): the second tree is reviewed from a frozen diff

"Neon is going to keep going - I am letting it run on. We just need to grab a diff and work from there. We can update
with a new diff later after we finish working through or current tasks."

### R-2026-12-24-M3 (maintainer, 2026-12-24, quoted): the new looks replace the old ones

"Lets run with replace, we can gather A/B screenshots after Neon finishes"

The seat's reading (not the maintainer's words): on a page that already uses a feature, the tree's new look of that
feature takes the old one's place, without a switch. Two inferences, wider than the quote: a page that sets nothing
keeps its picture, and the A/B pictures go to the maintainer before the visual parts land.

### R-2026-12-24-M4 (maintainer, 2026-12-24, quoted): the cloud speed-up lands, with fixes

"Yes land with fixes"

The answer to the open question of R-2026-12-19-M3 item 4. The seat's reading (not the maintainer's words): the wind
offset is carried on the ray (the `ray` form of `NEW-CLOUD-WIND-OFFSET-PER-SAMPLE-COST`), and it lands only with the error
seen from orbit repaired. The seat's own estimate of 2026-12-19 had read that error at 100 km only.

### R-2026-12-24-M5 (maintainer, 2026-12-24, quoted): reviews of the existing features, hosted checks, knip, water

"Yes, start those reviews and fix the GitHub checks and knip. Also double check our water and wave pattern are
continous and don't jump, cut, or loop every few seconds"

The seat's reading (not the maintainer's words): the first two reviews are 3D Tiles and the architecture, by reading only
while M1 holds.
