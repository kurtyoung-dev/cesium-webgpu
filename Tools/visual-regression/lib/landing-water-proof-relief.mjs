/**
 * The relief proof kind of the water proof cells' verdicts: over flat land
 * above the water, the FFT ocean must not reach the frame.
 * @purpose Verdict piece for the landing probe's water proof cells (lib/landing-water-proof-verdicts.mjs calls it through its PROOF_KINDS table): `proveReliefOceanHidden(ctx)` judges the E-FFT-relief cell's force-red pages, land with the ocean on against land with it off, behind two controls per setting.
 * @status ACTIVE
 *
 * THE GROUP CONTEXT. The caller (`waterProofReadings`) builds one `ctx` per
 * cell, renderer and run, as lib/landing-water-proof-globe-lamp.mjs describes;
 * `ctx.helpers` carries the verdict file's own page readers and id builders,
 * so this piece and the verdict file cannot disagree on what a page that did
 * not run is.
 *
 * VERDICT IDS. `${cell}:${renderer}:run${run}:relief-globe-drawn-<pair>`,
 * `relief-ocean-drawn-<pair>`, `relief-agree-<pair>` and `relief-red-<pair>`,
 * one of each per setting of the proof, each with a reading of the same id.
 *
 * WHAT EACH VERDICT PROVES.
 * - `relief-*` (E-FFT-relief, every page force-red): per setting, `relief-globe-drawn` (the
 *   land with the ocean off reads red over at least `controlMinFraction` of the frame) and
 *   `relief-ocean-drawn` (over the seabed the ocean-on frame differs from the ocean-off frame
 *   beyond `seaTolerance` on at least `seaMinChangedFraction` of it) are the controls; when one
 *   does not hold, it reads NOT RUN and so do the `relief-agree` and `relief-red` of its own
 *   setting (the measured numbers stay as readings, `judged: false`); the other settings, whose
 *   controls hold on their own pages, are judged. `relief-agree`: the land's
 *   ocean-on frame differs from its ocean-off frame on at most `maxChangedPx` pixels beyond
 *   `tolerance`. `relief-red`: no pixel red-dominant with the ocean off loses it with the ocean
 *   on (fraction of the frame within `red.maxFraction`). A pass says no ocean pixel reached the
 *   frame over a flat land 50 m above the water; it cannot say which surface a differing pixel
 *   belongs to, nor anything of a shore or of land less than 50 m above the water.
 */
import { redFraction } from "./metrics/red-fraction.mjs";
import { changedPixels } from "./metrics/water-proof-metrics.mjs";

/** The pixels red-dominant on `off` and not on `on` (two frames of one size): the red the ocean-on frame lost. */
function lostRed(on, off, { minRed, margin }) {
  if (on.width !== off.width || on.height !== off.height) {
    return { measured: false, reason: "the frames differ in size" };
  }
  const isRed = (d, i) =>
    d[i] >= minRed && d[i] - d[i + 1] >= margin && d[i] - d[i + 2] >= margin;
  let lostRedPx = 0;
  let offRedPx = 0;
  const box = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
  for (let y = 0; y < off.height; y += 1) {
    for (let x = 0, i = y * off.width * 4; x < off.width; x += 1, i += 4) {
      if (isRed(off.data, i)) {
        offRedPx += 1;
        if (!isRed(on.data, i)) {
          lostRedPx += 1;
          box.x0 = Math.min(box.x0, x);
          box.y0 = Math.min(box.y0, y);
          box.x1 = Math.max(box.x1, x + 1);
          box.y1 = y + 1;
        }
      }
    }
  }
  const totalPx = off.width * off.height;
  return {
    measured: true,
    lostRedPx,
    offRedPx,
    totalPx,
    fraction: lostRedPx / totalPx,
    bbox: lostRedPx === 0 ? null : box,
  };
}

/**
 * The relief cell's verdicts (see the `relief-*` paragraph of the file header). It reads its
 * pages through `ctx.helpers`, as the kinds in their own pieces do.
 *
 * @param {object} ctx The group's context.
 */
export function proveReliefOceanHidden(ctx) {
  const { proof } = ctx;
  const { loadPage, notRunVerdict, groupIdOf, provisionalOf, redThresholdsOf } =
    ctx.helpers;
  const group = groupIdOf(ctx.cellId, ctx.renderer, ctx.run);
  const red = redThresholdsOf(proof);
  const load = (name) => loadPage(ctx, ctx.byPage.get(name), `page "${name}"`);
  const unreadOf = (...loaded) =>
    loaded.flatMap((page) => (page.reason === undefined ? [] : [page.reason]));
  const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
  // The controls of each setting; one that does not hold stops that setting's land.
  const refusalsBySetting = new Map();
  const control = (name, id, refusal, judged) => {
    if (refusal === null) {
      push({ id, pass: true, ...judged });
    } else {
      push(notRunVerdict(id, refusal));
      refusalsBySetting.set(name, [
        ...(refusalsBySetting.get(name) ?? []),
        refusal,
      ]);
    }
  };
  for (const pair of proof.pairs) {
    const globeId = `${group}:relief-globe-drawn-${pair.name}`;
    const landOff = load(pair.landOffPage);
    if (landOff.reason !== undefined) {
      control(
        pair.name,
        globeId,
        `the globe control of ${pair.name} cannot be read: ${landOff.reason}`,
      );
    } else {
      const r = redFraction(landOff.image, { region: null, ...red });
      ctx.readings.push({ id: globeId, judged: true, ...r });
      control(
        pair.name,
        globeId,
        r.measured !== true
          ? `the globe control of ${pair.name} cannot be read: ${r.reason}`
          : r.fraction >= proof.controlMinFraction
            ? null
            : `the globe is not drawn at ${pair.name}: the land page "${pair.landOffPage}" with the ocean off, painted red, reads ${r.redPx} red-dominant pixels of ${r.totalPx} (fraction ${r.fraction}, at least ${proof.controlMinFraction} is needed)`,
        {
          redPx: r.redPx,
          totalPx: r.totalPx,
          fraction: r.fraction,
          controlMinFraction: proof.controlMinFraction,
        },
      );
    }
    const oceanId = `${group}:relief-ocean-drawn-${pair.name}`;
    const sea = load(pair.seaPage);
    const seaOff = load(pair.seaOffPage);
    const unread = unreadOf(sea, seaOff);
    if (unread.length > 0) {
      control(
        pair.name,
        oceanId,
        `the ocean control of ${pair.name} cannot be read: ${unread.join("; ")}`,
      );
    } else {
      const c = changedPixels(sea.image, seaOff.image, {
        tolerance: proof.seaTolerance,
      });
      ctx.readings.push({ id: oceanId, judged: true, ...c });
      control(
        pair.name,
        oceanId,
        c.measured !== true
          ? `the ocean control of ${pair.name} cannot be read: ${c.reason}`
          : c.fraction >= proof.seaMinChangedFraction
            ? null
            : `the ocean is not drawn at ${pair.name}: over the seabed the frame with the ocean on (page "${pair.seaPage}") differs from the frame with it off (page "${pair.seaOffPage}") on ${c.changedPx} of ${c.totalPx} pixels by more than ${proof.seaTolerance} per channel (fraction ${c.fraction}, at least ${proof.seaMinChangedFraction} is needed), so a land frame that agrees proves nothing`,
        {
          changedPx: c.changedPx,
          totalPx: c.totalPx,
          fraction: c.fraction,
          tolerance: proof.seaTolerance,
          minChangedFraction: proof.seaMinChangedFraction,
        },
      );
    }
  }
  // The land: the ocean-on frame against the ocean-off frame, and the red kept.
  for (const pair of proof.pairs) {
    const refusals = refusalsBySetting.get(pair.name) ?? [];
    const refusal =
      refusals.length === 0
        ? null
        : `the controls of ${pair.name} do not hold, so its land frame is not judged: ${refusals.join("; ")}`;
    const agreeId = `${group}:relief-agree-${pair.name}`;
    const redId = `${group}:relief-red-${pair.name}`;
    const land = load(pair.landPage);
    const landOff = load(pair.landOffPage);
    const unread = unreadOf(land, landOff);
    const setting = {
      altitudeMeters: pair.altitudeMeters,
      logDepth: pair.logDepth,
      depthTestAgainstTerrain: pair.depthTestAgainstTerrain,
    };
    const agree =
      unread.length > 0
        ? null
        : changedPixels(land.image, landOff.image, {
            tolerance: proof.tolerance,
          });
    const lost =
      unread.length > 0 ? null : lostRed(land.image, landOff.image, red);
    if (agree !== null) {
      ctx.readings.push({ id: agreeId, judged: refusal === null, ...agree });
      ctx.readings.push({ id: redId, judged: refusal === null, ...lost });
    }
    const stop = [...unread, ...(refusal === null ? [] : [refusal])];
    if (stop.length > 0) {
      push(notRunVerdict(agreeId, stop.join("; ")));
      push(notRunVerdict(redId, stop.join("; ")));
      continue;
    }
    const pages = `(page "${pair.landPage}" against page "${pair.landOffPage}")`;
    if (agree.measured !== true) {
      push(notRunVerdict(agreeId, agree.reason));
    } else {
      const pass = agree.changedPx <= proof.maxChangedPx;
      push({
        id: agreeId,
        pass,
        ...(pass
          ? {}
          : {
              reason: `ocean pixels over the land at ${pair.name}: the frame with the ocean on differs from the frame with it off ${pages} on ${agree.changedPx} of ${agree.totalPx} pixels by more than ${proof.tolerance} per channel (largest difference ${agree.maxDelta}; at most ${proof.maxChangedPx} allowed)`,
            }),
        changedPx: agree.changedPx,
        totalPx: agree.totalPx,
        maxDelta: agree.maxDelta,
        tolerance: proof.tolerance,
        maxChangedPx: proof.maxChangedPx,
        ...setting,
      });
    }
    if (lost.measured !== true) {
      push(notRunVerdict(redId, lost.reason));
    } else {
      const pass = lost.fraction <= red.maxFraction;
      push({
        id: redId,
        pass,
        ...(pass
          ? {}
          : {
              reason: `the land loses its red at ${pair.name}: ${lost.lostRedPx} pixels red-dominant with the ocean off are not with it on ${pages} (fraction ${lost.fraction}; at most ${red.maxFraction} allowed), so the ocean is drawn over the land`,
            }),
        lostRedPx: lost.lostRedPx,
        offRedPx: lost.offRedPx,
        totalPx: lost.totalPx,
        bbox: lost.bbox,
        maxFraction: red.maxFraction,
        ...setting,
      });
    }
  }
}
