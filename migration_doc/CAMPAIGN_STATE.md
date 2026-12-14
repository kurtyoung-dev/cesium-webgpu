# CAMPAIGN_STATE — the campaign-status authority

## 0. Now — read this section, then stop

Read this file with a Read limit of 45 lines: this section orients every reader, and the body (§1-§3) is for the records lead
and for a reader sent to one block. It names no tip, batch number or lane: those are in `git log` and in the W-waves block's
critical-path paragraph (line 995), which the records rounds keep current. It is rewritten in the same commit as any
campaign-level change ("How to update", line 1092).

**Precedence** (line 56): a campaign's queue row is the row-level authority, this file the campaign-level one, and a dispatch
board only a sequencing view; a maintainer ruling in `MAINTAINER_RULINGS_*.md` outranks all of them (newest file wins, newest
ruling within it: `CLAUDE.md` "Rules Files and Routing").

| Campaign or program | State | What holds or gates it | Rulings | Block |
| --- | --- | --- | --- | --- |
| C11 parity, correctness reds, scale | launched | exit gate C11-137, its certification held by the maintainer's ruling of 2026-07-23 until the W2-W8 body executes | 2026-07-23 | line 79 |
| C12 celestial appearance | launched; exit gate maximal | open until every C12-29 slice lands, S3 included (owned by C13-41) | R-2026-08-10-1, R-2026-08-14-1 | line 96 |
| C13 clouds, RTE, weather | executing; Gate B closed; Gates A, C, D open | v2.1 plan of 2026-09-12 | RULING-2026-08-06 R2 | line 139 |
| C14 ocean and wind | not launched as a campaign; much of its ocean scope (FFT spectrum, foam, vessel wakes, tides) landed through the water program on 2026-11-16 | the launch is held by R1 until C12 completes; what of its plan remains is not re-derived here | RULING-2026-08-06 R1 | line 361 |
| C15 Aurora / GSPLAT | Aurora planned, partly released; GSPLAT active | Aurora C15-03, -04, -07, -08 (and -06P, -07H) held by R4 until C12 closes; C15-01/02 released by R-2026-09-17-9, C15-05/06 by R-2026-09-18-1 | R4, R6, R-2026-09-17-9, R-2026-09-18-1 | lines 374, 402 |
| C16 comment remediation | launched; shards C16-09..12 partial | none | directive 2026-08-10 | line 489 |
| C17 celestial light transport | proposed, not launched | identity held | R-2026-08-10-7 | line 521 |
| C18 voxel, point cloud, splat | launched; waves V, P, A, S | wave S gated after C15-G8 | directive 2026-08-09 | line 529 |
| Wave DX (not numbered) | maintainer-directed wave in the research dispatch queue | the probe-kit harvest DX-108 runs as the probe-kit rounds of the W-waves block | R-2026-09-26-23 | lines 539, 568 |
| Gemini-audit fix plan | launched 2026-09-17, waves 0-6 | its own critical path | R-2026-09-17-1 … -8 | line 570 |
| Research dispatch queue | a dispatch order, not a status authority | meshlet track MS-00..26 held by gate M6 | queue §"Authority" | line 598 |
| Upstream sync, CesiumJS 1.148.1 | landed 2026-12-13 (1.145 on 2026-09-04) | of the 1.145 sync, legs 1b and 2; of the 1.148.1 sync, the WebGPU counterparts recorded as `UPSTREAM-1148-*` in `DEFERRED_WORK.md` | R-2026-12-05-M5 | line 757 |
| Cloud + water re-landing (W-waves) | launched 2026-10-21; the block's critical-path paragraph (line 995) is as of 2026-11-06 | landed since (`git log`): the water program, Codex's cloud weather playback, and the first batches of the handed-over Antigravity body (moves and off-by-default options) from 2026-11-29, in landing trains since 2026-12-01, and the rest of that body in one go on 2026-12-13 with every new feature off (`FEATURE_INVENTORY.md` B.12); the current order is the seat's git-ignored `_lane-out/seat/POST_LANDING_PLAN.md`; per-change PF legs deferred to a whole-product campaign | R-2026-10-22-1 … -15, R-2026-10-23-M1 … -M4, R-2026-10-24-M5, R-2026-11-06-M1, R-2026-11-30-M1, R-2026-12-05-M1 … -M4 | lines 808, 995, 1009 |
| Antigravity water program | its Wave 6.5 water landed on 2026-11-16; Antigravity has since handed over its remaining work, which landed in off-by-default batches and, on 2026-12-13, in one go with every new feature off | the seat's own browser review of a feature before its default flips; Antigravity's later work is under the seat's review | R-2026-10-30-M1, R-2026-11-06-M1, R-2026-11-30-M1; R-2026-11-28-M5 … -M7; R-2026-12-05-M1 … -M4 | line 1024 |

**Holds that bind every lane:** quiet hours and branch transparency (`CLAUDE.md`; §2, §3 here). Quiet hours are lifted until Monday 2027-01-11 07:00 US Eastern (R-2026-12-13-M3), and landings may be pushed to `main` on a standing permission (R-2026-12-13-M2). The doc archival hold of 2026-06-30 is
LIFTED for phase 1 only by R-2026-12-03-M2 (a later phase goes back to the maintainer), archive means a move under `archive/`, never a delete, and the rulings files and live queues stay in the root. Also binding: the housekeeping ASK list (R-2026-10-30-M4, lifted for
the seat's evidence output folder only by R-2026-10-31-M1); the standing principles that block work (line 1082: no performance win by removing, default-disabling, bypassing or degrading a feature, `SR-1`; no idle-soak FPS under request-render mode, `SR-9`).

**Open maintainer decisions:** the parked list of 2026-11-02 (line 1060): the old Gemini clone, the compile-floor calibration, the
PF-2 split (a ruling request; until ruled it fails), the PF-4 residency floor, the stopped-loop widget-frame audit, the account-synced plugins and the curation's hold set;
the integration plan's M-1 … M-6, a commit-subject cap and the proposed Principle 14 (same list); and the open asks of §3a (line 1158, "Still OPEN"): the 2026-08-02 stash decision and ask R-d.
Live branch, worktree and clone state: `git branch -a`, `git worktree list` and the clones `F:/Dev/GH/cesium-lane-*` (`/seat-duties` "Branch transparency"); `branches/ACTIVE_WORKFLOW_WAVE_2026-08-29.md` (§3a, line 1146) is the inventory as of 2026-09-02.

**Where next:** the seat reads this section and the W-waves block (lines 808-1081); a lane briefed on one campaign reads its block;
the records lead reads the whole file. Sections: §1 campaign status, lines 77-1099; corrections appendix, lines 1100-1128;
§2 quiet hours, lines 1129-1138; §3 branch transparency, lines 1139-1164.

---


**Authority as of 2026-09-02; supersedes the CLAUDE.md campaign section.** Ruled by
`R-2026-09-02-14` (`MAINTAINER_RULINGS_2026-09-02.md`): CLAUDE.md's "Active Remediation
Campaign" block reduces to a pointer at this file, and this tracked document — not the
gitignored one — is the **sole campaign-status authority** from here on (§1 below). This file
used to mirror `CLAUDE.md`'s GitHub-quiet-hours and branch-transparency HARD rules in §2/§3
(`HANDOVER_AUDIT_2026-08-09.md` FIX 1), because `CLAUDE.md` was then gitignored. It has been
tracked since Batch 1434 and is the one rules file for every agent (R-2026-10-30-M2), so §2/§3 now
point there instead of restating the rules.

**Precedence for §1, stated once because every block below relies on it:** a campaign's own
queue document (`QUEUE_*_CAMPAIGN*.md`) is the **row-level** authority — task status,
acceptance, dependencies. This file is the **campaign-level** authority — launched-or-not,
critical path, holds, governing ruling. Dispatch/priority boards
([`CAMPAIGN_PORTFOLIO_QUEUE.md`](CAMPAIGN_PORTFOLIO_QUEUE.md),
[`QUEUE_2026-08-29_RESEARCH_DISPATCH.md`](QUEUE_2026-08-29_RESEARCH_DISPATCH.md)) are sequencing
views only, refreshed on their own cadence and known to drift (see the corrections appendix). On
any conflict: queue row wins over this file, this file wins over a dispatch board. Above all of
them: a maintainer ruling in `MAINTAINER_RULINGS_*.md` outranks this file on a live dispute
(`DEFERRED_WORK.md:8872` — "the precedence is: maintainer rulings, then queue rows, then
CLAUDE.md/`CAMPAIGN_STATE.md`, then this file").

**Portfolio shape:** eight reserved campaign identities, C11–C18, one of which (C15) contains two
independently governed lanes (Aurora, GSPLAT). C14 and C15-Aurora are held; C17 is proposed and
unlaunched; the rest are executing or closing out (`CAMPAIGN_PORTFOLIO_QUEUE.md` §0).
[`CLOSEOUT_PLAN_2026-08-07.md`](CLOSEOUT_PLAN_2026-08-07.md) is that grouping's superseded
predecessor — a 2026-08-07 snapshot, substantially executed, kept only for history; on any status
conflict `CAMPAIGN_PORTFOLIO_QUEUE.md` and the row-level queues win.

---

## 1. Campaign status

### C11 — Parity, correctness-reds, and scale architecture

**Launched.** Open; governed by its own recorded wave order (`QUEUE_2026-07-18_CAMPAIGN11.md`).
**Critical path:** the `C11-137` C8-upstream-contract certification gate, ratified as the
campaign's dead-last exit gate — the deterministic focused/unit lane is the close bar, the full
real-scene suite is a recorded follow-up, not a close-blocker (queue §"EXIT GATE — `C11-137`").
**Hold:** `C11-137` certification is HELD by maintainer ruling (2026-07-23) until the W2–W8 body
executes. `C11-180` (WebGL async shader lifecycle) is PARTIAL — core + bounded fog-companion
scheduling landed, broader structural first-use variants remain (queue row `C11-180`). `C11-181`
(globe shader variant eviction/reference correctness) is **COMPLETE** — administrative close
2026-08-09, close authority `DEFERRED_WORK.md`, landed Batch 1063 `21c9489185`, 2026-08-20 (queue
row `C11-181`, line 2123) — see the corrections appendix; the prior CLAUDE.md text called this row
open and was wrong. The C11-163 CELESTIAL-WATER-REFLECTION epic is ARMED (`R-2026-08-28-10`), its
4 sub-decisions resolved (`R-2026-08-28-11`); slice 1 landed Batch 1271 (2026-08-29); slices 2/3
(star splat, S5a shadow map) remain open. Cloud/weather rows live in Campaign 13;
`C11-79/80/115-impl/160/161/175/176a/b/c` transferred to Campaign 12, IDs retained as aliases.

### C12 — Celestial appearance

**Launched** 2026-07-23 (`QUEUE_2026-07-19_CAMPAIGN12.md`). **Exit gate is MAXIMAL**
(`R-2026-08-10-1`): C12 stays open until every `C12-29` slice lands, including S3. **Critical
path:** `C12-29` S3 (canonically owned by `C13-41`, C13's queue) plus S5's final seven-lane
certification matrix. S3 was recorded COMPLETE/EDGE-VERIFIED 2026-08-12, then **VACATED** —
`R-2026-08-14-1` restored its `shadowContrastInvariant`/`refreshCostMeasured` gates and
`R-2026-08-17-7` flipped its machine-readable state `closed` → `reopened` (queue row `C12-29`,
"S3 CLOSURE VACATED"). **Latest ruling** `R-2026-09-02-5`: fund the S3 exit-condition-2
exposure-sweep discriminator first (Sonnet instrument + Opus review, then Edge); Option C of
`R-2026-08-10-1` (re-file S3/S4 as C13 rows, close C12, unblock C14, release the R4 aurora hold)
is the fallback if that sweep stays red. S4 is COMPLETE/EDGE VERIFIED (2026-08-12). `C12-33`
(Moon mip/LOD) is certified (20 Edge runs, 2026-08-24) with two residual maintainer debts (a
banking-schema gap, an unsigned countersign) — not machine work. **G1** (skybox fade) stays RED
at close by ruling, carried to proposed-C17 as `CLT-D10` (`R-2026-08-21-14`). **G3** (star-asset
upgrade): `R-2026-09-02-7` answers the queue's open `Q-77` — chroma/dust criteria are unreachable
by any bundled variant, so G3's red is by construction; the 4096-px skybox tier ships as an
opt-in externally-fetched asset via the resolution-policy seam, gated on a licence determination,
not installed as a bundled asset. Gates M-06..M-10 close under that ruling.

*[**Status added 2026-09-19** by the batch that carries this line. **C12 is OPEN.** The `C13-41`
exposure-sweep discriminator — leg (e), the re-run `R-2026-09-13-1` makes the S3 re-decision
conditional on — **was taken on 2026-09-19**, on the ruling's own tree `ea651de6d8` (Edge executor
Filibert; `R-2026-09-19-3`; the Batch 1518 deck-free repair as its only **instrument** overlay,
served-bundle
byte-identity asserted under `R-2026-09-19-1`). **Neither red trigger fired:**
`shadowContrastInvariant` is **true** at `shadowContrastRatioAtDeepest` **0.9893862265081094**,
inside **[0.97, 1.03]**, and the deck-free control lane **scored** —
`deckFreeControlStateIsolated` **true**, no deck-free structural reason. By the close-out plan's own
mechanical definition (*"Green: trigger 1 false **and** trigger 2 absent"*,
[`C12_CLOSEOUT_PLAN_2026-09-19.md`](C12_CLOSEOUT_PLAN_2026-09-19.md) §6) that is the ruling's
**GREEN** arm — *"S3 continues"*. **The gate as a whole is still FAIL, exit 1**, on
`deckPureRatioInBand` (`deckPureRatio` 0.6457892095024083 against the band 0.625–0.645), a
predicate the ruling names in neither trigger. **Option C of `R-2026-08-10-1` has NOT fired:** S3/S4
are not re-filed, **C12 is not closed**, **C14 stays blocked on C12**, and **nothing about the `R4`
aurora hold changes here** (`C15-01`/`C15-02` and `C15-05`/`C15-06` remain released by
`R-2026-09-17-9` and `R-2026-09-18-1`, untouched). Whether to exercise Option C anyway is the
**maintainer's** decision and no lane makes it. Why either figure moved between the banked tree and
this one has not been measured and is not explained here. Receipt:
`Tools/visual-regression/output/eclipse-cloud-response-2026-09-19/` (gitignored, seat tree); both
sweeps side by side in `RR-2026-09-13-E`
([`RULING_REQUESTS_2026-09-08.md`](RULING_REQUESTS_2026-09-08.md)).]*

### C13 — Planetary volumetric clouds, RTE, weather realism

**Launched / executing** since 2026-07-23 (`QUEUE_2026-07-23_CAMPAIGN13.md`); Gate B (planetary
correctness) CLOSED 2026-08-07 (Batch 866); Gates A, C, D open (`DEFERRED_WORK.md`
"RULING-2026-08-06", ruling R2).

**v2.1 plan ratified 2026-09-12** — see
[`CAMPAIGN_13_V2_CLOUD_QUALITY_2026-09-12.md`](CAMPAIGN_13_V2_CLOUD_QUALITY_2026-09-12.md); **twenty
decisions all ruled** (`R-2026-09-12-1`…`-12` plus eight defaults); **seven waves**, ≈92 rows.

**Critical path, corrected:** `C13-41` (C12-29 S3's canonical owner), reopened by `R-2026-08-14-1` —
its restored exit condition is the SOL-4 banked refresh cost plus the 1.0496
`shadowContrastInvariant` mechanism (queue row `C13-41`) — **and now first in the Edge queue**
under `R-2026-09-12-7`: the exposure-sweep discriminator (`R-2026-09-02-5`) takes the single Edge
slot after the P0-2 gate and **all cloud work is pure-Node until it returns**. Still C14's
transitive blocker (see C14 below). **The discriminator has returned once already** (added
2026-09-13): it ran as Éowyn job 2 leg 7 on **2026-09-03** at tree `fbea2028cc` and came back
**exit 1, GATE FAIL** — the CO-22 sweep was measured and **its direction matched while its level did
not** (measured above 1 at every exposure, the residue model below 1), `shadowContrastInvariant`
read 1.0341 against the band [0.97, 1.03], the deck-free control lane was BLIND (9 predicates
unscored) and `refreshCostMeasured` was FALSE. **A re-run on `ea651de6d8` is in flight** (executor
Bandobras, job 13c leg (e), banking to
`Tools/visual-regression/output/eclipse-cloud-response-2026-09-13/`), and **the maintainer's
re-decision under `R-2026-09-02-5` is OWED** — requested as `RR-2026-09-13-E`. Numbers and bank
paths: the `C13-41` row's execution stamp in
[`QUEUE_2026-07-23_CAMPAIGN13.md`](QUEUE_2026-07-23_CAMPAIGN13.md).
<!-- corrected 2026-09-16, R-2026-09-12-10 -->
*[corrected 2026-09-16, record round 5. The sentence above reads "**A re-run on `ea651de6d8` is in
flight** (executor Bandobras, job 13c leg (e), …)". **That re-run never happened.** Job 13c stopped
mid-leg (b) at the 2026-09-13 16:05 EDT wind-down; legs (c), (b3) and (e) were never run
(`STOP_CHECKPOINT_2026-09-13.md` §5). The maintainer has since ruled the re-decision **conditional on
that re-run** — `R-2026-09-13-1` — so neither arm of the conditional has fired and `RR-2026-09-13-E`
is still open. The `C13-41` row and the whole conditional are unchanged in substance; only the
"in flight" claim is retired.]*

*[**Status added 2026-09-19** by the batch that carries this line, superseding the "in flight" /
"never happened" pair above **as to fact only**. **Leg (e) WAS taken on 2026-09-19** — Edge executor
**Filibert**, fresh clone at **`ea651de6d8`** under `R-2026-09-19-3`, the Batch 1518 (`3e6feaae24`)
deck-free control repair as its only **instrument** overlay under `R-2026-09-19-1`, served bundle md5
`3873edb82e25a724e00800ecfb99c811` disk == served, banked to
`Tools/visual-regression/output/eclipse-cloud-response-2026-09-19/` (gitignored, seat tree) — not to
the `…-2026-09-13/` path the retired sentence named, and not by Bandobras. **Neither of
`R-2026-09-13-1`'s red triggers fired:** `shadowContrastInvariant` **true** at **0.9893862265081094**
(band [0.97, 1.03]; the banked 2026-09-03 sweep read **false** at **1.0341102079879674**), and the
deck-free control lane **scored** — `deckFreeControlStateIsolated` **true**, the nine unscored
predicates of the banked run down to **one**. On the close-out plan's own mechanical reading that is
the ruling's **GREEN** arm: **S3 continues**. **The run is still GATE FAIL, exit 1**, on
`deckPureRatioInBand` — `deckPureRatio` **0.6457892095024083** against the band **0.625–0.645** —
and `refreshCostMeasured` is still **unscored**, blinded by the readback-drain structural reason
(row `S3-N2-REFRESHCOST`). So `C13-41` **stays OPEN** and stays `reopened` in the machine-readable
ledger; **Option C has not fired and C12 is not closed**; `RR-2026-09-13-E` now carries both sweeps
side by side. Why the numbers moved between the two trees has not been measured and is not explained
here.]*

**Wave A (2026-09-11):** D1 (Batch 1466), C1 (Batch 1467), C2 (Batch 1468), and C3 (Batch 1471)
LANDED — **unchanged**.

**`C13-42a` LANDED 2026-09-12** (lane Minardil / reviewer Calimehtar / verifier HOLDS; patch
`4b5e96d3f1c322cd62ea2e78b92a2f06`, 15 files) as a staged **opt-in** adoption — a probe declares
`workBudgetMs` to get the lifecycle, and the **18** that declare none keep their pre-adoption
behaviour (`C13-42a-2` migrates them). The two cap sites are wired and `MAX_SERVED_RESPONSES`
is retired; the Edge job's leg 1 is now blocked on the **`C13-41` slot**, not on `C13-42a`.
`CHARACTERIZATION_THRESHOLDS` is **still null** until calibration captures run, so a first complete run
is CALIBRATION, not acceptance.

**Follow-ups and their order:** `C13-42a-3` **item 8 before** `C13-42a-2` (seat sequencing,
2026-09-12). *[corrected 2026-09-13: item 8 is no longer pending — it **CLOSED 2026-09-12 in Batch
1478** (`e69d3e4fc7`, lane L1 / Durin), so `C13-42a-2` and `C13-N01` stage 2 are unblocked. The
other seven `C13-42a-3` residuals remain OPEN. Ledger:
`DEFERRED_WORK.md:178-181`, `### NEW-C13-42A-RESIDUALS (C13-42a-3)`.]*

**Wave 1 of C13 v2 — the four Node-only lanes LANDED, 2026-09-12** (added 2026-09-13; this file was
last amended at Batch 1476 and did not carry them). Batch numbers, hashes and times are the git
commit dates:

| Batch | Hash | Committed (EDT) | Lane | Rows |
| --- | --- | --- | --- | --- |
| **1478** | `e69d3e4fc7` | 2026-09-12 14:09:11 | **L1** Durin | `C13-N08a`, `C13-42b`, `C13-42a-3` item 8 |
| **1479** | `beb08423b3` | 2026-09-12 15:08:27 | **L2** Telchar | `C13-N01` stage 1, `C13-N02`, the fleet-contract remediation |
| **1480** | `39283ec388` | 2026-09-12 15:16:28 | **L6** Yavanna | `C13-N09`, `C13-N04`, `C13-N03`, `C13-N04b` in part, `C13-N07a` held |
| **1481** | `9f3723b0b3` | 2026-09-12 15:30:28 | **L8** Eönwë | `C13-N32`, `C13-N36`, `C13-N46`, `C13-N34`, `C13-N48` |

**Still in flight, Node-only, frozen and reviewed but NOT landed:** **L3** (Ulmo — `C13-N10`,
`C13-N11` uniform plumbing, `C13-N20` predicate), **L4** (Manwë — `C13-N11` WGSL half, `C13-N20`,
`C13-N21`) and **L5** (Ossë — `C13-N22`). Each owes its named Edge leg **before** landing under
`R-2026-09-12-4`, and the landing order is HARD: **L3 → L4** (L4's WGSL reads uniform slots L3's
packer writes) and L5 after L3. **L7** (`C13-N06` pass 1) has not been dispatched: it *is* a
measurement, so it waits for the slot outright.

**L5 (Ossë) — `C13-N22`, the 1440 × 721 weather field — lands in the batch that carries this line (2026-09-19), completing the three frozen Wave-1 engine lanes after L3 (Batch 1493) and L4 (Batch 1504).** It lands as lane Moro's re-expression onto the tip (`osse-on-tip.patch` v3, whose engine and spec files are byte-identical to the reviewed v2, md5 `3910bf3b636ba386f3f189e5d352ff66`; the delta against the device-tested freeze `ba7a1c86aa94f72454ee158e0af0a179` is comment-only, proven twice independently, with the renderer byte-identical). **Edge leg 4 ran 2026-09-18** (executor Ferumbras; receipt `Tools/visual-regression/output/wave-end/c13v2-wave1-engine-legs-2026-09-18/L5/`) and is adjudicated **STRUCTURAL / LAND-WITH-LEDGER-NOTES** (Marmadoc; adversarial verifier Marmadas HOLDS), under the standard L4's legs set on 2026-09-17: the field is proven live on device and image-effective (43.18 % of cloud pixels change against a control byte-identical to BEFORE; no new antimeridian or polar artifact), and the recipe's spectral discriminator returned a **NULL** whose cause — the orbital march's concentric band family — is another open row's. *(Re-addressed 2026-09-19: that row is **`C13-N60`**, not `C13-N13`. The bands are not the march's step size: at this camera the shipped step is 26.04 m at the sub-satellite point and 751.76 m worst-in-disc against O7's 2 km bar, the family does not move when the step count is halved, and its period is uniform to 1.4 % in ln(eye-axis depth) while varying 17 % in cos(incidence). See `C13-N60`.)* **`C13-N22` therefore lands with its image-side acceptance explicitly OPEN and UNDISCHARGED** (its other named instrument, `C13-N05` IoU, does not exist — W2), re-homed as a **LOOK** under `R-2026-09-17-10` behind **`C13-N60`** (*re-addressed 2026-09-19 from `C13-N13`; under-determined after Edge Leg 1 — see the unlock rider in `DEFERRED_WORK.md` `C13-N13`*) — a contact sheet at the recipe's camera with a real EDR provider, no verdict and no threshold, and **no further Edge leg owed for the spectral statistic** (maintainer decision 2026-09-18, to be recorded as `R-2026-09-18-4`). **`C13-N13` is PROMOTED ahead of the remaining W2/W3 rows as the next cloud engine row** (maintainer decision 2026-09-18, to be recorded as `R-2026-09-18-3`). *(2026-09-19: the promotion was taken on the premise that `C13-N13` owns the band family; that premise is refuted and the family is now `C13-N60`'s. Whether the promotion moves to `C13-N60` is the maintainer's re-addressing and has not been taken.)* *[Seat decision S-8 (2026-09-26, recorded in the seat's rulings source sheet; the maintainer may reverse) SUSPENDS the promotion until Edge Leg 2 names the anchor of the tip's ring family, then moves it to a new row owning that family — `DEFERRED_WORK.md` `C13-N13`, "Promotion re-addressed".]* `PERF-C13-N22-WIDENED-WEATHER-RESOURCE-UNMEASURED` and `DX-REMOVEALL-DESTROYS-LAYERS-WHILE-TILES-STILL-HOLD-THEM` are filed alongside; the performance measurement is **required before `C13-N23`**, which carries it as an added dependency (maintainer decision 2026-09-18, to be recorded as `R-2026-09-18-5`). **Edge leg 1 and the wave-end gate remain owed, so Wave 1 does NOT close on this landing.** *(The block above listing L3/L4/L5 as "in flight, frozen and NOT landed" is superseded: L3 landed at Batch 1493, L4 at Batch 1504, L5 here.)*

**Edge leg 1 is OWED** and is the wave's first browser debt: the two cloud scenes' WebGPU baselines
from `Tools/visual-regression/scenes-cloud-pending.json` (tracked in Batch 1480, deliberately not
in `scenes.json`), `C13-N04b`'s first ladder run, one run of each of the four probes lane L2
repaired so their new watchdog bounds are calibrated rather than read off source, and the
`test-cloud-c13` mask-order rerun after a build (`C13-N58`).

**Wave-1 exit stays the manual three-step** permitted by `R-2026-09-02-3`: Batch 1481 made
`Tools/wave-end-gate.mjs` able to *reach* a receipt, but the first real receipt needs the browser
and is owed, so `C13-N48` is DONE-pending-first-receipt and no wave closes on the runner yet.

**Solo-row classification, Batch 1482** (`77789c120b`, 2026-09-13 12:53:15 EDT) — the companion
[`CAMPAIGN_13_V2_SOLO_ROWS_2026-09-12.md`](CAMPAIGN_13_V2_SOLO_ROWS_2026-09-12.md) and the handoff
page [`SOLO_WORKER_HANDOFF_2026-09-13.md`](SOLO_WORKER_HANDOFF_2026-09-13.md) classify every C13 v2
row for solo dispatch (**11 SOLO-NOW, 3 SOLO-AFTER-TEMPLATE** — one of which, `DX-84`, is already
specified in full, giving **12 dispatchable rows** — and **110 NOT-SOLO**) under seat rulings
`R-HANDOFF-1`…`-11`. **Classification only:** it launches nothing, rules nothing and changes no
row's disposition; the row-level authority stays the campaign queue.
<!-- corrected 2026-09-16, R-2026-09-12-10 -->
*[corrected 2026-09-16, record round 5. The counts in the paragraph above — "**11 SOLO-NOW, 3
SOLO-AFTER-TEMPLATE** … giving **12 dispatchable rows** — and **110 NOT-SOLO**" under
"`R-HANDOFF-1`…`-11`" — were **superseded the same afternoon** by the roster re-cut of Batch 1487
under `R-2026-09-13-8`: **156** distinct rows, **19 ASTRA-SOLO**, **2 GEMINI-SOLO**, **135
NOT-SOLO** of which **111** wait on a seat act, under `R-HANDOFF-12`, which supersedes
`R-HANDOFF-3`, `-7` and `-10`. The "classification only" sentence still holds.]*

**Batches 1485–1487 landed 2026-09-13** (added 2026-09-16 by record round 5; times are the git
commit dates). All three are Node-only and none is an engine landing:

| Batch | Hash | Committed (EDT) | Lane | What |
| --- | --- | --- | --- | --- |
| **1485** | `b466e7ca80` | 2026-09-13 15:41:45 | Curumo (reviewer Baran) | `C13-42f` Node half — the C13-42 god-ray metrics become computable from a capture; Edge acceptance still OWED |
| **1486** | `0e4b898129` | 2026-09-13 16:04:28 | Huan (reviewer Bereg) | `C13-N01` **stage 2, family batch 1** — the first eight cloud probes routed through the probe runtime; equivalence leg OWED |
| **1487** | `c325f858c3` | 2026-09-13 17:19:36 | Everard (critic Estella, reviewer Fastolph) | the **solo-roster re-cut** under `R-2026-09-13-8` |

**The 2026-09-16 audit and the direction it produced.** `ASTRA_WORK_AUDIT_2026-09-16.md` — landing
as a tracked `migration_doc/` document in Batch 1492 (2026-09-16), with its own README index
row — (synthesiser Hildigrim, from nine independent read-only audits, base `c325f858c3`) measured the
solo programme's output: **17 assigned-row packets across three clones** (Aldarion 8, Anarion 3,
Arien 6) plus four measurement/record units, and separately a **43-unit cumulative volumetric-cloud
preview** in a fourth clone. Its verdicts: **16 of the 17 packets land**, all Node-only and
tools-class, with **17/17 freeze md5s matching line 1 of their FREEZE file**; **`C13-N07a`'s partial
does not** and returns to a BLOCKED row (`R-2026-09-16-12`); and **the cloud stack is not landable
in any slice** — its head unit is RETURN by its own author, the dependency graph is one linear
chain, and 12 of the 43 units carry a RETURN. The stack's engineering is largely sound (RTE clean;
`ShaderDefine`/`ShaderDefineHi`/`ShaderSourceId` untouched; no TypeScript `any`; no
`Scene → Renderer/WebGPU` import; `tsc --noEmit` 0 errors over 2,258 files); **the deficits are in
the guards and the record**, and three of them need a seat act rather than a rework — 22 of Astra's
76 dirty paths are held by the three frozen lanes, `package.json:207`/`:209` were appended in-tree,
and the C16 cleanlist ratchet goes **18 REGRESSED / 6 files → 60 / 13** against a `main` that is
**already red** on that gate and on six `new-cap` eslint errors.

**The ruled direction is `R-2026-09-16-1`, Option A: the three frozen lanes land first, then Astra's
cloud stack rebases onto the result in a fresh clone.** Measured both ways: the three lane patches
stack on seat HEAD with **4 failed hunks, all `package.json` + `QUEUE`** — both already the seat's
union step — against **29 of 111 hunks rejecting** in the other direction; **16 of 26** union paths
resolve to "keep Astra's file"; and **six of the lanes' own acceptance specs are red inside Astra's
tree**. Eleven consequences of that direction were ruled in the same sitting
([`MAINTAINER_RULINGS_2026-09-16.md`](MAINTAINER_RULINGS_2026-09-16.md), `R-2026-09-16-2`…`-12`),
including one prerequisite that must land **before** Manwë's leg 3b runs (`R-2026-09-16-4`).

**Edge legs, under `R-2026-09-13-6` (engine legs first, amending `R-2026-09-12-7`'s tail):** **L3
Ulmo's Edge leg 2 started 2026-09-16 and is IN PROGRESS** — no receipt exists under
`Tools/visual-regression/output/wave-end/` at the time this was written, so no result is claimed
here. L4 Manwë's legs 3a/3b/3c and L5 Ossë's leg 4 follow, then L6's leg 1 captures its baselines on
the landed engine. **Edge leg 1 remains owed** (paragraph above), and two further browser debts were
added by the 2026-09-13 landings: `C13-42f`'s acceptance and `C13-N01` stage 2's equivalence leg.

**P0-2 is still OPEN.** Job 13c stopped mid-leg (b) on 2026-09-13: leg (a) variant smoke GREEN, the
`sample-height-from-3d-tiles` spot-check at settle 25000 **WebGPU 3/3 PASS and WebGL 3/3 PASS on the
fixed tree** — the P0-2 red is cleared on that tree — but the Sandcastle2 sweep's `webgl-h2` segment
was killed at ~241/686 and legs (c), (b3) and (e) never ran
(`STOP_CHECKPOINT_2026-09-13.md` §5; receipts under
`Tools/visual-regression/output/wave-end/wave-p0-2-2026-09-13/`). Because the close is a three-part
act (`R-2026-09-13-4`), the local branch `backup-inwindow-1405-1429-20260905` and the served sync
clone `cesium-lane-sync-1145-20260904` @ `5be896fe3a` both still stand.

**The solo programme's status as of 2026-09-16:** Astra's 16 landable packets land tonight under
`R-2026-09-16-10`; **the cloud stack is held for the rebase** behind the three lanes; and Gemini's
audit doc is held behind nine corrections (`R-2026-09-16-11`), with its `_lane-out/` archived to
`cesium-webgpu-worker-archive/lanes-2026-09-16/` rather than tracked.

**Astra's 2026-09-21 → 09-25 cloud stack: a HELD wave (added 2026-09-26, `R-2026-09-26-1`, `-8`,
`-9`) — superseded for this stack on 2026-10-22; the text after the correction is the 2026-09-26 record.**
*[Corrected by the records batch, 2026-10-24, seat ruling `R-2026-10-24-S12`: `R-2026-10-22-11` (MQ-C1) rules "Option A:
the 2026-10-21 directive supersedes R-2026-09-26-8 and closes the 10-08 MQ-A1/MQ-A2 for this program; the object is the
122-unit stack on the current tip, the old frozen stack and the 09-27 chain are archived". `R-2026-10-23-M4` (maintainer,
quoted): "Let Codex continue on its original branch for new cloud work while the seat re-lands the stack with Opus leads."
Its effect, as the rulings file records it: Codex (Astra) works in its own workspace/branch (`cesium-astra-20260926`
lineage) on new cloud work, the seat does not dispatch Codex onto the landing waves any more, and the seat re-lands "the
banked 138-unit stack wave by wave (W2..W12)" (R-11 writes 122 units and M4 writes 138; both are quoted as written). So
the held-wave order below (A1 → A3 behind P2) no longer governs this stack, and "No new cloud feature from Astra until A1
lands" is replaced by M4 for new work on Codex's own branch; the stack's status is the section "Cloud + water re-landing
(W-waves)" below, and the later statements of record rounds 8 and 9 that the wave "stays HELD pending P2" are history
in the same way. Rulings: [`MAINTAINER_RULINGS_2026-10-22.md`](MAINTAINER_RULINGS_2026-10-22.md).]* The next stack (81 files, 37 units) was audited read-only at `a76d42b3f8`, revised at `b263d8ac5e`
([`ASTRA_WORK_AUDIT_2026-09-25.md`](ASTRA_WORK_AUDIT_2026-09-25.md)) and is not landable as it stands;
the ruled direction returns it to Astra. **The Astra cloud wave — batches A1 → A2a → A2b → A2c → A3 —
is HELD pending P2, Astra's return** (strip, fix list, rebase in a fresh clone, re-cut), **and P2 waits
behind the seat's Phase-1 lanes:** the two remaining frozen patches (`angrim`, `pimpernel-ledger`), T1
(TaskProcessor, after W2-L11), ring Leg 2 and I-5's leg on a pre-Astra tree, E4 then I-5 then I-3
(`C13-N69`, which lands before Astra), and N60 / N61 / N13. **E4, the native 96/8 hang A/B, is a hard
gate before the wave's first Edge leg (E5).** *[Updated by record round 8: **E4 is DONE**
(`Tools/visual-regression/output/wave-end/c13-n69-e4-astra-ab-20260926/README.md`). The orbital 2048² multi-deck
96/8 cell hung the device at base and with Astra's stack (one run each); the orbital single-deck cell completed at
base (twice, byte-identical) and **hung with Astra's stack on its one run — a single-deck regression Astra's return
must answer**; the 1080p ground and flight cells completed on both. The wave stays HELD pending P2 on that basis. Of Phase 1, `angrim`
(W2-L11, Batch 1542), T1 (Batch 1544), I-5 (Batch 1543) and I-3 / `C13-N69` (Batch 1546, closed on its own leg)
have landed; `pimpernel-ledger` is still HELD; ring Leg 2 has run only in part (R0/R1, then Arm D on the budgeted
tree); N60 / N61 / N13 have not started, behind the maintainer's ring Q1/Q4.]* *[`pimpernel-ledger` lands, with its Edge Leg 1 riders and the W-1…W-7 corrections, in the batch that carries this line; ring Q1-Q5 are taken by seat decision S-8 (2026-09-26, recorded in the seat's rulings source sheet; the maintainer may reverse): the `C13-N13` promotion is SUSPENDED until Leg 2 names the tip family's anchor, the image witness for `C13-N60` is Leg 2's occlusion arm A6, and I-1 (`C13-N64`…`N66` reserved) runs next.]* No new cloud feature from Astra until A1 lands. Order and
batch contents: [`ASTRA_LANDING_PLAN_2026-09-26.md`](ASTRA_LANDING_PLAN_2026-09-26.md); authority:
[`MAINTAINER_RULINGS_2026-09-26.md`](MAINTAINER_RULINGS_2026-09-26.md).

**`AR-D13` answered** as full WebGL parity (`R-2026-09-12-8`); the WebGL workstream is
`C13-N15a`–`C13-N15d` (Wave 4) and WS-C2 (Wave 7).

**Authorship unchanged** — `R-2026-08-24-3` narrows without replacing the 2026-07-24 Option-B ruling:
Codex Sol may build bounded C13 instrument/harness work under an Opus lead with separate Opus review;
engine-semantic changes stay Opus-authored.

**Tidewater intake (2026-09-26).** The verified cloud findings of the 2026-09-26 tidewater review are filed as
worked references on their owning rows, `C13-N75`…`C13-N88` (queue §1 table, row text §11), plus a rider on
`C13-N49` for model and 3D-Tiles cloud-shadow receive; they change no owner, wave, hold or critical path.

**Ring Edge Leg 2 and lane I-1 (2026-09-26, recorded by record round 9).** Leg 2 ran all its arms and **did not name the
anchor** of the tip's ring family (no candidate survives at the registered tolerances), so seat decision S-8's
suspension of the `C13-N13` promotion **continues** and a Leg 3 waits as a **proposal for the maintainer**; lane I-1's
ring-family instrument landed as Batch 1559, closing `C13-N64`…`N66`, `C13-N72` and `C13-N74` (with limits stated) and
superseding `C13-N73` for dense frames, where the lattice limit stays open; its follow-ups, F-8 among them, are
`C13-N89`. P1.6 (`C13-N60` → `N61` →
`N13`) has not started, so the Astra wave stays HELD pending P2. Rows: `DEFERRED_WORK.md` `C13-N60` ("Edge Leg 2
appendix") and record round 9.

### C14 — Dynamic ocean & wind

**Not launched.** Ratified identity, ratified plan (`OCEAN_DYNAMICS_PLAN_2026-07-24.md`).
**Hold:** `R1` (`DEFERRED_WORK.md` "RULING-2026-08-06") binds the O5 "done" bar pragmatically to
C12 complete + C13 Gate B green; Gate B closed at Batch 866, so the sole remaining bar is **C12
completion** — which is transitively `C13-41` (see C12/C13 above). C11-137 certification and the
rest of C11/C13 do **not** gate C14 (`R2`).

**Tidewater intake (2026-09-26) — not a launch.** A working reference for much of the plan's W3 was found and filed
pre-launch as `C14-09`…`C14-15` in [`C14_READINESS_REVIEW_2026-08-28.md`](C14_READINESS_REVIEW_2026-08-28.md) §4, every
row waiting on `R1` (maintainer question MQ-T2), with the FFT compute and spectrum work as dated riders on the
`C6-FFT-OCEAN` follow-ups in `DEFERRED_WORK.md`.

### C15 — Aurora + Space Weather (two independently governed lanes)

**Aurora (`C15-01..08`): planned, research-verified, implementation not started.** `C15-00` is
complete (R4 endpoint spot-check executed 2026-08-06, queue §2a). `C15-01..08` are **HELD** by
`R4` until C12 closes; the queue document is explicitly not a launch ruling for these rows
(`QUEUE_2026-08-02_CAMPAIGN15.md` status block).

**Amended 2026-09-17 (`R-2026-09-17-9`, [`MAINTAINER_RULINGS_2026-09-17.md`](MAINTAINER_RULINGS_2026-09-17.md)):**
**`C15-01` and `C15-02` are RELEASED from the R4 hold and dispatchable as pure-Node lanes**, pending
dispatch. The ruling is a **named narrow override for those two rows** and says plainly that R4 condition
- C12 closure - is **NOT** met: C12 exit gate stays MAXIMAL (`R-2026-08-10-1`), its critical path is still
`C12-29` S3 via `C13-41`, and `R-2026-09-13-1` neither arm has fired because job 13c leg (e) never ran
(`RR-2026-09-13-E` open, `DEFERRED_WORK.md:2464`). It is **not** an exercise of Option C and pre-empts
neither arm. `C15-03`..`C15-08`, `C15-06P` and `C15-07H` stay HELD and come off by a later one-line ruling
once the contact sheet exists (`DX-105`). Sequencing onto the probe kit, and the `DX-101`..`DX-108` rows it
depends on: [`PROBE_KIT_PLAN_2026-09-17.md`](PROBE_KIT_PLAN_2026-09-17.md) section 5 and
[`QUEUE_2026-08-29_RESEARCH_DISPATCH.md`](QUEUE_2026-08-29_RESEARCH_DISPATCH.md) section 6a.1
(`R-2026-09-17-12`).

**2026-09-18 — `C15-01` is dispatched, frozen and reviewed under that release.** Lane Stoor built the
backend-neutral state packet and deterministic manual driver at
`packages/engine/Source/Scene/SpaceWeather/` on `1a2baeaa4a`: 18 Node tests homed in
`test-visual-regression-node`, a karma twin owed to the wave's Edge job, eleven mutants each RED.
Station 3 (Harfoot) returned **LAND-WITH-FIXES** the same day and the lane re-froze as v2 with all of
them applied — enum key widening removed, a step-hold test added that turns the reviewer's two
ordering mutants RED, and the geomagnetic-frame epoch made a validation requirement. Awaiting landing.
`C15-02` (lane Bucca) runs concurrently against the interface `C15-01` published.

**GSPLAT (`C15-G0..G8`, §6, ruling R6, 2026-08-06): ACTIVE, not under the R4 hold.** `G0` scoping
COMPLETE (Batch 863); `G1`–`G5` LANDED (Batches 868–895: harness → scene-logic extraction → first
real WebGPU splat pixels → WASM radix sort → spherical harmonics); `G6` PARTIAL (mechanism fixed
Batch 888/889, the row's own written multi-frustum exit gate has not executed); `G7` **ran for the
first time 2026-09-02** (Éowyn, first Edge job of the wave, `R-2026-09-02-1`/`-25`) —
STRUCTURAL/exit 3, two WebGPU reds filed as follow-on rows `C15-G7a`/`C15-G7b` (queue row
`C15-G7`); `G8` (terminal parity gate) PENDING, blocked on `G6`+`G7` closing. `G9` (tower
frame-variance mechanism) is **CLOSED as NOT REPRODUCED** (`R-2026-08-24-5`) — its harness stays
armed and unblocks G8's tower leg.

**Aurora row `C15-02` IMPLEMENTED 2026-09-18 (lane Bucca) — frozen for review, not
landed.** `R-2026-09-17-9` released `C15-01` and `C15-02` from the `R4` hold as a narrow
override; the remaining aurora rows `C15-03..08` stay held. `C15-02` delivers the
centred-dipole geomagnetic frame and the synthetic activity-dependent oval as pure CPU
Scene modules under `packages/engine/Source/Scene/SpaceWeather/`, with the row's four exit
discriminations asserted on output numbers and four inertness mutants red. The karma leg is
owed to the wave's Edge validation job; nothing renders an aurora until `C15-03`/`C15-04`.
Detail lives in the row and in `DEFERRED_WORK.md` under `EPIC-AURORA-SPACE-WEATHER`.

**2026-09-19 — `C15-05` and `C15-06` are RELEASED from the `R4` hold by `R-2026-09-18-1`**
([`MAINTAINER_RULINGS_2026-09-18.md`](MAINTAINER_RULINGS_2026-09-18.md)), a **second named narrow
override** of the same shape as `R-2026-09-17-9` and, like it, **not** an exercise of Option C and no
claim that `R4`'s condition is met. Both are **pure-Node** ingest lanes, started **after the CI fix
lands**, with their **fixtures re-captured first** — the queue's §2a schemas were measured
2026-08-06 against live feeds. **`C15-05` publishes its source-authority contract first; `C15-06` is
built against it.** Neither lane is dispatched. `C15-03`, `C15-04`, `C15-06P`, `C15-07`, `C15-07H`
and `C15-08` were left held by that ruling; `R-2026-09-19-5`
([`MAINTAINER_RULINGS_2026-09-19.md`](MAINTAINER_RULINGS_2026-09-19.md)) lifts the `R4` hold as part
of Option C, and the batch that executes Option C is what rewrites those six cells.

**2026-09-19 — `C15-05` IMPLEMENTED (lane Bodo); frozen for review, not landed.** Step 0 of
`R-2026-09-18-1` is discharged: the three products were re-fetched once each, the bytes frozen under
`Specs/Data/SpaceWeather/` with SHA-256 provenance, and every §2a schema compared field by field —
recorded as queue §2a-bis. The structural claims held; three figures §2a had recorded as single
observations moved (forecast lead 62 min not 94, non-zero cells 15,887 not 17,805, observed-Kp rows
60 not 56), and one fact §2a never measured turned out to contradict the brief's own premise: the
**360 OVATION pole duplicates disagree in the live product**, so a require-agreement rule rejects it.
The row ships the source-authority contract `C15-06` is built against
(`SpaceWeatherSourceAuthority.ts`) plus two normalizers and an off-hot-path ingest. **Nothing renders
from it** — `C15-03`, `C15-04` and `C15-07` are still unstarted or held — and the karma leg is owed to
the wave's Edge validation job. Status is lane claims until station-3 review.

**2026-09-19 — `C15-05` v2, both judgements in.** Station-3 review (Bowman) returned
LAND-WITH-FIXES with four proven fixes; the adversarial verifier (Briffo, `R-2026-09-11-1`) returned
REFUTED on six axes. Both agreed on what holds — the longitude-major formula re-derived cell by cell,
the pole finding that overrode the brief, the seam, the OVATION-vs-Kp non-double-count rule and the
property-read render path — and every refutation was in the ingest's lifecycle and clock. All eight
defects are fixed, each with a behaviour spec and an inertness mutant: the stop fence, the leaked
timer, the synchronous-throw escape, the fabricated poll clock, the two time-regression paths, the
unvalidated publish, the second zone-blind time parser and the negative sample. The contract gains
`latestOwnership()`, which `C15-06` and `C15-07` both need. Node 35/35 (suite 845/845), karma 27
specs owed to the Edge job, 21 mutants RED. Status remains lane claims until re-reviewed.

**2026-09-19 — `C15-05` v3, second round.** The adversarial verifier returned REFUTED a second
time, and the finding that matters is that **two of the three new defects were introduced by the v2
fixes**: the time-regression refusal added in v2 compared an incoming instant against a held one with
nothing bounding the held one, so a single future-dated payload wedged both products permanently
where the defect it replaced had been transient. The other two were a `stop()` raised inside the
tick's own synchronous transport call, which cleared nothing and then re-armed, and a rejection
reason whose own `toString` throws, escaping the cycle the fence exists to close. A surviving mutant
also showed the poll chain itself was unpinned: removing the tick's re-arm made the ingest one-shot
and every spec still passed. All are fixed, and the pattern behind them is addressed directly: every
guard, refusal, latch and early-return in the ingest now has a recorded answer to "what clears this,
and which spec proves the recovery", and the two that answered "nothing" are the two that were fixed.
The clock rule is stated as one named tolerance with its source, and it separates the two instants a
feed carries — an observation instant may lead the clock only by skew, a forecast instant leads it by
design. Node 43/43 (suite 853/853), karma 35 specs still owed to the Edge job, **36 mutants RED with
no survivor**. Status remains lane claims until re-reviewed.

**2026-09-19 — `C15-05` v4, third round.** The adversarial verifier returned REFUTED a third time
and recorded the lane as **converging: zero source defects in the ingest's core behaviour**, every
earlier reproduction closed but the two carried as dated follow-ups, and every recovery path in the
v3 sticky-state table load-bearing under mutation. The refutation was **spec coverage** — four
mutants survived all 43 cases, two of them erasing behaviours the row's Exit sentence names (the
ingest's own `polePolicy` option never had to reach the normalizer; the published packet's
provenance triple was read by no assertion in either twin). Both his cases are taken in both twins
and all four are RED. Station-3 returned LAND-WITH-FIXES with one finding, taken verbatim: the new
`.gitattributes` rule reached the fixture directory's sidecar README, which would then have landed
with the applying checkout's line endings. **Two source changes, one defect class — stale state
presented as fresh.** A snapshot's declared horizon is bounded at both ends, so a mistyped
`Forecast Time` year can no longer buy a year of trust; the capture is kept and published whole and
the bound is reported. And the owner is re-decided by the clock rather than only by a response: a
transport that never settled froze the published decision for ever (measured `ovation`/`fresh`
thirty days on), and each poll tick now re-resolves ownership at the instant it fires, republishing
only on a handoff. Node 47/47 (suite 857/857), karma 39 specs still owed to the Edge job, **46
mutants RED with no survivor**. Status remains lane claims until re-reviewed.

### C16 — Comment remediation & attribution

**Launched** by maintainer directive 2026-08-10 (`QUEUE_2026-08-10_CAMPAIGN16.md`). Audit
baseline: 6,450 violation blocks / 556 files (workflow `wf_c6df8ba5-f04`, HISTORICAL). Scope:
`packages/engine/Source`, `packages/widgets/Source` — comments become seamless with upstream (no
batch/campaign/tracker IDs; those live in commit messages and `migration_doc/**` only),
JSDoc-clean. **Shards `C16-09`..`C16-12` are all PARTIAL**, each with landed sub-shards and a
shrinking tail (queue ledger has per-shard detail). The three-way file hold on
`WebGPUPointCloudRenderer.ts`/`WebGPUBufferPointRenderer.ts` was released 2026-09-02
(`R-2026-09-02-4`); a same-day sub-shard took both to zero. **`C16-20`** (final gate) is PENDING
but certifiable in-repo from checked-in instruments (census=0, string-literal scan, build-docs,
this file's own update — see queue row `C16-20` for the full precondition list, which names a
CLAUDE.md/CAMPAIGN_STATE.md/README update as one of its own legs — this document discharges
that leg for C16-20). `C16-R1` (embedded-WGSL/string-literal blind spot) and `C16-R2` (`FORK-NN`
id class) are both ruled and landed.

**The tail is executing from the queue (added 2026-09-26, `R-2026-09-26-13` … `-22`).** Gemini's
2026-09-20 comment-and-documentation plan was audited and **not adopted**
([`GEMINI_PLAN_AUDIT_2026-09-26.md`](GEMINI_PLAN_AUDIT_2026-09-26.md)); the C16 tail runs from
`QUEUE_2026-08-10_CAMPAIGN16.md` as 13 serialised Node-only batches against `C16-09`..`C16-12`,
`C16-20` and `C16-21`, interleaved with the other landings. **Critical path: B0-tools first** — the
flavour-aware `comment-only-diff` (`R-2026-09-26-22`), gated on a green CI `guards` job, which
`b263d8ac5e` met; **no comment batch lands before it.** **No Edge slot** is used by the wave, **on
condition that B0-tools' flavour checks (U1a–U1e) are in force**; the wave-end gate then rides the next
scheduled wave-end Edge job. Authority: [`MAINTAINER_RULINGS_2026-09-26.md`](MAINTAINER_RULINGS_2026-09-26.md);
row-level status stays in the queue. *[Updated by record round 8: **B0-tools has LANDED** (Batch 1545),
so the critical path moves to **B1**, the first comment batch. By a new seat decision on B0-tools' verification, wider
than `R-2026-09-26-20`'s conditional fallback (recorded
in the rulings file's "Seat decisions taken on measurements after the sitting"), the four batches that edit comments
in shader files — B5a, B5b, B6 and B6-sky — **each carry a named Edge leg**; the rest of the wave stays off the Edge
slot.]*

### C17 — Celestial Light Transport (proposed)

**Not launched.** Holds the C17 identity by ruling (`R-2026-08-10-7`, "CLT epic renumbers to
proposed C17"); plan is `CELESTIAL_LIGHT_TRANSPORT_PLAN_2026-08-07.md`. Carries C12's G1
shell-extent question as `CLT-D10` (see C12 above). `CLT-B3` is a locally complete, authorized
bug-fix unit with landing + terminator-specific browser acceptance owed, tracked independently
of the full epic's launch state.

### C18 — Voxel, point cloud & splat modernization

**Launched** by maintainer directive 2026-08-09 (`QUEUE_2026-08-09_CAMPAIGN18.md`). Four waves:
**V** (verification honesty) — `V1` DONE, `V2` IN FLIGHT (browser closure open), `V3` PENDING.
**P** (point-cloud correctness) — `P1`/`P3`/`P4` PENDING, `P2`/`P5` IN FLIGHT. **A** (additive
adoption) — `A1..A6` PENDING, self-contained/dispatchable now. **S** (splat rows) — GATED
post-`C15-G8` (queue §4, ownership row); the sole exception is `C18-S0` (gsplat licence vetting),
DONE and ungated. C18 owns no C11/C15 row (`C11-13`, `C11-86`, `C11-100`, `C11-108`, the C11 W7
voxel cluster, and FORK-41 stay tracked where they are — queue §5).

### Wave DX — organisation, decomposition, tooling (not a numbered campaign)

Maintainer-directed wave inside
[`QUEUE_2026-08-29_RESEARCH_DISPATCH.md`](QUEUE_2026-08-29_RESEARCH_DISPATCH.md) (`DX-01`..
`DX-30`). Scope: probe-fleet runtime consolidation, decomposition of the eleven >1,000-line
WebGPU files, spec-home assignment, anti-re-accretion tooling, and this doc-truth sweep
(`DX-22`/`DX-23`/`DX-24`). Dispatch order (queue §"Dispatch order"): `DX-19` → `DX-20` → `DX-14`
→ `DX-01` → `DX-12` → `DX-13` → `DX-02` → `DX-06` → `DX-16..18` → `DX-07..09` → `DX-03/04` →
`DX-10` → `DX-21` → **`DX-22`, `DX-23`, `DX-24`** → `DX-27` → `DX-26` → `DX-25`. `DX-19`/`DX-20`
(branch and sibling-repo salvage) are DONE (Batches 1362/1363/1365) and are the current authority
for branch/worktree/sibling-repo state — see §3a below, which this wave's audit superseded.

**Added 2026-09-17 (`R-2026-09-17-12`):** section 6a.1 of the same queue carries `DX-101`..`DX-108` - the
probe kit (rig registry, image diff, metrics, capture seam, contact sheet, banking, fleet contract by
behaviour) and the fleet harvest-and-retire. No new file and no new campaign identity; the argument is
[`PROBE_KIT_PLAN_2026-09-17.md`](PROBE_KIT_PLAN_2026-09-17.md). Trigger: after waves 0-3 of the
Gemini-audit fix plan land. `R-2026-09-17-10` (visual acceptance) and `R-2026-09-17-11` (retirement:
archive first, delete later from a positive list) ungate `DX-105` and `DX-108`.

**Tidewater intake (2026-09-26):** eight DX candidates from the tidewater review (the Dawn kernel runner, per-device
pass timestamps, a sync-compile census, an uncaptured-error sink, a TAA acceptance probe, WGSL errors with a source
excerpt, a redundant-upload probe and four smaller engine leads) are filed in `DEFERRED_WORK.md` ("2026-09-26 —
Tidewater intake") with Wave DX as their suggested home; none is minted as a `DX-` id or dispatched.

**The 2026-09-26 lanes' DX rows (record round 9):** the day's lanes and legs returned DX rows filed in `DEFERRED_WORK.md` record round 9 —
the karma driver's two traps, two karma specs whose counts vary between runs, a Node pre-gate for spec-only karma lanes,
the contact-sheet CLI's usage traps, free memory falling to 0.59 GB during an Edge job while another lane's spec runs
were live, a clone tree that diverged from its frozen patch, and the editor's Playwright MCP configured for Firefox; each
carries a descriptive `DX-…` id, and none is numbered or dispatched. Per
`R-2026-09-26-23`, the probe-kit harvest (`DX-108`) is the seat's next programme once the three lanes it names wrap up.

### Gemini-audit fix plan — waves 0-6 (not a numbered campaign)

**Launched 2026-09-17.** The verified result of the external (Gemini) codebase audit is
[`GEMINI_AUDIT_VERIFICATION_2026-09-17.md`](GEMINI_AUDIT_VERIFICATION_2026-09-17.md); its rulings are
[`MAINTAINER_RULINGS_2026-09-17.md`](MAINTAINER_RULINGS_2026-09-17.md) (`R-2026-09-17-1` … `-8`), and its
rows are the dated 2026-09-17 section of [`DEFERRED_WORK.md`](DEFERRED_WORK.md) — 3 P0, 24 P1 and 136 P2
as thirteen class tables. **Critical path:** W0 (both red CI gates, one lane) → W1 (this record) → W2 (the
five one-line engine lanes, unblocked by `R-2026-09-17-4`) → W3, of which only the previous-frame RTE lane
needs the Edge slot and therefore queues behind the L4/L5 cloud legs (`R-2026-09-17-5`); W5 (instrument
scope, `C16-21`) is the highest leverage per line and needs no slot. **Holds:** `D7` (DrawCommand parity),
`D10` (the AR-090 chunk stack) and `D4` (a targeted second pass over the coverage gaps) are open and are
prompted by the seat before their waves. **Standing constraint for any reader of the archived corpus:** the
do-not-execute list in the rulings file binds, and the corpus itself is untracked and is not a premise.

**CI state, added 2026-09-18 (lane CI-INSTALL, Marroc).** W0's own root `package.json` `overrides`
pin made `npm install` refuse to run (`EOVERRIDE`), so **every job of `dev`, `deploy` and
`sandcastle-dev` has failed at its first step on every push from Batch 1498 to Batch 1512** and the
three gates W0 reported green have not been machine-confirmed since. The manifest fix and a guard on
the rule ship as their own batch; the first green install will surface whatever was already red at
Batch 1497, which is signal this plan has been missing rather than a new regression.

**CI state after CI wave 2's second tranche (2026-09-26, recorded by record round 9).** Batches 1549-1557 landed nine
spec lanes; hosted `release-tests` went from **45 FAILED plus the `ERROR` banner to 1 FAILED** and `coverage` from **39
to 2 FAILED** (runs `36257727602` → `36272051552`). The three failures left are two specs: one engine defect with no owner yet
(`NEW-BULK-VISUALIZER-CLUSTER-TOGGLE`, red in both jobs) and one Firefox-only spec from W2-L11's round 6
(`W2-L11-OPAQUE-ORIGIN-SPEC-RED-ON-FIREFOX`); `lint` and `node-smoke-test` stay the maintainer's CI wave-1 Q1/Q2. CI wave
2 is closed to within those two rows and the maintainer's questions (`DEFERRED_WORK.md` record round 9).

### Research dispatch queue — design-model perf, Earth-at-Night, meshlets

[`QUEUE_2026-08-29_RESEARCH_DISPATCH.md`](QUEUE_2026-08-29_RESEARCH_DISPATCH.md) is a **dispatch
order, not a status authority** (its own §"Authority"). The live status authority for every `Q-`
id is [`FIX_QUEUE_2026-08-27_AUDIT_FINDINGS.md`](FIX_QUEUE_2026-08-27_AUDIT_FINDINGS.md); the
campaign rows named above stay owned by their own queues. The meshlet/mesh-shading track
(`MS-00..26`) is **HELD** by ratified gate M6 until `C11-168`'s dense-tileset lane is satisfied —
not yet, per `QUEUE_2026-07-18_CAMPAIGN11.md` row `C11-168` ("W1 — PARTIAL / VALID CAUSAL
DEFICIT, ROOT CAUSE OPEN") — and its campaign placement (a Phase-8b wave vs. new Campaign 19 vs.
a C18 wave) awaits maintainer gate **M-16**; nothing about it is launched. Wave 1 of this queue (17 ruling-free/measurement-first rows) is mid-execution; its closure is the manual three-step permitted by `R-2026-09-02-3`. **That three-step ran 2026-09-03/04 (Éowyn, job 2 item 10, banked at `Tools/visual-regression/output/wave-end/2026-09-02/`) and NO STEP WAS GREEN, so the wave is NOT CLOSED under `R-2026-08-29-2`:** (a) variant smoke exit 1 — all three variant bundles absent from the served clone, nothing loaded; (b) the Sandcastle2 sweep exit 1 on both renderers — **0 of 338 certified either side**, because the ungenerated editor typings (`/packages/engine/index.d.ts`, `/packages/widgets/index.d.ts`) 404 on the app origin and the console-error gate fails every demo on that one 404; (c) capture-and-diff exit 1, summary FAIL (3 PASS / 1 FAIL / 6 NON_CERTIFYING), **though its cross-backend parity leg passed 10/10 at max 1.52 %** with `promotionPerformed: false`. The gate re-runs on a tree built with `npx gulp buildAllVariants` **and** the TypeScript-definitions step; until it does, the wave stays open. Two real WebGPU faults surfaced under step (b) and are filed as their own rows (`elevation-band-material`, `frustum-dev`); the baseline incompleteness under step (c) is filed separately. **No row's status is changed by this note.**

**Wave-end gate — batches 1379–1404 (2026-09-04, Éowyn job 3).** Under the same rule
(`R-2026-08-29-2`), distinct from the DX Wave-1 gate above: the wave that closed with Batch 1404
(1379–1404) had its wave-end gate run 2026-09-04 (Éowyn, standing Edge executor, `R-2026-09-02-1`,
job 3), on the pre-merge tree `e7360fa234` (Batch 1407), served-tree preflight PASS (disk md5
matches :8080/:8081/:8082/:8094 before and after every leg). Evidence directory:
`Tools/visual-regression/output/wave-end/2026-09-04/` (`SUMMARY.md` + one `README.txt` per leg).
Per step: **(a) variant smoke — GREEN** — `node Tools/variant-smoke-test.mjs` exit 0; dual /
webgl-only / webgpu-only all PASS, 0 console errors each, a rendered frame each. **(b) Sandcastle2
sweep, both renderers — RED (engine)** — both exit 1; **WebGL 332/338 certified** (6 failed: 4
`rendererGate` + 2 external-CORS-only); **WebGPU 323/338 certified** (15 failed: 3 GPU
validation errors — `display-conditions-dev`, `elevation-band-material`, `frustum-dev` — + 11
`rendererGate` + 1 external-CORS-only); the 12 unique `rendererGate` ids are **not yet classified**
harness-vs-engine — `AR-888` owns that measurement, and Éowyn's own leg verdict of "RED (engine)"
above is recorded as the executor's, not ratified here. Zero typings-404s on either renderer (the
2026-09-03 served-tree blocker is resolved). **(c) capture-and-diff — RED (baseline provenance,
not a rendering regression)** — exit 1, summary NON_CERTIFYING (scenes PASS 4 / FAIL 0 /
NON_CERTIFYING 6); **cross-backend parity itself is 10/10 PASS at max 1.484 %**, WebGPU error gate
clean, and the `globe-default` uniform darkening this same gate reported at 91.32 % / 91.22 % on
the job-2 run above is **gone** on this tree (PASS at 0.055 % / 0.011 %, meanLum 101.801/101.736
vs baseline 101.811/101.738); no baseline was refreshed (`promotion.performed=false`). **Per the
ruling's own terms — the wave closes only if all three steps are GREEN — this wave does NOT
close: (a) is green, (b) and (c) are not.** No row's status is changed by this note.

**Architecture-review dispatch view (2026-09-03).**
[`QUEUE_2026-09-03_ARCHITECTURE_REVIEW.md`](QUEUE_2026-09-03_ARCHITECTURE_REVIEW.md) is the dispatch
view for the architecture review — the rows produced from
[`ARCHITECTURE_REVIEW_2026-09-02.md`](ARCHITECTURE_REVIEW_2026-09-02.md) after the 2026-09-03 lens
re-run (its §3 survey blocks, §4 reversals, unowned §3 items, landscape gaps G1–G8, maintainer
decisions, Éowyn measurement rows). **Status authority unchanged:** the campaign queues,
`DEFERRED_WORK.md` and `FIX_QUEUE_2026-08-27_AUDIT_FINDINGS.md` keep every id they own; the new
queue launches, rules, schedules and funds nothing, and its `AR-` ids are add-only.

**Wave P0-1 (Batches 1415–1428): COMPLETE.** All five dispatched rows — `AR-002`, `AR-751`,
`AR-831`/`AR-833`, `AR-832`/`AR-834`, `AR-009` — met their Edge acceptance across Éowyn jobs 6–8
(`Tools/visual-regression/output/wave-p0-1-edge-2026-09-05/`, `-job7/`, `-job8/`); `AR-751` and
`AR-831`/`AR-833` needed a round-2 engine fix and `AR-009` needed two probe-only fix rounds before
their own Edge legs measured green. Row-level detail (root causes, batch numbers, measured numbers)
lives in `QUEUE_2026-09-03_ARCHITECTURE_REVIEW.md`'s own rows, not restated here.

**Wave P0-2 (Batches 1438–1442, catalog 1443): LANDED and PUSHED, 2026-09-05.** Five lanes under
tier-2 lead Haldan, each carrying `VERDICT: LAND` from its own Opus reviewer — `AR-757` (Aerin /
Bregolas, 1438), `AR-754` and `AR-001`'s non-polyline half (Uldor / Guilin, 1439), `AR-752` and its
newly minted measurement `AR-M38` (Ulfang / Edrahil, 1440), `AR-714`/`AR-715`/`AR-716` (Rian /
Belegund, 1441), `AR-890` with `AR-887` held (Huor / Hareth, 1442). **The Edge legs are OWED as
Éowyn job 9** — five probes, one job — so no row in this wave is fully accepted yet; `AR-887`'s hold
turns on leg 1, which has never been run at all. Two maintainer rulings, 2026-09-05: **R1** —
`AR-001`'s non-polyline half lands now, acceptance pending `AR-M01`, and `AR-837`'s "before `AR-001`
lands" clause is satisfied by taking the matrix's BEFORE leg on the pre-batch tree `08cb6fd4b2` and
its AFTER leg on the tip; **R2** — `AR-D09` DECIDED: implement `Polyline.disableDepthTestDistance`
on WebGL, minted as `AR-896`, with the 18 held WebGPU polyline sites landing after it as one batch.
Dispatched the same day: sync-parity wave **S1** (lead Hundar) and `AR-837` (lane Amdir, reviewer
Earwen). Row-level detail lives in `QUEUE_2026-09-03_ARCHITECTURE_REVIEW.md`'s own rows, not here;
the wave's process findings are `DX-61`–`DX-64` plus extensions to `DX-58` and doc-audit `G-31`.
Wave P0-2 engine rows are all MET (Éowyn job 12, 2026-09-10). The wave-end gate (Éowyn job 13,
`R-2026-08-29-2`) is INCOMPLETE: preflight PASS on `6483bc70bb`, variant smoke GREEN, Sandcastle2
leg NOT RUN (segment 1 reached 306/343 at settle 25000 with one external-CORS failure before the seat
stopped it for the machine restart; capture-and-diff and the settle control not started) — job 13b
owed. *[updated 2026-09-13: **job 13b RAN** 2026-09-11 22:13 → 2026-09-12 12:10 EDT on the Batch
1472 tree `5be896fe3a` and **STOPPED ON A RED**. Evidence:
`Tools/visual-regression/output/wave-end/wave-p0-2-2026-09-11/` (`README.md` +
`BISECT_sample-height.md`, gitignored, seat tree). Preflight PASS (disk md5
`7879c86c208f7330980d4d9f24c08b95` reproduced on :8080/:8082/:8094; all four variant bundles
present; typings served 200; `verify-built-shader-identity` exit 0). **(a) variant smoke GREEN**
(exit 0, all three variants, 0 console errors each). **(b) Sandcastle2 sweep RED (engine)** at a
disclosed `SANDCASTLE_SETTLE_MS=25000` — so its counts are NOT comparable to the 2026-09-04
baseline's 8000 — **WebGL 343/343 attempted with 4 failures** (3 external-CORS, 1 engine:
`webgpu-async-resource-monitor`, the one id `AR-888` had already classified NOT-harness);
**WebGPU 271/343 attempted, 4 failures all external-network, ZERO GPU-validation errors**, with all
three 2026-09-04 WebGPU validation faults (`elevation-band-material`, `frustum-dev`,
`display-conditions-dev`) and all three 2026-09-04 WebGL `rendererGate` demos now certifying; 72
WebGPU demos unrun because the blocking defect is demo 100 of half 2. **(c) capture-and-diff and
(b3) the settle control NOT RUN**; no baseline was refreshed and `--update` was never passed.
**Blocking RED: `sample-height-from-3d-tiles`, WebGPU.** A bisect was attempted and **abandoned on
measurement** — the failure presented as probabilistic and the known-BAD tip itself passed 1 of 3,
so seven earlier verdicts are retracted and bisection cannot discriminate a rate at honest cost.
**Root cause then proven directly by an instrumented engine lane** (Oromë, resumed as Azaghâl): on
WebGPU the `*MostDetailed` height queries route through the offscreen ray render, whose `PickDepth`
never receives a depth texture, so `getDepth` returns `undefined` for every point and
`clampToHeightMostDetailed` writes `undefined` per upstream's contract until `Cartesian3.pack`
throws — i.e. **the demo never worked on WebGPU and the observed "rate" was harness timing**, which
also retires the 2026-09-04 both-renderers certification of that demo. A second serialization cause
was measured (WebGPU bakes the projection into `mvpRelativeToEye` before any frustum slice exists,
and the orthographic pick camera makes the RGBA8 `czm_packDepth` a 30.15 m quantum). **The fix LANDED and was PUSHED as Batch 1483**
(`ea651de6d8`, 2026-09-13 13:28:13 −0400, 20 paths) — leads Oromë (root cause, checkpointed
before the 2026-09-12 machine reset) and Azaghâl (the fix), tier-3 Castamir. Reviewer Rorimac
returned LAND-WITH-FIXES and the adversarial verifier **Fortinbras HOLDS**: **27 WebGPU runs on the fixed tree with zero failures** against the
known-broken control's 0/5 at the same settle, accuracy re-measured at **mean 0.0025 m / max
0.0056 m over 30 points** versus WebGL (from 2103 m mean before), served md5 asserted equal to disk
md5 on every leg. Evidence:
`Tools/visual-regression/output/sample-height-webgpu/verify-fortinbras/` (gitignored, seat tree)
and `VERIFY_FORTINBRAS.md` in the lane's `_lane-out/`. **That verification also produced a gate
finding that is not about this defect at all** and is filed as `DX-95`: at
`SANDCASTLE_SETTLE_MS=8000` the **known-broken control tree scored a vacuous PASS** on this demo,
because a per-demo PASS in the Sandcastle sweep is the absence of a console error rather than
positive evidence that the demo reached its certified state. Until that is repaired, a PASS taken
at a short settle is not evidence the demo works.]*

**Wave P0-2, continued — the fleet-contract guard earned its keep on this very batch** (added
2026-09-13): Batch 1483's **first landing
attempt was REFUSED at the seat's `probe-fleet-contract` C2 gate**, because the lane's new probe
shipped without a watchdog and without a `finally`-scoped close — the same contract lane L2
repaired in Batch 1479 after it had been red for nine days. It was fixed, re-frozen and landed.
A guard that is repaired rather than annotated stops the next instance; this is the first measured
instance of that, and it is the argument behind `RR-2026-09-13-B`.

**Wave P0-2 — order from here** (added 2026-09-13; the fix is landed, the legs are not): **Batch 1483 discharged the engine
defect**, and the remaining P0-2 close inputs are the wave-end gate's **WebGPU leg (job 13c,
executor Bandobras, running on a fresh built clone of `ea651de6d8`)** — the leg-(b) remainder
including the 72 previously-unrun demos and the czml transient-CDN re-run — plus legs **(c)**
capture-and-diff and **(b3)** the settle control on that same tree → **P0-2 closes** → and only then does `C13-41`'s exposure-sweep discriminator take the single Edge slot
under `R-2026-09-12-7`, with all cloud work staying pure-Node until it returns — which is why C13
Wave 1's L3/L4/L5 Edge legs and Edge leg 1 are queued behind it. **P0-2 stays OPEN.**

*[Corrected 2026-09-19 by `R-2026-09-19-14`
([`MAINTAINER_RULINGS_2026-09-19.md`](MAINTAINER_RULINGS_2026-09-19.md)). **The sequencing sentence
immediately above — "P0-2 closes → and only then does `C13-41`'s exposure-sweep discriminator take
the single Edge slot" — is STRUCK.** `C13-41`'s discriminator **takes the slot on its own merits;
P0-2's remaining legs do not stand in front of it**, and the ORDER clause of the discriminator's own
brief is struck with it — that brief is re-issued, not reused, when the job is dispatched. The
sentence was stale on both halves and was measurably so before this correction: C13 Wave 1's L3, L4
and L5 Edge legs all **ran ahead of the discriminator** on 2026-09-16, -17 and -18, and six Edge jobs
have taken the slot since 2026-09-16 **without P0-2 closing**. What survives above is the
description of what P0-2 still owes — legs (b)-remainder, (c) and (b3) — and that **P0-2 stays
OPEN**; what does not survive is the claim that anything queues behind it. The written ordering of
the contended slot is §2b of [`C12_CLOSEOUT_PLAN_2026-09-19.md`](C12_CLOSEOUT_PLAN_2026-09-19.md).

**Extended 2026-09-19 by the batch that carries this line — and the correction above is now
demonstrated rather than argued: leg (e) WAS taken, and it took the slot on its own merits.** The
`C13-41` exposure-sweep discriminator ran on **2026-09-19** (Edge executor Filibert) on a fresh
clone at `ea651de6d8` per `R-2026-09-19-3`, with the Batch 1518 deck-free control repair as its only
overlay and served-bundle byte-identity asserted per `R-2026-09-19-1`. **P0-2 did not close first.**
It is **still OPEN** and still owes legs (b)-remainder, (c) and (b3) — so the discriminator did not
queue behind it, exactly as this correction said it need not. What the run measured, and what it
does and does not decide, is the dated status line in this file's C12 and C13 blocks; the receipt is
`Tools/visual-regression/output/eclipse-cloud-response-2026-09-19/` (gitignored, seat tree).]*

**Return and campaign state, 2026-09-10 (Batches 1449–1453 pushed).** The seat returned from pause
with Batches 1449–1453 landed and pushed to origin. Uncommitted seat work was relocated to
`F:/Dev/GH/cesium-astra-20260910` (seat worktree restored to clean Batch 1450, R3). Maintainer
rulings R-2026-09-10-1 through R-2026-09-10-8 established: D4 `previousViewProjection` tail rule
enforced universally (`AR-D12` DECIDED, `AR-067`/`AR-194` unblocked); D5 `RenderCommand` adoption
confirmed; Gemini 3.8 Flash High joins as tier-3 worker under `GEMINI.md` with Opus review and no git
writes (R4); governance updates adopted with the 34-doc archive sweep held (R5); the `Globe.js`
volumetric cloud default-on hunk held (R6); and 65 landed worker clones harvested to archive and
deleted (R7). In-flight lanes at the return: sync-parity wave **S1** (lead Hundar), **Uldor round 3**
(arrow-head profile parity repair, status landing), and **Amdir round 3** (matrix pick/visibility
instrument revision).

### Upstream sync — CesiumJS 1.145 and 1.148.1 (not a numbered campaign)

**LANDED.** The fork is synced to CesiumJS 1.145 at merge commit `33398505e6`, **Batch 1408**
(parents `e7360fa234` fork / `488b114e16` `upstream/main`, merge-base `6d5d8b1f07`), landed
2026-09-04. Verification: **Éowyn job 4, FIT TO FAST-FORWARD** (evidence:
`Tools/visual-regression/output/sync-1145-verification-2026-09-04/`); leg 1b (Sandcastle2 sweep) and
leg 2 (draped-polyline width gate B) remain owed, tracked as `UPSTREAM-SYNC-1.145-06`/`-07` items,
neither a RED against the pre-merge baseline.
[`UPSTREAM_SYNC_PLAN_1.145_2026-09-04.md`](UPSTREAM_SYNC_PLAN_1.145_2026-09-04.md) is the plan that
was executed, built from one aborted dry-run merge (32 conflicted files, 79 conflict hunks, 164
paths); the real merge resolved 33 conflicted files / 80 hunks (one file drifted between the dry run
and the landing). Its rows are the `UPSTREAM-SYNC-1.145-*` family in
[`QUEUE_2026-08-29_RESEARCH_DISPATCH.md`](QUEUE_2026-08-29_RESEARCH_DISPATCH.md), which carry
status — this file does not, and neither does the plan. `-00` through `-05` and `-08` are LANDED,
`-06` is VERIFIED (partial, see above), `-07` (the WGSL parity twins the sync opens) is OPEN with one
item closed (Penlod, Batch 1410, reviewer Gundor). Two maintainer calls the sync surfaced are
recorded as `M-26`/`M-27` in that queue's §8: the CLA-check migration (status quo/Google Sheets kept
in the merge) and extending CLAUDE.md's `ShaderDefine` add-only rule to the WebGL globe shader-set
key. Two procedural facts the plan established and the merge confirmed: the sync is the **one
sanctioned merge commit** against the otherwise squash-only landing rule (verified: exactly two
parents), and CLAUDE.md's sync-procedure `--theirs` default was **wrong for 13 of the 24 conflicted
`.js` files**, which the fork had converted to ES6 classes while upstream is still prototype-based
(plan §3) — worked around in this merge by the new `PORT-INTO-CLASS` class and guarded going forward
by the ES6-shape guard (`-08`, landed); **amending the procedure itself is still open as `AR-D23`.**

**Wave S1 (sync parity, UPSTREAM-SYNC-1.145-07): CLOSED.** All five lanes LANDED: L4 (Batch 1462),
L1 (Batch 1463), L2 (Batch 1465), L3 (Batch 1470), and L5 (Batch 1472). S1 is CLOSED except the Edge
legs (Éowyn job 15) which remain owed.

**2026-09-05 — Batches 1405–1429 re-landed under new hashes (redate, not a content change).** The
pre-push hook refuses an in-window commit date, so after the quiet-hours window the maintainer chose
to re-create Batches 1405–1408 (which re-created every later first-parent commit through 1429 too);
trees, messages and batch numbers are unchanged, only the 25 hashes are new — this section's merge
commit (`33398505e6`, was `ffb8161c08`) and fork parent (`e7360fa234`, was `40341305f4`) are the
re-landed values. The old→new map (25 rows) is banked at
`F:/Dev/GH/cesium-webgpu-worker-archive/scratchpad-2026-09-05/redate-map.txt`. **Rule going
forward:** a document that cites a landed commit's hash may only be written/edited after that
commit is pushed — a hash cited before the push is exactly the kind of citation a future redate
invalidates.

**1.148.1 LANDED (2026-12-13).** The fork is synced to CesiumJS 1.148.1 at merge commit `559b0e6a67`, **Batch 1717**
(parents `17823b9f79` fork / `3a48f70a49` upstream, merge-base `488b114e16`; 201 conflicted files, and 445 more that
both sides changed and git merged on its own). The resolution is the one Antigravity made in its own clone on
2026-12-07; the seat ran the merge again from the tip, met the same conflicts and set the result to that resolution's
tree. `Tools/upstream-shape-guard.mjs` found no file that was an ES6 class before the merge prototype-based after it.
What releases 1.146 to 1.148.1 bring (the `@cesium/core` and `@cesium/gltf` workspaces, the ES2022 build target, the
experimental vector primitives), and that a tree at this commit needs `npm install`, is in the commit's message.
**Owed:** the WebGPU counterparts recorded as `UPSTREAM-1148-*` in `DEFERRED_WORK.md`; a Sandcastle2 sweep and the
wave-end gate on the merged tree. No plan document was written for this sync: the conflict census and the parity
checklist stayed in Antigravity's clone.

### Cloud + water re-landing (W-waves) (not a numbered campaign)

**Launched 2026-10-21** (plan draft 1 of that date,
`cesium-webgpu-worker-archive/lanes-2026-10-21/cloud-cartography/CLOUD_WATER_LANDING_PLAN_2026-10-21.md`) under the
maintainer's rulings `R-2026-10-22-1` … `-15` and their addenda `R-2026-10-23-M1` … `-M4`
([`MAINTAINER_RULINGS_2026-10-22.md`](MAINTAINER_RULINGS_2026-10-22.md), which also tables the seat rulings S1-S16 and, from 2026-10-30, carries `R-2026-10-24-M5`).
`R-2026-10-22-11` makes the 122-unit stack on the current tip the program's object and archives the old frozen stack and
the 09-27 chain (C13's held-wave paragraph above carries the correction). Recorded here by the records batch under seat
ruling `R-2026-10-24-S12`. Rows: `DEFERRED_WORK.md` ledger intake 2 (Batch 1591) and "2026-10-24 — records batch"; landing
table: `WEBGPU_MIGRATION_STATUS.md` "Landing record (2026-10-23/24 …)"; from 2026-10-30 also `DEFERRED_WORK.md`
"2026-10-30 — records batch 3" and "… round 2", and the landing tables "Landing record (2026-10-29/30 …)" and "Landing
record (2026-10-30 — Batches 1608-1623 …)"; from 2026-10-31 also `DEFERRED_WORK.md` "2026-10-31 — records round 4" and
"… records round 5", "… records round 6", "… records round 7", "… records round 8", "… records round 9" and "… records round 10", and from 2026-11-01 "2026-11-01 — records round 11", "… records round 12" and "… records round 13", and from 2026-11-02 "2026-11-02 — records round 14", and from 2026-11-06 "2026-11-06 — records round 15", and the landing tables "Landing record
(2026-10-31 — Batches 1624-1628 …)", "Landing record (2026-10-31 — Batches 1629-1631 …)", "Landing record (2026-10-31 — Batches
1632-1636 …)", "Landing record (2026-10-31 — Batches 1637-1640 …)", "Landing record (2026-10-31 — Batches 1642-1643 …)", "Landing record (2026-10-31 — Batch
1646 …)", "Landing record (2026-10-31 — Batch 1648 …)", "Landing record (2026-11-01 — Batch 1650 …)", "Landing record (2026-11-01 — Batch 1652 …)", "Landing record (2026-11-02 — Batches
1654-1664 …)" and "Landing record (2026-11-02/06 — Batches 1665-1670 …)".
**Landed:** the water as Batches 1585/1586 (`16e093aef6`, `156509c929`, committed 2026-10-23 23:27 and 23:31 EDT; tree
`9e6bcfb7`; opt-in, the default globe unchanged); then, on 2026-10-24, W0 (1587), KT round 5 (1588), KT-2 round 3 (1589),
F-4 (1590), LEDGER-2 (1591), catalog A1 (1592) and W1, the cloud core and the three-word define registry (1593); and the
S11 layout-spec repair (1594, `b7d4af5889`). *[Updated 2026-10-30 by records batch 3:]* Then, on 2026-10-29, W2 as
Batches 1596-1602, 1604 and 1605 (`7f92e7bcb6` … `6b3b80f644`): Codex's nine units 3446, 3447, 3448, 3450, 3452, 3453,
3454, 3456 and 3457 as the round-7 cut, seven of them default moves that land on identity proof with their PF debt
recorded (`R-2026-10-24-M5`), and unit 3450 as cut with its orbital seam and sky hatching recorded (seat ruling S14), with
the seat's spec repair 1603 between them; and on 2026-10-30 the context spine and its probe-kit pieces from lane GWIP
(1606 `2da9f329de`, 1607 `a46ed8feeb`), whose governance text, the lane's third batch, was held for the maintainer and
then folded into the rules consolidation (Batch 1625, `R-2026-10-30-M2`).
*[Round 2 of records batch 3:]* On 2026-10-30, W3 as Batches 1608-1615 (`b6ba377c52` … `8fd1fa2673`): Codex's units
3458-3465 regenerated and re-cut over the W2 tip (Opus lead Erchirion, reviewer Amrothos, round 4 HOLDS,
`cesium-webgpu-worker-archive/lanes-2026-10-21/w3-cloud/_lane-out-20261026-1358-r4-HOLDS-30640b4b/REVIEW_AMROTHOS_P4.md:1`),
on its identity Edge job (executor Tarondor, verifier Calimehtar, HOLDS over BEFORE = main `6b3b80f644`) and a sunlit-window
Karma run at its tip (both durable in `lanes-2026-10-21/w3-cloud/edge-identity-20261029/`, `VERIFY_CALIMEHTAR.md:3` and
`KARMA_SUNLIT_KHELED.md`), with its PF debt recorded (`NEW-CLOUD-W3-PF-DEBT`).
**Salvage night (2026-10-30, outside the W-wave numbering):** the seat reviewed the twelve Antigravity water waves of
2026-10-29/30 read-only under seat ruling S17 (eleven REWORK, w5's stack REFUTED by construction among them, and w1c
REFUTED: twelve verdicts, one per review file; index
`cesium-webgpu-worker-archive/lanes-2026-10-30/GEMINI_WATER_PROGRAM_INDEX.md`), and its own Opus lanes re-derived on main
the parts the reviewers held, each separately reviewed: Batches 1616-1618 (geoid header, antimeridian seam, polar wind),
1619 (probe kit: FFT-ocean dial and the water and SSR rigs), 1620 (the metrics spec's standing red, fixed forward under seat
ruling S18), 1621 (the material water mask), 1622 (the Stockham inverse FFT behind a toggle) and 1623 (the DX sweep:
runner homes, the shader reader, the hygiene scan). The Antigravity program's path is set by `R-2026-10-30-M1` (below); of
the list's other decisions (`salvage-night/DECISIONS_FOR_MAINTAINER_2026-10-29.md`, B9-B49), B9-B44, with the groups
`-M2` … `-M4` name, are answered by `R-2026-10-30-M1` … `-M4`, and B45-B49 stay seat defaults or rows (corrected by
records round 4).
**Landing night, second half (2026-10-31, records round 4):**
- Landed: Batches 1624 (records round 3), 1625 (the rules consolidation: `CLAUDE.md` is the one rules file, `R-2026-10-30-M2`),
  1626 (W2 round 9), 1627 (the material water-mask seams) and 1628 (probe-kit acceptance cells), `fd3f08ebd7` … `5e684450f1`
  (`WEBGPU_MIGRATION_STATUS.md` "Landing record (2026-10-31 …)").
- The Antigravity hand-over is final: the per-wave fix list and `SEAT_TO_ANTIGRAVITY_2026-10-31.md` name the base clone
  `F:/Dev/GH/cesium-gemini-base-20261031` at `5e684450f1` (`cesium-webgpu-worker-archive/lanes-2026-10-30/gemini-fix-list/`).
- The kit's acceptance cells for the water waves now exist and ran on Edge (`E-FFT-ifft`, `E-C-chukotka`, `E-ID-2d`,
  `E-ID-cv`, the `window.onmessage` sentinel, the water cells without Sandcastle 2; Batch 1628).
- The material water mask's Edge acceptance PASSED (`NEW-WATER-GLOBE-MATERIAL-WATER-MASK`, after Batch 1627's seam fix).
- W2's orbital air-light anchor is decided (`R-2026-10-30-M2`) and pinned by W2 round 9 (Batch 1626); the sky hatching stays
  open (`NEW-CLOUD-W2-3450-SKY-HATCHING`, unchanged on the Edge leg).
**Probe-kit round 2 (2026-10-31, records round 5):** Batch 1629 (records round 4) and the probe-kit program's round 2,
Batches 1630-1631 (`fd732657b7`, `81dba26320`; lane Tar-Aldarion, reviewer Arthad), landed; the kit now measures the
inverse-FFT cost (PF-2 times the ocean compute chain: 0.13 ms Stockham against 0.33 ms ping-pong) and frames the 2D and Columbus
View identity cells on the whole map, and the 2D/CV WebGPU banding those frames show (`NEW-2D-WEBGPU-CONCENTRIC-BANDING`,
widened to Columbus View) is the next parity lane.
**Probe-kit round 3 and the 2D/CV banding fix (2026-10-31, records round 6):** Batches 1633-1636 (`b8026741dd` …
`6f328f950d`; lanes Aghan, Irimon and Manwendil, reviewers Findis, Irime, Hundor and Tindomiel) landed: the probe-kit round 3
closes the kit's own open rows (the capture seam split, PF-3's startup band, the weather clock pin, the manifest residuals,
the sentinel's second read, the water manifests), and the 2D / Columbus View WebGPU banding is measured and fixed: the rings were
the ground-atmosphere drape, which WebGPU now gates on SCENE3D as WebGL does, and on Edge WebGPU reads 2 px against WebGL in
both modes (`NEW-2D-WEBGPU-CONCENTRIC-BANDING`, closed). The seat's next lanes are the four Edge legs Batch 1635 owes (the
weather daylight leg with `--clock`, a water run sheeted, the second sentinel read, PF-3 on a quiet machine) and the planar ocean
taper (`NEW-2D-WEBGPU-OCEAN-HIGHLIGHT-FADE`); W4 below stands.
**Probe-kit round 4, the spine's landing hook and the rules-file diet (2026-10-31, records round 7):** Batches 1637-1640
(`f4851a0a3d` … `12d9bea471`; lanes Lalwen, Aerandir, Lenwe and Istarnie, reviewers Amarie, Nurwe, Serinde and Indilzar) landed:
the probe-kit round 4 fixes the budgets, exit codes and bands its round-3 Edge legs measured wrong, the context spine refreshes
itself after every landing, and `CLAUDE.md` is a 43 KB core with six on-demand skills. Two Edge legs measured the round: KIT3
settled three of Batch 1635's owed legs (the weather-map clock pin, the sentinel's second read, the water manifests) and failed the
fourth (PF-3 on WebGL 2D, repaired by Batch 1638, its Edge leg owed); the W3 daylight job ran and closed the W3 weather-probe leg
(both probes exit 0 on both arms at a pinned daylight clock) and re-attributed the weather-map OFF instability away from W3 (BEFORE
moves 99 % too). Next are the Edge legs Batch 1638 still owes and the maintainer's decision on the 32 KB rules target
(`DX-RULES-DIET-2`); the Antigravity water program and W4 below are unchanged.
**Probe-kit round 5 and the engine-code-standards move (2026-10-31, records round 8):** Batches 1642-1643 (`82b8f29e26`,
`7399ee05ad`; lanes Findekano and Curufinwe, reviewers Findarato and Nolofinwe, both HOLDS-WITH-FIXES with text fixes only)
landed: the probe kit closes what its round-4 Edge legs and reviews left open (the weather-map first-frame guard and pin dials,
the E-W weather-state cells as tracked kit cells, PF-3's ceiling on the median, one shared lingering-close exemption, the
dive-gate step piece, two spec splits and the provisioner's decomposition), and `CLAUDE.md` is a 34 KB core with a seventh
skill, `engine-code-standards`, the maintainer's middle path (`R-2026-10-31-M2`). The KIT5 Edge leg's Phase 1 measured the kit:
no black first frame in 9 runs, the OFF deck byte-identical run to run with all three pins and within 23 px with the two
cloud pins (so `NEW-CLOUD-W3-WEATHER-MAP-OFF-INSTABILITY` passes to the cloud program), and the E-W cells at 0 px on WebGL against
the banked frames; it also measured two new weather-map reds, recorded unattributed. Its Phase 2 (the two performance cells on a
quiet machine) ran in the seat's quiet window and completes the leg (records round 9): PF-3 reads within on both renderers
under the median ceiling (`DX-KIT-PF3-STARTUP-CEILING-WEBGL` closed, measured); the E-W red of records round 7 is a
`compileTotalMs` red, relabelled, and does not repeat on the quiet tip; the same build run twice moved `compileTotalMs` by up
to +56.0 %, filed unattributed (`NEW-CLOUD-EW-HDR-COMPILE-SAME-BUILD-RED`) with its kit band row; and the 15 % WebGL startup
floor reads inert in the probe (`DX-KIT-PF3-WEBGL-FLOOR-INERT-IN-PROBE`). The maintainer also ruled the evidence curation
(`R-2026-10-31-M1`), after every landing is in. The
Antigravity water program and W4 below are unchanged.
**Probe-kit round 6 (2026-10-31, records round 10):** Batch 1646 (`b680648f1b`; lane Arakano, reviewer Angarato, P1 and P2
REFUTED, P3 HOLDS) landed: the probe kit closes the five rows its KIT5 Edge leg and records rounds 8-9 opened (the 15 % WebGL
startup floor reaches the landing probe with its origin named, a flagged provisional compile-total floor, the weather-map runs
kept side by side with a capture manifest, report-relative frame paths with a `base-frames-missing` read, water cell 1f at one
canvas size with the chrome stripped), and the provisioner copies the skills tree. The KIT6 Edge leg measured it in both phases
(Phase 2 in the seat's quiet window): four of those rows and the provisioner row close, the compile floor stays provisional (it
did not apply on the two HDR arms, whose two-repeat bands were 103 % and 167 %) with its calibration leg owed, and the KIT5 console
message on water cell 1f is attributed (a Chromium notice and a debug-pragma diagnostic; not an engine defect). It also measured
reds, recorded unattributed: the unpinned daylight weather-map `on-carves` on 3 of 3 runs, the offline-globe `on-dense` red
reproduced and following the offline-globe arm, PF-1 and PF-4 `over` on `E-W-ground-hdr|webgpu` against the same build, and a
one-repeat WebGL PF-3 over its 15 % floor; with kit rows for the PF-4 allowance and the first PF arm after a server start. The
Antigravity water program and W4 below are unchanged.
**Probe-kit round 7 (2026-10-31, records round 11):** Batch 1648 (`e39af3c0ac`; lane Hador, reviewer Narmacil, P1 REFUTED, P2
HOLDS) landed: the probe kit closes the seven rows the KIT6 Edge leg and records round 10 left it (a CPU warm-up before a landing
PF run's first page, a summary that marks provisional floors and contended, not-run and substituted-frame lines, a flagged 40,000
B PF-4 residency floor, five dive-gate cells from rigs, the water-cells spec split, a reader fallback for banked absolute frames,
and a provisioner that copies only tracked skill files). The KIT7 Edge leg measured it in both phases (Phase 2 in the seat's quiet
window, 2026-11-01): the water split and the provisioner row close, and the banked-frames row closes as measured (8 of 8 arms);
the warm-up records how it ended on every PF arm, yet the first arm after a server start still read contended
(`DX-KIT-WARM-UP-THRESHOLD`); the marks print, with a residual on contended PF-3 lines; and the five dive-gate cells measure
nothing yet, every page NOT RUN `globe-height-undefined`; the code-read lead is that the probe never runs
`Scene.initializeFrame()` (`DX-KIT-DIVE-GATE-NEEDS-INITIALIZE-FRAME`, a kit row). The compile-floor calibration ran (six repeats per HDR arm, contention
clear): `compileTotalMs` moved up to 2.0x within one arm against under 12 % for the first cloud frame, and the PF-4 same-build
range reached 61,900 B against the 40,000 B floor; the numbers are recorded under `DX-KIT-COMPILE-FLOOR-CALIBRATION-LEG` with the
seat's recommendation for the maintainer, whose decision it is. Reds, recorded unattributed: `on-carves` failed 3 of 3 again, and
`E-W-ground|webgpu` read PF-1 p50 `over` against the same build (`NEW-CLOUD-EW-GROUND-WEBGPU-PF1-P50-SAME-BUILD-RED`); the KIT6
one-repeat WebGL PF-3 red and the KIT6 `E-W-ground-hdr|webgpu` PF-1 / PF-4 red were re-measured within. The Antigravity water
program and W4 below are unchanged.
**Probe-kit round 8 (2026-11-01, records round 12):** Batch 1650 (`62eea22f49`; lane Hyarmendacil, reviewer Aldamir,
HOLDS-WITH-FIXES) landed: the landing probe's settle frames and dive placement run `Scene.initializeFrame()` as the widget does,
the dive-gate rigs pin a daylight instant read back as `clockHeld`, an unmeasured PF row gets its own Marks line, a PF run primes
its first page once unmeasured and records the contention basis, and the landing-runtime specs move to a new runner key,
`test-visual-regression-node-c`. The KIT8 Edge leg measured it in both phases (2026-11-01, Phase 2 in the seat's quiet window):
the five dive-gate cells measure, 20 of 20 `:dive-gate` PASS with every globe height in its window, so
`DX-KIT-DIVE-GATE-NEEDS-INITIALIZE-FRAME` and `DX-KIT-DIVE-GATE-CELLS` close as measured; the identity cells read byte-identical to
their banked frames under the widget frame; the summary-mark row closes as measured. After a fresh server start the prime ran and
the WebGPU arm read clear, but the first measured page, a WebGL one, read 83.75 % CPU and that arm read contended
(`DX-KIT-WARM-UP-THRESHOLD`, open). Reds, recorded unattributed: on the same build `E-ID-cv|webgpu` read PF-1 and PF-2 `over`,
PF-2's frame average bimodal per page across KIT6-KIT8 (`NEW-WEBGPU-EID-CV-PF1-SAME-BUILD-RED`,
`NEW-WEBGPU-EID-CV-PF2-PASS-COST-BIMODAL-RED`); two dive-frame findings go to the water and globe owners. The Antigravity
water program and W4 below are unchanged.
**Probe-kit round 9 (2026-11-01, records round 13):** Batch 1652 (`f52ff6bef5`; lane Herubrand, reviewer Fastred, P1 REFUTED on
the PF-2 item under Charter 1.1, P2 HOLDS) landed: a landing PF run primes its first page again until the machine reads quiet, at
most four pages, and records every page; a PF-2 statistic that falls into two modes names them and keeps the band's `over` when
only the tip drew the slow mode, reading `unmeasured-bimodal` only when the base arm drew it too; `--help` and an unknown flag exit
2 with nothing written; the summary prints two-decimal CPU figures; the ellipsoid dive cell is declared gate-only; the nested floor
mark agrees with the entry; and 25 node-b specs move to node-c. The KIT9 Edge leg measured it in both phases (2026-11-01, Phase 2
in the seat's quiet window on a freshly started server): both first arms read contention `clear` in one leg for the first time on these legs
(arm A's prime ran three pages, two above 60 % CPU, then quiet), so `DX-KIT-FIRST-PF-ARM-AFTER-SERVER-START` and
`DX-KIT-WARM-UP-THRESHOLD` close as measured; the gate-only mark and the `--help` path close as measured, and the float, nested-floor
and runner-key rows close. The same-build `E-ID-cv|webgpu` PF-1 red of KIT8 re-measured within; PF-2 read `unmeasured-bimodal` on a
fast tip page, a fourth bimodal leg, recorded unattributed. Pending: the maintainer's ruling on a split whose slow mode only the
tip drew (`DX-KIT-PF2-BIMODAL-ARM-SEPARATED`, a ruling request; until ruled it fails), the stopped-loop decision and the floor
decisions. The Antigravity water program and W4 below are unchanged.
**W4 landed (2026-11-02, records round 14):** Batches 1654-1664 (`63d2534d56` … `db4c369527`; lane Hiril, reviewer Roheryn, P1
REFUTED on proof, P2 HOLDS-WITH-FIXES with text fixes only) are the W4 cloud wave, the second half of the post-plan audit's group
G1: the occupancy grid, the weather volume bounds, the density sample cache, directional lighting with the deep-shadow cache and
primary density reuse, and contribution lighting (Codex units 3466-3469, 3471, 3472), each behind an experimental, default-off
`CloudVolumetrics#experimental` dial (22 options, WebGPU only); the march's pipeline request as one features object (H-feat) and
its shared ray / ellipsoid kernels (3513a); the weather mode-race guard (3782g); bounded lifecycle diagnostics and lean capture
metadata in the kit (3592 + 3774); and the W2 harmonisation reworks R-W2-a (one seeded generator) and R-W2-b (an unread uniform
range written as a pad). 3652 left the cut as a default move and re-enters as its own batch with a measured cell; 3470 and 3473
were not regenerated (the accepted group map). The identity job's Phase 1 read WebGPU 0 px on every standard and E-W cell, BEFORE
against TIP(11), and WebGL inside its same-build floor; its weather-map ON frame moved, and the seat's bisection found the
unchanged base moving 60,729 px against its own banked frame (more than the 32,318 px move), so no W4 batch is named (`NEW-CLOUD-W4-F3-WEATHER-MAP-ON-MULTISTATE`). Owed: the
nine W4 runner homes, which the landing did not apply (`DX-LANDING-RUNNER-HOMES-NOT-APPLIED`, measured red at Batch 1664); the
kit's experimental dial and the E-ON and dials-on E-T cells (probe-kit round 10, then the job's Phase 2); the bind-group key
specs (`NEW-CLOUD-W4-BINDGROUP-KEYS-UNGUARDED`, closed by Batch 1673, `dd1eb3d1e8`; rows batch 16b); the PF debt (`NEW-CLOUD-W4-PF-DEBT`).
**Clone closeout and evidence curation (2026-11-01/02, records round 14):** 19 finished clones were harvested (lane-outs copied and
md5-verified; four Astra clones' textual records banked as hold banks, 1,347.5 MB) and retired, two after nested junctions were
unlinked by hand (`DX-RETIRE-TOOL-NESTED-JUNCTIONS`); the Gemini clones were not touched. The evidence curation of
`R-2026-10-31-M1` ran: 442 keepers banked by week, 22,916 files (19.36 GiB) swept by positive list, a non-PNG hold set listed for
the maintainer (`NEW-EVIDENCE-CURATION-2026-11-01`).
**Batches 1665-1670 and two identity jobs (2026-11-02/06, records round 15):** Batch 1665 (`d255a80d09`) folds the nine W4 runner
homes into `package.json` (`DX-LANDING-RUNNER-HOMES-NOT-APPLIED` closed); Batch 1666 (`6c2ed96b54`; probe-kit round 10, lane
Chrysophylax, reviewer Psamathos P1 HOLDS-WITH-FIXES) lets a rig set `CloudVolumetrics#experimental` and adds the four W4 E-ON
cells, E-T-on and the four cells the W4 job could not run (E-O-msaa1, E-T-orbital, the live layout census E-BGL, the default-limits
dial E-LL); Batch 1667 (`c0409afd19`) is records round 14; Batch 1668 (`35cf12ef8c`; lane Cunctator, reviewer Herendil P1
HOLDS-WITH-FIXES) restructures the rules file under `R-2026-11-05-M1` (the core 33,682 -> 19,446 B as git stores it, three new
skills, two scaffolded agent types, the diet guard's ratchet at 19,456 B), landed on the fourth attempt. The W4 identity job's Phase
2 (2026-11-05) ran on Batch 1666's kit: the four E-ON families render with every dial read back and 0 validation errors, E-T-on
releases 6 of the 7 W4 owner labels (the weather-bounds owner is never allocated there), and every new cell passes; its findings
P2-1 to P2-7 go to the kit and the teardown row. The W5+W6 identity job (2026-11-06) read every WebGPU no-weather cell 0 px from
main to the batch, the E-W cells moved (measured; not attributed by unit), and six cells NOT RUN for missing kit pieces
(`DX-KIT-ROUND-11-OWED`); its one PF-3 `over` on a contended run is PF debt. This batch pins CI to Node 22 at 22.13 or later and runs the spine's
tests in the guards job (`DX-CI-NODE-PIN`, decision E3; applied, its CI run owed). Batch 1669 (`b142b73c19`, 2026-11-06 04:57 EST)
is the W5+W6 cloud wave (Codex group G2a) as one batch: three core switches, a fade length (`cloudWeatherTransitionSeconds`, default 30 s, 1-300) and one experimental switch, every switch default off and all WebGPU only
(the cloud weather worker, snapshot transitions, regional vertical weather, three independent populations), and three default
moves (3481 weather content reuse, 3487 continuous synoptic structures, 3489 a published cloud-top plane), on its identity job and
with its PF debt recorded (`NEW-CLOUD-W5W6-PF-DEBT`); its WebGL fallback is banked, so WebGL draws no regional or vertical weather
(`NEW-CLOUD-W5W6-3490B-WEBGL-FALLBACK`). Batch 1670 (`49cd09660d`, 05:09 EST) is lane Faramir's spec-only karma batch: the shader
source-id count guard pins all 45 ids again and the cloud main bind-group spec keys every resource but the weather-transition pair
(`NEW-CLOUD-W4-SHADERSOURCEID-PIN` closed, `NEW-CLOUD-W4-BINDGROUP-KEYS-UNGUARDED` narrowed; closed by Batch 1673). Rows: `DEFERRED_WORK.md` "2026-11-06 —
records round 15".
**Critical path:** the integration program of `R-2026-11-06-M1` (`DEFERRED_WORK.md` `NEW-INTEGRATION-PROGRAM-2026-11-06`).
*[Updated 2026-11-06 by records round 15: the seat's plan replaces the sentence that queued the later W-waves W7a … W12 behind one
lane round per wave.]* The landing unit is a feature batch (one lane, one frozen patch per feature part, one adversarial review, one
identity Edge job for an engine batch, the gates once at the final tree; per-unit attribution in the packet). The batches, in the
plan critique's order (B-P added from the strays scout): B1 cloud W5 + W6 (lane Annatar, Codex group G2a as one batch; review Mairon P3 HOLDS-WITH-FIXES; its identity
job run; landed as Batch 1669, `b142b73c19`); B-K and B-M (lane Faramir: the two Karma reds of main and the march-budget defect, each
reviewed, Arwen P1 HOLDS-WITH-FIXES; B-K landed as Batch 1670, `49cd09660d`; B-M landed as Batch 1671, `3f5f55c556`, after this round's records were cut, its records round 16's); B2 water (Gemini Wave 6.5, in three feature parts: globe water with data, SSR and the continuum; the FFT ocean; the kit
remainder); B3 cloud integration (the Codex Sol lane Irilde's tree on B1's, in three feature parts: default path and lifecycle, the
experimental routes, the distant-cloud library); B-P the three kit lanes un-landed when the plan was made (Taur, Lothlorien, Beleriand: reviewed HOLDS,
frozen, not landed then; Taur has since landed as Batch 1677, `362d659b1c`); B5 and B6 (the Codex groups G2b to G6, regenerated on B3's and then B5's tree), which take the place of the
waves W7a … W11; B7 held (Gemini's unfinished w6b + w6c, decision M-2). Plan waves W7b and W12 are closed as waves
(`NEW-CODEX-PLAN-WAVES-W7B-W12-CLOSED`). The wave-end gate runs after B3 and after B6. The plan, its critique (SOUND WITH CHANGES)
and two scout reports: `cesium-webgpu-worker-archive/lanes-2026-11-06/integration-plan/`. The Antigravity water program lands as
B2 (below).
**Holds:** the per-change PF legs of every default move wait for a whole-product performance campaign after the stack
lands (`R-2026-10-24-M5`) and are recorded per wave as PF debt (`NEW-CLOUD-W2-PF-DEBT`, `NEW-CLOUD-W3-PF-DEBT`,
`NEW-CLOUD-W4-PF-DEBT`); the
orbital air-light anchor of W2's unit 3450 is no longer a hold: it is decided (D1 accepted by `R-2026-10-30-M2`: the physical
look with the night-limb guard) and pinned by W2 round 9, Batch 1626 (`NEW-CLOUD-W2-AERIAL-ORBITAL-ANCHOR`, seat ruling S14);
and the `NEW-WATER-STARTUP-COST` ten-run lane of `R-2026-10-23-M3` (job sheet
`cesium-webgpu-worker-archive/lanes-2026-10-21/seat-scratchpad/SEAT_NOTE_NIMRAIS_TENRUN_20261024.md`), which has not
run: no bank for it exists under `wave-end/` at Batch 1607. The F2 Edge leg that held W2's first batch ran as three jobs:
the first F2 job, stopped before its PF leg launched (the PF baseline lever 4 of M5 named, which therefore does not exist)
and REFUTED on its identity cells, then the F2 repair and W2-R7 identity jobs, with the PF cells deferred under M5.
**Codex:** continues new cloud work on its original branch (`R-2026-10-23-M4`); the seat does not dispatch it onto the
landing waves, and new units written against the pre-W1 registry are regenerated by the seat's later waves (the re-base
bill M4 accepts). Its post-plan units 3587-3789 are audited (pass 3, critic HOLDS): 27 of the 203 unit numbers (194 of
them with files) are worth regenerating into the W4-W11 groups, 122 defer and 5 are withdrawn; decisions C1-C5 are
accepted as recommended, C5 opt-in now (`R-2026-10-30-M2`; `DEFERRED_WORK.md` `NEW-CODEX-POST-PLAN-UNITS-3587-3789`).
**Not in the program:** the Antigravity water waves (w1a REWORK, w1b REWORK, w1c REFUTED, and nine later waves, all
REWORK) are outside the W-waves; only their salvaged parts landed, through the seat's lanes (above)
(`NEW-WATER-W1A-GLOBE-PIPELINE-FALLBACK`, `NEW-WATER-W1B-OCEAN-LIFECYCLE`, `NEW-WATER-W1C-PRIMITIVE-WATER-SSR`).
*[Records round 14, the seat's reading of 2026-11-02, not re-measured by the records lane:]* Gemini's rework (Argon) runs in
six clones cut from the Gemini base at Batch 1644: `cesium-lane-silmarien-20261101` (w2a), `-erellont-` (w1b), `-tarindor-`
(w1c), `-oronwe-` (w1a), and `-dorlas-` (w2b, on oronwe) and `-daimord-` (water-w3, on erellont), separate 24- and 26-path layers, not the
byte-identical review copies this paragraph first called them (corrected by records round 15 from the integration plan's section
1.2 and its critique, R-12); four packets' patches apply on
`85bcb89ff2`; no FREEZE or message file exists yet. The seat reviews when the maintainer declares the Layer-1 set final. The
thirteen older water clones `cesium-lane-water-w*-20261029` and the base `cesium-gemini-base-20261031` stay the maintainer's.
*[Records round 15, from the integration plan of 2026-11-06:]* Wave 6.5 is ten deliveries (oronwe, erellont, tarindor, silmarien,
dorlas, daimord, beraid, inglorion, nevrast, egalmod), one linear stack contained in `egalmod.patch` (126 paths), unreviewed when the
plan was written; under `R-2026-11-06-M1` it is batch B2. Gemini's w6b + w6c (clone vinyamar) is unfinished and held (B7).
**Maintainer rulings of 2026-10-30 23:2x EDT** (`MAINTAINER_RULINGS_2026-10-22.md`, verbatim there):
- `R-2026-10-30-M1` (Antigravity water program): reviews, audits and fix suggestions continue while Gemini finishes; the seat
  consolidates the twelve reviews into one bottom-up fix list per wave, and the program is to land on Saturday 2026-10-31.
- `R-2026-10-30-M2` (seat-ready batches): fix and land; the seat's recommendations on E1-E4, D1, C1-C5 and A1-A2 are accepted,
  at the proof bar by change class with no extra rounds; the governance `.md` files become pointers to one refined rules file,
  queued as a docs batch (lane Lindorie), into which the held context-spine governance batch 3 (E1) folds; it landed as
  Batch 1625 (`95cfcdc24a`).
- `R-2026-10-30-M3` (seat and clones): an LLM without the seat works in a clone unless the maintainer overrides; the maintainer
  may hand the seat to another LLM.
- `R-2026-10-30-M4` (housekeeping): the ASK list stays held; nothing is deleted.
**Maintainer rulings of 2026-10-31** (`MAINTAINER_RULINGS_2026-10-22.md`, verbatim there):
- `R-2026-10-31-M1` (evidence curation): after every landing is in, the seat's gitignored `Tools/visual-regression/output/` is
  reduced to at most the best 30 screenshots per week and the rest is dumped; this lifts the `R-2026-10-30-M4` hold for that folder
  only (not the immutable bank, not the worker archive). *[Records round 14:]* the curation ran on the maintainer's go of
  2026-11-01 (`DEFERRED_WORK.md` `NEW-EVIDENCE-CURATION-2026-11-01`; `DX-EVIDENCE-OUTPUT-RETENTION` closed).
- `R-2026-10-31-M2` (`DX-RULES-DIET-2`): the middle path; executed by Batch 1643 (`7399ee05ad`).
**Maintainer ruling of 2026-11-05** (`MAINTAINER_RULINGS_2026-10-22.md`, verbatim there; recorded by Batch 1668):
- `R-2026-11-05-M1` (context load): the context optimisation lands before the review of the Codex and Gemini updates, and the
  always-loaded rules file keeps what binds every agent plus routing; executed by Batch 1668 (`35cf12ef8c`).
**Maintainer ruling of 2026-11-06** (`MAINTAINER_RULINGS_2026-10-22.md`, verbatim there; recorded by records round 15):
- `R-2026-11-06-M1` (the integration program): back to the three-tier orchestration, and land all remaining Codex and Gemini work
  as feature batches, the attribution per unit kept in the packet; it answers the old item "one batch per default-path unit" and
  changes neither the proof bar by change class, nor the quiet hours, nor the full gate set at landing.
**Maintainer decisions (2026-11-02, records round 14; the seat's list, each with its row where one exists):**
- Parked, pending: (1) the old Gemini clone `cesium-lane-water-w6c-20261029` and its 122 uncommitted edits (the closeout
  plan left it out as the maintainer's); (2) the compile-floor calibration, with the seat's report-only recommendation
  (`DX-KIT-COMPILE-FLOOR-CALIBRATION-LEG`); (3) the PF-2 split whose slow mode only the tip drew
  (`DX-KIT-PF2-BIMODAL-ARM-SEPARATED`, a ruling request; until ruled it fails); (4) the PF-4 residency floor
  (`DX-KIT-PF4-RESIDENCY-ALLOWANCE-ZERO`); (5) the stopped-loop widget-frame audit (`DX-KIT-STOPPED-LOOP-WIDGET-FRAME-AUDIT`);
  (6) further trims of the 34 KB rules core (superseded: `R-2026-11-05-M1` decided the layout and Batch 1668 executed it, records
  round 15; `DX-RULES-ROUTING-LINE-SCOPE` still carries the open routing decision); (7) the three
  claude.ai-synced plugins, about 1,300 tokens a session (the seat's figure, `DEFERRED_WORK.md` records round 8 notes).
- Answered: (8) the curation's timing, by the maintainer's go of 2026-11-01 (`NEW-EVIDENCE-CURATION-2026-11-01`).
- Applied as the seat recommended: the three 10-24 synthesis (A24) rank-4 harmonisation items, H-feat, R-W2-a and R-W2-b, landed
  in W4 as Batches 1654, 1663 and 1664.
- New, from the curation: the non-PNG hold set (18,419 files, 2.68 GB: 181 JSON files over 1 MB, a 0.61 GB `.vsix`, copied
  sources and logs), and the 6,463 swept PNGs the protected Astra records still name (`NEW-EVIDENCE-CURATION-2026-11-01`).
- New (2026-11-06, records round 15; the integration plan's section 5, each one question): M-1 the FFT ocean's default spectrum;
  M-2 whether Gemini finishes w6b + w6c (B7); M-3 the distant-cloud library code in Irilde's tree, default-off scaffolding or cut;
  M-4 the open 10-24 Codex audit items (withdraw 3515, 3585, 3586; demote four weather dials to experimental; waive the renderer-file
  decomposition for B5 and B6); M-5 clone retirement after each batch lands; M-6 the untracked `Tools/patch-prototype/` in the seat
  worktree. From the context-load work: a commit-subject cap, and hiding the account-synced plugins and skills for this workspace
  (`DEFERRED_WORK.md` `DX-CONTEXT-LOAD-2026-11-05`); and the wording of the proposed Principle 14
  (`DX-GOVERNANCE-PROMPT-INJECTION-PRINCIPLE`, `R-2026-10-22-9`).

### Standing principles that block work (not row-specific)

- **Performance work must not remove, default-disable, bypass, or visually degrade a feature to
  win a metric.** Safety containment is correctness work, not a performance win. (CLAUDE.md Core
  Principle 2/6 area; restated as `SR-1` in `QUEUE_2026-08-29_RESEARCH_DISPATCH.md` §0.2.)
- **Idle-soak FPS is invalid under request-render mode.** Use the Node/Edge moving-altitude
  campaign (`DEBUGGING_GUIDE.md#canonical-moving-altitude-campaign-2026-07-14`) with clean and
  API-instrumented lanes kept separate; do not substitute Python tooling. (Restated as `SR-9` in
  the same §0.2.)

### How to update

The campaign queue documents named above stay the **row-level** authorities. This file is the
**campaign-level** authority. **Update this file in the same commit as any change that flips a
campaign-level fact**: a launch, a hold lifted or applied, a critical-path handoff, or a new
campaign ratified; rewrite §0 in that same commit. A row completing inside an already-described critical path does not require an
edit here; the critical path itself changing does.

### Appendix — corrections to the previous CLAUDE.md text

Checked against the authorities above on 2026-09-02:

1. **`C11-181` was described as open; it is COMPLETE.** CLAUDE.md read _"`C11-181` is
   LANDED+VERIFIED but NOT COMPLETE... the queue row is the authority and keeps it open."_ The
   named row (`QUEUE_2026-07-18_CAMPAIGN11.md:2123`) reads **COMPLETE**, administratively closed
   2026-08-09, close authority `DEFERRED_WORK.md` landed Batch 1063 (2026-08-20). This exact
   contradiction was independently found and recorded by a prior audit
   (`AUDIT_2026-08-27_SOL_WAVE_AND_PROJECT_SWEEP.md` §"G-4 — derived orientation docs contradict
   the status authorities") and was never corrected in the tracked mirror. Corrected in the C11
   block above.
2. **The GSPLAT track was described only as "authored" through `C15-G8`.** CLAUDE.md read
   _"`C15-G0` scoping complete (Batch 863), `C15-G1..G8` authored."_ At authoring time (Batch
   ~863) that was accurate; by 2026-09-02 five rows (`G1..G5`) are landed, `G6` is partial, `G7`
   has run once, and `G9` — a row CLAUDE.md never named — is closed. Corrected in the C15 block
   above.
3. **C12's exit-gate framing was accurate but has since gained a superseding ruling.** CLAUDE.md's
   "the remaining C12 blockers are the reopened `C13-41` row, S5 and the recorded exit tail" is
   still true, but `R-2026-09-02-5` (2026-09-02, same day as this refresh) names the concrete
   next step (the exposure-sweep discriminator) and a fallback (Option C). Not a contradiction —
   an update, folded into the C12 block above.
4. **G3's disposition changed from "work not done" to "red by design."** CLAUDE.md's C12 prose
   did not mention G3. `R-2026-09-02-7` answers the C12 queue's open `Q-77`: the chroma/dust
   criteria are unreachable by any bundled star-catalog asset, so G3's red is accepted by
   construction rather than owed further work. Folded into the C12 block above.

---

## 2. GitHub Quiet Hours — HARD RULE (maintainer, 2026-08)

The rule lives in [`CLAUDE.md`](../CLAUDE.md), "GitHub Quiet Hours — HARD RULE", and its mechanical enforcement
(R-2026-08-14-4, `SOL-D4-HARDENING`: `.husky/pre-push`, `npm run verify-landing`) in [`/seat-duties`](../.claude/skills/seat-duties/SKILL.md).
This section keeps only the open history item.

> **History note (handover audit FIX 37, 2026-08-09):** in-window weekday commits exist
> prior to the Batch-977 attestation. They are **not precedent** — the rule as written
> governs. Whether a waiver existed is an open maintainer ask.

## 3. Branch Transparency — CRITICAL

The rule lives in [`CLAUDE.md`](../CLAUDE.md), "Branch Transparency — CRITICAL", and the reporting duties, which bind every agent that works on a branch (R-2026-08-17-2), in
[`/seat-duties`](../.claude/skills/seat-duties/SKILL.md); the git-stash
labelling convention it names is in [`ORCHESTRATION_HANDBOOK.md`](ORCHESTRATION_HANDBOOK.md) §3.
This section keeps only the inventory pointer below.

### 3a. Declared out-of-repo worktrees and evidence paths

_Superseded 2026-09-02._ This subsection previously carried a hand-maintained table of worktrees
and clones dated 2026-08-14 (fix SOL-12). That table is now stale: Wave DX's `DX-19` (branch and
worktree salvage audit) and `DX-20` (sibling-repository census) ran 2026-09-02, retiring six
worktrees and nine branch heads and twenty of the twenty-two sibling repositories (~24.5 GB
reclaimed), and refreshed the live inventory into
[`branches/ACTIVE_WORKFLOW_WAVE_2026-08-29.md`](branches/ACTIVE_WORKFLOW_WAVE_2026-08-29.md) —
read that file for current branch/worktree/clone state, not this one. The append-only evidence
library `F:\Dev\GH\cesium-webgpu-visual-evidence` (not a git repository; holds immutable
publications the queues cite by manifest SHA-256) is unaffected by that sweep and stays kept.

⚠ **Still OPEN, and not answered by `DX-19`/`DX-20`** (those audited branches, worktrees and
sibling repositories, not this question): the 2026-08-02 stash decision, and maintainer ask
**R-d** — the disposition of the 2026-08-14 range's quiet-hours, co-author-trailer and
batch-numbering breaches (24/98 commits landed inside the weekday window, 0/98 carry the
trailer, numbering stopped after Batch 1027). See
[`SOL_WEEK_AUDIT_2026-08-14.md`](SOL_WEEK_AUDIT_2026-08-14.md) for the finding; no ruling has
closed it as of 2026-09-02.
