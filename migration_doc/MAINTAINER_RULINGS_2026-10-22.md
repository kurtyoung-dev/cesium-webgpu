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

## Maintainer rulings of 2026-11-30 (R-2026-11-30-M1 … -M6)

Recorded by the seat with the batch that carries them, copied word for word from the seat's decisions file
(`MAINTAINER_DECISIONS_2026-11-26.md` under `cesium-webgpu-worker-archive/lanes-2026-11-13/`). The maintainer
rulings between `R-2026-11-14-M3` and these are in that file and have not been copied here yet.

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
