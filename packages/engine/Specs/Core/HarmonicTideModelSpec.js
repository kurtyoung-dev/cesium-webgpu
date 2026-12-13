import { JulianDate } from "@cesium/core";
import {
  HarmonicTideModel,
  TidalArguments,
  TidalConstituents,
  TideConstituentGrid,
} from "../../index.js";

describe("Core/HarmonicTideModel", function () {
  const time = JulianDate.fromIso8601("2026-07-03T05:00:00Z");

  function stationFor(constituents) {
    const station = HarmonicTideModel.createStation(constituents);
    station.valid = true;
    return station;
  }

  it("rejects missing and truncated constituent arrays", function () {
    const station = stationFor([TidalConstituents.M2]);

    station.amplitudeM = new Float64Array(0);
    expect(HarmonicTideModel.predict(time, station).valid).toBe(false);

    station.amplitudeM = new Float64Array([0.5]);
    station.phaseLagRadians = new Float64Array(0);
    expect(HarmonicTideModel.predict(time, station).valid).toBe(false);

    station.phaseLagRadians = new Float64Array([0.0]);
    station.constituents = [];
    expect(HarmonicTideModel.predict(time, station).valid).toBe(false);
  });

  it("never reports an all-NaN atlas station as valid", function () {
    const station = stationFor([TidalConstituents.M2]);
    station.amplitudeM[0] = Number.NaN;
    station.phaseLagRadians[0] = 0.0;

    const amplitudeResult = HarmonicTideModel.predict(time, station);
    expect(amplitudeResult.valid).toBe(false);
    expect(amplitudeResult.heightM).toBe(0.0);
    expect(Number.isFinite(amplitudeResult.heightM)).toBe(true);

    station.amplitudeM[0] = 0.5;
    station.phaseLagRadians[0] = Number.NaN;
    const lagResult = HarmonicTideModel.predict(time, station);
    expect(lagResult.valid).toBe(false);
    expect(lagResult.heightM).toBe(0.0);
    expect(Number.isFinite(lagResult.heightM)).toBe(true);
  });

  it("uses finite rows from a partially missing atlas station", function () {
    const station = stationFor([TidalConstituents.M2, TidalConstituents.S2]);
    station.amplitudeM[0] = 0.5;
    station.phaseLagRadians[0] = 0.25;
    station.amplitudeM[1] = Number.NaN;
    station.phaseLagRadians[1] = 0.0;

    const m2Only = stationFor([TidalConstituents.M2]);
    m2Only.amplitudeM[0] = 0.5;
    m2Only.phaseLagRadians[0] = 0.25;

    const result = HarmonicTideModel.predict(time, station);
    expect(result.valid).toBe(true);
    expect(Number.isFinite(result.heightM)).toBe(true);
    expect(result.heightM).toBe(
      HarmonicTideModel.predict(time, m2Only).heightM,
    );
  });

  it("keeps a finite zero-amplitude station valid", function () {
    const station = stationFor([TidalConstituents.M2]);
    station.amplitudeM[0] = 0.0;
    station.phaseLagRadians[0] = 0.0;

    const result = HarmonicTideModel.predict(time, station);
    expect(result.valid).toBe(true);
    expect(result.heightM).toBe(0.0);
  });

  it("exposes 17 Hart-Davis EOT20 constituents while keeping PRIMARY=8 and ALL=10 unchanged", function () {
    expect(TidalConstituents.PRIMARY.length).toBe(8);
    expect(TidalConstituents.ALL.length).toBe(10);
    expect(TidalConstituents.EOT20.length).toBe(17);
    const ids = TidalConstituents.EOT20.map((c) => c.id);
    expect(ids).toEqual([
      "M2",
      "S2",
      "N2",
      "K2",
      "2N2",
      "T2",
      "K1",
      "O1",
      "P1",
      "Q1",
      "S1",
      "J1",
      "M4",
      "Mf",
      "Mm",
      "Ssa",
      "Sa",
    ]);
    for (const id of ids) {
      expect(TidalConstituents.fromId(id)).toBeDefined();
    }
  });

  it("evaluates quarter-diurnal M4 overtide nodal modulation (f_M4 = f_M2^2, u_M4 = 2 * u_M2) and J1 nodal modulation", function () {
    const args = TidalArguments.compute(time);
    const m2Node = TidalConstituents.nodalCorrection(
      TidalConstituents.M2,
      args.node,
    );
    const m4Node = TidalConstituents.nodalCorrection(
      TidalConstituents.M4,
      args.node,
    );
    expect(Math.abs(m4Node.f - m2Node.f * m2Node.f)).toBeLessThan(1e-12);
    expect(Math.abs(m4Node.u - 2.0 * m2Node.u)).toBeLessThan(1e-12);
    const j1Node = TidalConstituents.nodalCorrection(
      TidalConstituents.J1,
      args.node,
    );
    expect(j1Node.f).toBeGreaterThan(0.8);
    expect(j1Node.f).toBeLessThan(1.2);
    expect(j1Node.u).not.toBe(0.0);

    const m4Station = stationFor([TidalConstituents.M4]);
    m4Station.amplitudeM[0] = 0.4;
    m4Station.phaseLagRadians[0] = 0.0;
    const t0 = JulianDate.fromIso8601("2026-07-03T00:00:00Z");
    // Quarter-diurnal M4 has speed 57.9682084 deg/h (~6.2103 h period; 3.105 h half-period).
    const tHalf = JulianDate.addSeconds(t0, 3.10515 * 3600.0, new JulianDate());
    const pred0 = HarmonicTideModel.predict(t0, m4Station);
    const predHalf = HarmonicTideModel.predict(tHalf, m4Station);
    expect(pred0.overtideM).toBe(pred0.heightM);
    expect(pred0.heightM * predHalf.heightM).toBeLessThan(0.0);
  });

  it("decodes and predicts a 17-constituent EOT20 TCG1 binary grid station", function () {
    const ids = TidalConstituents.EOT20.map((c) => c.id);
    const nx = 3;
    const ny = 3;
    const samplesPerConstituent = nx * ny * 2;
    const headerBytes = 32;
    const tableBytes = ids.length * 4;
    const dataBytes = samplesPerConstituent * ids.length * 2;
    const buf = new ArrayBuffer(headerBytes + tableBytes + dataBytes);
    const dv = new DataView(buf);
    dv.setUint32(0, TideConstituentGrid.MAGIC, true);
    dv.setUint16(4, 1, true);
    dv.setUint16(6, 1000, true);
    dv.setUint32(8, nx, true);
    dv.setUint32(12, ny, true);
    dv.setInt32(16, -180000000, true);
    dv.setInt32(20, 90000000, true);
    dv.setUint32(24, 90000000, true);
    dv.setUint16(28, ids.length, true);
    const bytes = new Uint8Array(buf);
    for (let c = 0; c < ids.length; c++) {
      for (let k = 0; k < Math.min(4, ids[c].length); k++) {
        bytes[headerBytes + c * 4 + k] = ids[c].charCodeAt(k);
      }
      const planeOffset =
        headerBytes + tableBytes + c * samplesPerConstituent * 2;
      for (let n = 0; n < nx * ny; n++) {
        dv.setInt16(planeOffset + n * 4, 120 + c * 10, true);
        dv.setInt16(planeOffset + n * 4 + 2, -40 + c * 5, true);
      }
    }
    const grid = new TideConstituentGrid(buf);
    expect(grid.constituents.length).toBe(17);
    const station = grid.createStation();
    grid.sampleInto(0.0, 0.0, station);
    expect(station.valid).toBe(true);
    const pred = HarmonicTideModel.predict(time, station);
    expect(pred.valid).toBe(true);
    expect(Number.isFinite(pred.heightM)).toBe(true);
    expect(pred.overtideM).not.toBe(0.0);

    const cosPhasors = new Float64Array(ids.length);
    const sinPhasors = new Float64Array(ids.length);
    HarmonicTideModel.computePhasors(
      time,
      grid.constituents,
      cosPhasors,
      sinPhasors,
    );
    const fast = grid.sampleHeightWithPhasors(
      17.5,
      -22.5,
      cosPhasors,
      sinPhasors,
    );
    grid.sampleInto(17.5, -22.5, station);
    const refPred = HarmonicTideModel.predict(time, station);
    expect(fast.valid).toBe(true);
    expect(Math.abs(fast.heightM - refPred.heightM)).toBeLessThan(1e-11);
    expect(grid.rawInt16Values.length).toBe(nx * ny * 2 * ids.length);
  });
});
