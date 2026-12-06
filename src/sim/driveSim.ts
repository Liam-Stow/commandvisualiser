import { DEFAULT_HARDWARE, type DriveConfig, type DriveHardware } from './driveConfig';
import { MOTORS, motorConstants } from './motors';

/**
 * Simulates a chain of drive-to-pose commands the way the robot code runs
 * them (`SubDrivebase::CalcDriveToPoseSpeeds`, `Drive` and `IsAtPose`):
 *
 *  1. Translation PID on the distance to the target, clamped to
 *     MAX_P2P_VELOCITY, pointed straight at the target.
 *  2. Separate slew rate limiters on x and y speed (MAX_P2P_ACCEL), and on
 *     rotation speed (MAX_P2P_ANGULAR_ACCEL).
 *  3. Rotation PID on heading error in turns, output treated as rad/s.
 *  4. Everything multiplied by the command's speed scaling.
 *  5. Wheel speeds desaturated to MAX_VELOCITY, so turning while driving
 *     slows the translation.
 *  6. Each module's drive motor runs a velocity loop (kS + kV·target +
 *     kP·error volts, capped at battery voltage), and the motor's own
 *     physics (back-EMF, resistance, stator and supply current limits) turns
 *     that into wheel force. Sideways wheel slip is resisted by tyre grip.
 *  7. Modules steer at the speed their turn motor allows (position kP,
 *     capped at battery voltage, never more than 90° thanks to Optimize),
 *     and drive speed is cosine-scaled by steering error, as SwerveModule does.
 *
 * Every constant comes from the robot code except the battery (resting
 * voltage, internal resistance), the current other mechanisms draw, and robot
 * mass. The user sets those; defaults are measured from the AUSC 2026 Q60 log.
 *
 * The limiters and PID controllers are members of the subsystem, so their
 * state carries from one command to the next. Each command ends once the
 * robot is inside both its position and rotation tolerance, which is usually
 * while it's still moving: that leftover speed is what bends the next path.
 */

export interface SimPoseTarget {
  x: number;
  y: number;
  /** Target heading (degrees). */
  rotation: number;
  speedScaling: number;
  posTolMeters: number;
  rotTolDeg: number;
  /** The robot was stopped by some other command before this one started. */
  stopBefore?: boolean;
}

export interface SimSegment {
  /** Field positions (metres) from the start of this command to where it ended. */
  points: [number, number][];
  /** Seconds from this command starting to it finishing. */
  duration: number;
  /** Robot speed when the command started (m/s). */
  startSpeed: number;
  /** The command never got within tolerance before the time limit. */
  timedOut: boolean;
}

export interface DriveSimOptions {
  /** Robot loop period (s). */
  dt?: number;
  /** Battery voltage at rest (V). */
  batteryVoltage?: number;
  /**
   * Battery internal resistance plus wiring (Ω). Voltage sags by this times
   * the drive's supply current.
   */
  batteryResistance?: number;
  /** Current drawn by everything except the drive (A), e.g. shooter and intake. */
  otherLoad?: number;
  /** Robot mass with bumpers and battery (kg). */
  mass?: number;
  /** Which robot's hardware to use. Defaults to the first in the config. */
  hardware?: DriveHardware;
  /** Give up on a command after this long (s). */
  maxCommandTime?: number;
  /** Starting heading (degrees). Defaults to the first waypoint's rotation. */
  startRotation?: number;
}

/** Battery at the start of auto in AUSC 2026 Q60. */
export const DEFAULT_BATTERY_VOLTAGE = 12.3;
/** Battery plus wiring, from PDH voltage vs current in AUSC 2026 Q60 (typically 0.015–0.03 Ω). */
export const DEFAULT_BATTERY_RESISTANCE = 0.021;
// TODO: read robot mass from drivebaseConfig once it moves there from SIM_ROBOT_MASS.
export const DEFAULT_MASS = 60;
/** Non-drive current through auto in AUSC 2026 Q60 (PDH total minus drive supply current). */
export const DEFAULT_OTHER_LOAD = 40;

/** Physics substeps per robot loop. */
const SUBSTEPS = 4;
/** Tyre grip coefficient for sideways slip. */
const GRIP = 1.0;
const GRAVITY = 9.81;
/** Moment of inertia as a fraction of mass × module radius² (a uniform square robot). */
const INERTIA_FACTOR = 0.8;

const TURN = 2 * Math.PI;

/** Wrap an angle in turns to [-0.5, 0.5). */
function wrapTurns(t: number): number {
  return t - Math.floor(t + 0.5);
}

class Pid {
  private integral = 0;
  private prevError = 0;
  private started = false;
  private readonly gains: { p: number; i: number; d: number };
  constructor(gains: { p: number; i: number; d: number }) { this.gains = gains; }
  calculate(error: number, dt: number): number {
    this.integral += error * dt;
    const deriv = this.started ? (error - this.prevError) / dt : 0;
    this.prevError = error;
    this.started = true;
    return this.gains.p * error + this.gains.i * this.integral + this.gains.d * deriv;
  }
}

function slew(prev: number, target: number, maxStep: number): number {
  return prev + Math.max(-maxStep, Math.min(maxStep, target - prev));
}

/**
 * Simulate driving to each target pose in order, starting at rest on the first.
 * Returns one entry per target; entry 0 is null since the robot starts there.
 * If a command never gets within tolerance the robot code would wait on it
 * forever, so simulation stops there and later entries are null.
 */
export function simulateDrive(
  targets: SimPoseTarget[],
  cfg: DriveConfig,
  opts: DriveSimOptions = {},
): (SimSegment | null)[] {
  if (targets.length === 0) return [];
  const dt = opts.dt ?? 0.02;
  const maxTime = opts.maxCommandTime ?? 15;
  const vRest = opts.batteryVoltage ?? DEFAULT_BATTERY_VOLTAGE;
  const rBatt = opts.batteryResistance ?? DEFAULT_BATTERY_RESISTANCE;
  const otherLoad = opts.otherLoad ?? DEFAULT_OTHER_LOAD;
  // Battery voltage now, updated each substep from the last substep's current draw.
  let vBatt = vRest - rBatt * otherLoad;
  let supplyAmps = 0;
  const mass = opts.mass ?? DEFAULT_MASS;
  const hw = opts.hardware ?? cfg.hardware?.[0] ?? DEFAULT_HARDWARE;
  const { R, kT, kE } = motorConstants(MOTORS[hw.motor] ?? MOTORS.KrakenX60FOC);
  const circ = 2 * Math.PI * hw.wheelRadius;
  const inertia = INERTIA_FACTOR * mass * cfg.moduleRadius ** 2;
  const gripForce = GRIP * mass * GRAVITY / 4;
  const h = dt / SUBSTEPS;
  const turnSpec = MOTORS[hw.turnMotor] ?? MOTORS.Falcon500;
  /** Module turns per second per volt on the steering motor. */
  const steerRatePerVolt = turnSpec.freeSpeedRpm / 60 / 12 / hw.turnGearRatio;

  const transPid = new Pid(cfg.translationPid);
  const rotPid = new Pid(cfg.rotationPid);

  // Robot state (field frame). Heading in radians.
  let x = targets[0].x, y = targets[0].y;
  let heading = (opts.startRotation ?? targets[0].rotation) * Math.PI / 180;
  let vx = 0, vy = 0, omega = 0;
  // Slew limiter state (these persist between commands on the robot).
  let lx = 0, ly = 0, lw = 0;

  // Angle each module is pointing, relative to the robot (radians).
  const angles = [0, 0, 0, 0];

  /** Wheel force (N) from one drive motor, given target and actual wheel speed (m/s). */
  const motorForce = (target: number, actual: number): number => {
    const tgt = target / circ, rps = actual / circ;
    let volts = (Math.abs(tgt) > 1e-3 ? Math.sign(tgt) * hw.kS : 0) + hw.kV * tgt + hw.kP * (tgt - rps);
    volts = Math.max(-vBatt, Math.min(vBatt, volts));
    let amps = (volts - kE * rps * hw.gearRatio * 2 * Math.PI) / R;
    amps = Math.max(-hw.statorLimit, Math.min(hw.statorLimit, amps));
    // Supply current ≈ stator current × duty cycle.
    if (Math.abs(volts) > 0.1) {
      const cap = hw.supplyLimit * vBatt / Math.abs(volts);
      amps = Math.max(-cap, Math.min(cap, amps));
    }
    supplyAmps += Math.max(0, amps * volts / vBatt);
    return kT * amps * hw.gearRatio / hw.wheelRadius;
  };

  /** Advance the robot one loop, given commanded chassis speeds (field frame). */
  const follow = (cx: number, cy: number, cw: number) => {
    for (let s = 0; s < SUBSTEPS; s++) {
      let fx = 0, fy = 0, torque = 0;
      supplyAmps = 0;
      for (let m = 0; m < 4; m++) {
        const a = heading + Math.PI / 4 + m * Math.PI / 2;
        const rx = cfg.moduleRadius * Math.cos(a), ry = cfg.moduleRadius * Math.sin(a);
        // Commanded and actual velocity of this module.
        const mx = cx - cw * ry, my = cy + cw * rx;
        let target = Math.hypot(mx, my);
        // Steer toward the commanded direction, flipping the wheel if that's closer (Optimize).
        if (target > 1e-3) {
          let err = Math.atan2(my, mx) - heading - angles[m];
          err = Math.atan2(Math.sin(err), Math.cos(err));
          if (Math.abs(err) > Math.PI / 2) { err -= Math.sign(err) * Math.PI; target = -target; }
          const volts = Math.max(-vBatt, Math.min(vBatt, hw.turnKP * err / (2 * Math.PI)));
          const step = volts * steerRatePerVolt * 2 * Math.PI * h;
          angles[m] += Math.abs(step) > Math.abs(err) ? err : step;
          target *= Math.cos(err - (Math.abs(step) > Math.abs(err) ? err : step)); // CosineScale
        } else {
          target = 0;
        }
        const dx = Math.cos(heading + angles[m]), dy = Math.sin(heading + angles[m]);
        const ux = vx - omega * ry, uy = vy + omega * rx;
        const along = ux * dx + uy * dy;
        const side = -ux * dy + uy * dx;
        const fAlong = motorForce(target, along);
        // Tyre grip: each module carries a quarter of the mass, and the force
        // removes half its sideways slip per substep (all of it overshoots once
        // the four modules couple through rotation), capped at what grip allows.
        const fSide = Math.max(-gripForce, Math.min(gripForce, -side * (mass / 4) / 2 / h));
        const fmx = fAlong * dx - fSide * dy, fmy = fAlong * dy + fSide * dx;
        fx += fmx; fy += fmy;
        torque += rx * fmy - ry * fmx;
      }
      vBatt = Math.max(4, vRest - rBatt * (supplyAmps + otherLoad));
      vx += fx / mass * h;
      vy += fy / mass * h;
      omega += torque / inertia * h;
      x += vx * h;
      y += vy * h;
      heading += omega * h;
    }
  };

  const out: (SimSegment | null)[] = [null];

  for (let i = 1; i < targets.length; i++) {
    const wp = targets[i];
    if (wp.stopBefore) { vx = 0; vy = 0; omega = 0; }

    const targetHeadingTurns = wp.rotation / 360;
    const startSpeed = Math.hypot(vx, vy);
    const points: [number, number][] = [[x, y]];
    let t = 0;
    let timedOut = false;

    for (;;) {
      const dx = wp.x - x, dy = wp.y - y;
      const dist = Math.hypot(dx, dy);
      const rotErrTurns = wrapTurns(targetHeadingTurns - heading / TURN);

      // IsAtPose — checked against the pose the robot is at this loop.
      if (dist < wp.posTolMeters && Math.abs(rotErrTurns * 360) < wp.rotTolDeg) break;
      if (t >= maxTime) { timedOut = true; break; }

      // Translation: PID on distance, clamped, pointed at the target.
      let speed = transPid.calculate(dist, dt);
      speed = Math.max(-cfg.maxP2pVelocity, Math.min(cfg.maxP2pVelocity, speed));
      const ux = dist > 1e-9 ? dx / dist : 0, uy = dist > 1e-9 ? dy / dist : 0;
      lx = slew(lx, speed * ux, cfg.maxP2pAccel * dt);
      ly = slew(ly, speed * uy, cfg.maxP2pAccel * dt);

      // Rotation: PID on error in turns, output used as rad/s.
      const w = rotPid.calculate(rotErrTurns, dt);
      lw = slew(lw, w, cfg.maxP2pAngularAccel * dt);

      // Speed scaling, then desaturate wheel speeds.
      let cx = lx * wp.speedScaling, cy = ly * wp.speedScaling, cw = lw * wp.speedScaling;
      let wheel = 0;
      for (let m = 0; m < 4; m++) {
        const a = heading + Math.PI / 4 + m * Math.PI / 2;
        const rx = cfg.moduleRadius * Math.cos(a), ry = cfg.moduleRadius * Math.sin(a);
        wheel = Math.max(wheel, Math.hypot(cx - cw * ry, cy + cw * rx));
      }
      if (wheel > cfg.maxVelocity) {
        const k = cfg.maxVelocity / wheel;
        cx *= k; cy *= k; cw *= k;
      }

      follow(cx, cy, cw);
      t += dt;
      points.push([x, y]);
    }

    // The command's FinallyDo commands zero speed for one loop before the next starts.
    follow(0, 0, 0);
    points.push([x, y]);

    out.push({ points, duration: t, startSpeed, timedOut });
    if (timedOut) break;
  }
  while (out.length < targets.length) out.push(null);

  return out;
}
