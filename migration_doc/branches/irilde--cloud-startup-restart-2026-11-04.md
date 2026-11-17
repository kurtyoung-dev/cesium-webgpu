# Irilde cloud restart — 2026-11-04

Setup and source scoping complete; no engine repair or performance improvement is claimed by this note.

- Assigned clone: F:/Dev/GH/cesium-lane-irilde-20261104
- Base/HEAD: d255a80d098b34f307b0c08c5f165dec62f7d4d2 (Batch 1665), copied from seat main; seat origin/main matched at setup.
- Independent Git directory, --no-hardlinks, main only. No feature branch, commit or push.
- Capacity canary: READY, exit 0. Provisioner and final verification: READY, exit 0.
- Dependencies are provisioned links; @cesium workspace packages resolve into this clone. No install.
- Rules and context capsule: _review/context-capsule.md. Current user request authorizes the fresh clone, landed-state check and next improvement selection.
- Clone remains active for the selected work. Retire it after reviewed work is integrated and evidence is preserved; remove only this clone's exact trust entry then.
- Seat remains read-only. Existing Tools/patch-prototype files are foreign, unchanged.

## What actually landed

| Area | Current state |
| --- | --- |
| Async march compilation | Landed, Batch 1597; WebGPUProceduralCloudRenderer.ts:3213-3327. Cached on-demand variants and guarded publication already exist. The old 36-eager-variants premise is superseded. |
| Progressive preview | Landed, Batch 1601; renderer:3330-3415. Explicit opt-in, default false. Pending-frame black-band failure remains OPEN (DEFERRED_WORK.md:31049-31063). No default promotion. |
| Weather preparation | Yielding async packing and mode/source cancellation checks landed (1600/1661); shared seeded stream landed (1663). |
| Reconstruction | Optional emitted depth and consuming resolve exist (renderer:1892-1937, 5871-5905), default off. Header and some inventory prose still describe an older scaffold-only state; source is the current implementation evidence. |
| Distant moments | Global formed-density moments exist (1608), opt-in and eligibility-limited. This is not the archived regional distant-cloud prototype. |
| W4 caches/lighting | Occupancy, weather bounds, formed-density cache, directional/deep-shadow, primary density cache and contribution lighting exist (1656-1660), experimental default off. Presence is not measured effectiveness. |
| Geographic registration | Historical repaired form is absent: ProceduralClouds.wgsl:590-612 still uses spherical latitude; CloudMaterialFlow.wgsl:39-40 is direction-based. Later-wave ownership must be reconciled before re-authoring. |
| Regional HLOD/impostors | No delivered dedicated implementation modules found in current cloud sources. Do not restore archived stacks wholesale. |

Binks and Dorkins independently scoped current sources read-only; both reports distinguished source presence from runtime acceptance.

## Next concrete improvement: async cloud-noise pipeline preparation

The first-frame renderer calls ensureNoiseBaked at WebGPUProceduralCloudRenderer.ts:3866. That calls buildCloudNoiseResources at :3188.

WebGPUCloudNoiseResources.ts creates synchronous compute pipelines at lines 224 (shape), 229 (detail), 268 (mipmap), and optionally 314 (Perlin-Worley). The existing bake and mip chain submit at :374. This is proven synchronous first-frame work, not yet an attributed timing bottleneck.

Proposed bounded work:
- Prepare those existing pipeline descriptors asynchronously.
- Submit and publish the same noise bake only when all required pipelines are ready; preserve requested quality while pending.
- Deduplicate preparation and reject stale device completions.
- Extract the current ensureNoiseBaked block into a focused resource owner when integrating with the oversized renderer.
- Add no shader variant, no default-quality reduction, and no new probe framework.

Acceptance before claiming improvement:
- Behavior tests with deferred pipeline promises, no submission/publication before readiness, deduplication and stale-device control; an inertness mutant must fail.
- Keep existing noise/mip and march-feature checks green.
- Compare ready-state noise/canvas output and a small cold baseline/candidate run with existing startup diagnostics and captures, at 1080p on the ordinary day/night globe.
- Keep raw first-useful-cloud wall time, including pending pipeline time, visible. Target remains the user's under-2-second goal. No timing win is claimed until measured.

## Ownership and continuation

Annatar's F:/Dev/GH/cesium-lane-annatar-20261101/_lane-out/LANDING_PACKET_W5W6.md and staged paths were inspected read-only. That cut is not in this main. It covers weather/deck code and the shared renderer; WebGPUCloudNoiseResources.ts is not in its staged path set. Reconcile any renderer integration with that frozen cut before editing shared renderer sections. Do not modify Annatar's tree or apply its stack here.

This setup pass leases only this note, _review/cloud-continuation copies, and _lane-out/restart-20261104 records. Engine paths remain unmodified; implementation lease will be narrowed after the renderer collision check.

Baseline command: node --test Tools/visual-regression/cloud-noise-mipmaps.spec.mjs Tools/visual-regression/cloud-march-features.spec.mjs
Result: 21 passed, 0 failed, 0 skipped; exit 0, Node v24.22.1. Includes existing mutant checks and Naga validation. Raw output and command receipt: _lane-out/restart-20261104/baseline-cloud-checks.log and .json.

No build, browser run, GPU measurement, evidence certification or main landing occurred in this selection pass.

## Authorized implementation pass

The maintainer authorized implementing async cloud-noise preparation and comparing startup and visuals against current main. Irilde owns WebGPUCloudNoiseResources.ts, new WebGPUCloudNoisePipelines.ts and WebGPUCloudNoisePreparation.ts, and only the extracted noise helper/readiness/cache teardown sites in WebGPUProceduralCloudRenderer.ts. Test/fixture/package runner changes follow that extraction. Binks owns only the lane-local comparison driver; Henderch authored the behavior specs; Mamandil reviews read-only. Annatar remains untouched. The final packet and all raw outcomes live in _lane-out/async-noise; no commit, push, or main landing is authorized or performed in this pass.

## Completed implementation and comparison

Async preparation was implemented and unlanded when this note was written; it lands with the cloud integration batch (B3). The final cloud suite passes 911 tests; build, typecheck, style and patch-apply checks pass. All four recorded day/night morphology pairs are exact pixel matches. Daytime default startup medians from first render to useful baked GPU completion were 3.777 s on main and 3.899 s on the candidate; no reliable speedup or sub-two-second completion is claimed. See _lane-out/async-noise/COMPARISON.md, comparison.json, VALIDATION.json and the complete patch _lane-out/irilde-async-noise.patch. The implementation clone remains active; the temporary baseline is retired after preserving its served build and raw evidence.

## Profile-driven continuation, 2026-11-05

The async-noise candidate serialized its required march request behind noise residency. The follow-up extracts recipe/request ownership and prepares eligible neutral initial recipes concurrently, without selecting or drawing them early. Two ordinary-pacing samples per arm give means: main 3.097 s, previous candidate 3.916 s, repaired candidate 3.095 s. This recovers the added serialization; it does not demonstrate an advantage over main or meet 2 s. All four ready-state controls remain exact. Prior serialized measurements remain diagnostic-only; see _lane-out/cloud-startup-profile-20261105/COMPARISON.md and comparison.json. The simplified working goal is in CLOUD_GOAL.md there. Independent archived-work reconciliation is _lane-out/main-reconciliation-20261105/RECONCILIATION_REPORT.md; not all former work landed.
