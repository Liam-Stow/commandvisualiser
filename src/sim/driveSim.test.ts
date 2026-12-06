import { describe, it, expect } from 'vitest';
import { simulateDrive, type SimPoseTarget, type SimSegment } from './driveSim';
import { DEFAULT_DRIVE_CONFIG } from './driveConfig';

const cfg = DEFAULT_DRIVE_CONFIG;

function wp(x: number, y: number, rotation = 0, extra: Partial<SimPoseTarget> = {}): SimPoseTarget {
  return { x, y, rotation, speedScaling: 1, posTolMeters: 0.02, rotTolDeg: 2, ...extra };
}

/** Largest sideways distance (m) of a segment from the straight line start → target. */
function maxDeviation(seg: SimSegment, tx: number, ty: number): number {
  const [sx, sy] = seg.points[0];
  const len = Math.hypot(tx - sx, ty - sy);
  const ux = (tx - sx) / len, uy = (ty - sy) / len;
  return Math.max(...seg.points.map(([x, y]) => Math.abs((x - sx) * uy - (y - sy) * ux)));
}

describe('simulateDrive', () => {
  it('returns null for the first waypoint and a segment for each other', () => {
    const out = simulateDrive([wp(0, 0), wp(2, 0), wp(2, 2)], cfg);
    expect(out).toHaveLength(3);
    expect(out[0]).toBeNull();
    expect(out[1]).not.toBeNull();
    expect(out[2]).not.toBeNull();
  });

  it('drives straight along an axis and ends within tolerance', () => {
    const [, seg] = simulateDrive([wp(0, 0), wp(3, 0)], cfg);
    expect(seg!.timedOut).toBe(false);
    expect(maxDeviation(seg!, 3, 0)).toBeLessThan(0.001);
    const [ex, ey] = seg!.points[seg!.points.length - 1];
    expect(Math.hypot(3 - ex, ey)).toBeLessThan(0.05);
  });

  it('bows slightly off-axis from rest, because x and y are slew limited separately', () => {
    const [, seg] = simulateDrive([wp(0, 0), wp(3 * Math.cos(0.35), 3 * Math.sin(0.35))], cfg);
    const dev = maxDeviation(seg!, 3 * Math.cos(0.35), 3 * Math.sin(0.35));
    expect(dev).toBeGreaterThan(0.01);
    expect(dev).toBeLessThan(0.15);
  });

  it('carries speed into the next command when the tolerance is loose', () => {
    const loose = simulateDrive([wp(0, 0), wp(3, 0, 0, { posTolMeters: 0.5 }), wp(3, 3, 0, { posTolMeters: 0.5 })], cfg);
    const tight = simulateDrive([wp(0, 0), wp(3, 0), wp(3, 3)], cfg);
    expect(loose[2]!.startSpeed).toBeGreaterThan(1.5);
    expect(tight[2]!.startSpeed).toBeLessThan(1);
    expect(maxDeviation(loose[2]!, 3, 3)).toBeGreaterThan(maxDeviation(tight[2]!, 3, 3) + 0.1);
  });

  it('starts from rest when another command ran in between', () => {
    const out = simulateDrive([
      wp(0, 0), wp(3, 0, 0, { posTolMeters: 0.5 }), wp(3, 3, 0, { posTolMeters: 0.5, stopBefore: true }),
    ], cfg);
    expect(out[2]!.startSpeed).toBe(0);
  });

  it('is slower at reduced speed scaling', () => {
    const full = simulateDrive([wp(0, 0), wp(3, 0)], cfg)[1]!;
    const half = simulateDrive([wp(0, 0), wp(3, 0, 0, { speedScaling: 0.5 })], cfg)[1]!;
    expect(half.duration).toBeGreaterThan(full.duration * 1.3);
  });

  it('turning while driving slows the drive', () => {
    const straight = simulateDrive([wp(0, 0, 0), wp(3, 0, 0)], cfg)[1]!;
    const turning = simulateDrive([wp(0, 0, 0), wp(3, 0, 180, { rotTolDeg: 10 })], cfg)[1]!;
    expect(turning.duration).toBeGreaterThan(straight.duration);
  });

  it('drives slower on a flatter battery, a heavier robot, or with more load elsewhere', () => {
    const time = (opts: Parameters<typeof simulateDrive>[2]) =>
      // A loose tolerance, so the time is dominated by accelerating and cruising.
      simulateDrive([wp(0, 0), wp(4, 0, 0, { posTolMeters: 0.4 })], cfg, opts)[1]!.duration;
    const base = time({});
    expect(time({ batteryVoltage: 11 })).toBeGreaterThan(base);
    expect(time({ mass: 75 })).toBeGreaterThan(base);
    expect(time({ otherLoad: 150 })).toBeGreaterThan(base);
  });

  it('never exceeds the motor\'s free speed at battery voltage', () => {
    const [, seg] = simulateDrive([wp(0, 0), wp(8, 0)], cfg, { otherLoad: 0 });
    const pts = seg!.points;
    let top = 0;
    for (let i = 1; i < pts.length; i++) top = Math.max(top, Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / 0.02);
    const free = 5800 / 60 / 6.75 * 2 * Math.PI * 0.0502044712 * 12.3 / 12;
    expect(top).toBeLessThan(free);
    expect(top).toBeGreaterThan(3);
  });

  it('stops simulating after a command that never settles', () => {
    const out = simulateDrive([wp(0, 0), wp(1, 0, 0, { posTolMeters: 0, rotTolDeg: 0 }), wp(2, 0)], cfg, { maxCommandTime: 1 });
    expect(out[1]!.timedOut).toBe(true);
    expect(out[2]).toBeNull();
  });

  it('reports a timeout when the tolerance can never be met', () => {
    const [, seg] = simulateDrive([wp(0, 0), wp(1, 0, 0, { posTolMeters: 0, rotTolDeg: 0 })], cfg, { maxCommandTime: 1 });
    expect(seg!.timedOut).toBe(true);
  });
});

/**
 * Regression against a real match: AUSC 2026 Q60, NeutralTwoPassToMid_RightTrench
 * from the example project, on the blue alliance. `realDev` and `realTime` were
 * measured from the robot's logged pose for each drive-to-pose command. The
 * simulation runs on defaults (example project constants, battery and load
 * measured from the same log); nothing is fitted to these paths. It currently
 * comes out about 18% faster than the real robot.
 */
describe('simulateDrive vs AUSC Q60 log', () => {
  type Step = [x: number, y: number, rot: number, speed: number, posTol: number, rotTol: number, realDev: number, realTime: number];
  // First pass: starts where the robot was when auto began.
  const passOne: Step[] = [
    [5.80, 0.59, 100, 1.0, 0.50, 20, 0.01, 0.47],
    [8.50, 1.07, 125, 1.0, 0.50, 20, 0.07, 0.90],
    [8.50, 4.00, 125, 0.7, 0.50, 10, 0.23, 1.32],
    [8.15, 4.00, 125, 1.0, 0.30, 30, 0.11, 0.29],
    [7.60, 0.59, 180, 1.0, 0.50, 20, 0.27, 1.31],
    [3.60, 0.59, 180, 1.0, 0.15, 10, 0.39, 1.52],
  ];
  // Second pass: starts at rest after shooting.
  const passTwo: Step[] = [
    [6.00, 0.59, 180, 1.0, 0.40, 20, 0.13, 1.01],
    [6.90, 0.77,  90, 1.0, 0.50, 25, 0.03, 0.48],
    [6.40, 4.07, 110, 1.0, 0.40, 20, 0.29, 1.37],
    [6.20, 4.57, 250, 1.0, 0.30, 75, 0.06, 0.47],
    [5.95, 4.57, 250, 1.0, 0.20, 15, 0.05, 0.17],
    [5.95, 1.54, 250, 1.0, 0.35, 15, 0.04, 1.17],
    [5.95, 0.59, 180, 1.0, 0.40, 20, 0.03, 0.46],
    [3.60, 0.59, 180, 1.0, 0.20,  5, 0.10, 1.21],
  ];

  function run(start: SimPoseTarget, steps: Step[]) {
    const wps = [start, ...steps.map(([x, y, rot, s, pt, rt]) => wp(x, y, rot, { speedScaling: s, posTolMeters: pt, rotTolDeg: rt }))];
    const segs = simulateDrive(wps, cfg).slice(1) as SimSegment[];
    return segs.map((seg, i) => ({
      simDev: maxDeviation(seg, steps[i][0], steps[i][1]),
      realDev: steps[i][6],
      simTime: seg.duration,
      realTime: steps[i][7],
    }));
  }

  const results = [
    ...run(wp(4.38, 0.54, 93), passOne),
    ...run(wp(3.40, 0.54, 180), passTwo),
  ];

  it('bows each path by about as much as the real robot did', () => {
    for (const r of results) {
      expect(Math.abs(r.simDev - r.realDev)).toBeLessThan(0.16);
    }
    // The four clearly curved segments are all predicted as curved.
    for (const i of [2, 4, 5, 8]) expect(results[i].simDev).toBeGreaterThan(0.12);
  });

  it('predicts total driving time within 20%', () => {
    const sim = results.reduce((a, r) => a + r.simTime, 0);
    const real = results.reduce((a, r) => a + r.realTime, 0);
    expect(Math.abs(sim - real) / real).toBeLessThan(0.2);
  });
});
