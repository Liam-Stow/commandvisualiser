import { removeComments } from '../parser/cppParser';
import { MOTORS, motorConstants } from './motors';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface PidGains {
  p: number;
  i: number;
  d: number;
}

/**
 * One robot's swerve drive hardware and motor controller settings, as set in
 * the robot project's `SwerveModule.h` / `SwerveModule.cpp`.
 */
export interface DriveHardware {
  /** "Comp", "Practice", or "Robot" when the code doesn't distinguish. */
  name: string;
  /** Key into MOTORS, e.g. "KrakenX60FOC". */
  motor: string;
  gearRatio: number;
  /** Metres. */
  wheelRadius: number;
  /** Velocity loop gains, in volts and wheel turns per second. */
  kS: number;
  kV: number;
  kP: number;
  /** Amps. Infinity when not limited. */
  statorLimit: number;
  /** Sustained supply current limit (A). Infinity when not limited. */
  supplyLimit: number;
  /** Steering motor, key into MOTORS. */
  turnMotor: string;
  turnGearRatio: number;
  /** Steering position gain, volts per module turn of error. */
  turnKP: number;
}

/**
 * Drivebase constants that shape how a drive-to-pose command actually moves
 * the robot. Mirrors the robot project's `DrivebaseConfig.h` and swerve module.
 */
export interface DriveConfig {
  /** Wheel speed limit applied when desaturating module states (m/s). */
  maxVelocity: number;
  /** Clamp on the translation PID output (m/s). */
  maxP2pVelocity: number;
  /** Per-axis slew rate limit on x and y speed (m/s²). */
  maxP2pAccel: number;
  /** Slew rate limit on rotation speed (rad/s²). */
  maxP2pAngularAccel: number;
  translationPid: PidGains;
  /**
   * Rotation PID. As in `SubDrivebase::CalcDriveToPoseSpeeds`, its error is
   * measured in turns and its output is treated as rad/s.
   */
  rotationPid: PidGains;
  /** Distance from robot centre to the furthest swerve module (m). */
  moduleRadius: number;
  /** One entry per robot the code configures (comp and practice bots). */
  hardware: DriveHardware[];
  /** Constant names that were read from the project, rather than defaulted. */
  foundNames: string[];
  /** Things in the project the simulation couldn't use as written. */
  warnings: string[];
}

/** The 2026 comp bot: Kraken X60 (FOC) on SDS L2, from the example project. */
export const DEFAULT_HARDWARE: DriveHardware = {
  name: 'Robot',
  motor: 'KrakenX60FOC',
  gearRatio: 6.75,
  wheelRadius: 0.0502044712,
  kS: 0.096844,
  kV: 0.78528125,
  kP: 0.017401,
  statorLimit: 80,
  supplyLimit: 40,
  turnMotor: 'Falcon500',
  turnGearRatio: 150 / 7,
  turnKP: 60,
};

/** Values from the example project, used when a constant isn't found. */
export const DEFAULT_DRIVE_CONFIG: DriveConfig = {
  maxVelocity: 4,
  maxP2pVelocity: 4,
  maxP2pAccel: 15,
  maxP2pAngularAccel: 6 * 2 * Math.PI,
  translationPid: { p: 5, i: 0, d: 0 },
  rotationPid: { p: 33, i: 0, d: 0 },
  moduleRadius: Math.hypot(0.281, 0.281),
  hardware: [DEFAULT_HARDWARE],
  foundNames: [],
  warnings: [],
};

// ─── Unit parsing ─────────────────────────────────────────────────────────────

const FT = 0.3048;
const TURN = 2 * Math.PI;
const DEG = Math.PI / 180;

/** Convert a units-library literal to SI (m, m/s, m/s², rad/s², A). Returns null if unrecognised. */
function parseUnitLiteral(s: string): number | null {
  const m = s.trim().match(/^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*(?:_(\w+))?$/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  const unit = m[2] ?? '';
  const factors: Record<string, number> = {
    '': 1,
    m: 1, cm: 0.01, mm: 0.001, ft: FT, in: 0.0254,
    mps: 1, fps: FT,
    mps_sq: 1, fps_sq: FT,
    tr_per_s_sq: TURN, rad_per_s_sq: 1, deg_per_s_sq: DEG,
    A: 1,
  };
  return unit in factors ? v * factors[unit] : null;
}

/** Split a brace/paren initializer into its top-level comma-separated parts. */
function initializerParts(init: string): string[] {
  const inner = init.trim().replace(/^[\w:<>, ]*?[{(]/, '').replace(/[})]\s*$/, '');
  return inner.split(',').map(p => p.trim()).filter(Boolean);
}

/** A C++ type: `double`, `wpi::units::meter_t`, `std::array<double, 3>`. */
const TYPE = String.raw`[\w:]+(?:\s*<[^;{}()]*>)?`;

/**
 * Find the initializer of a `const`/`constexpr` definition of `name`.
 * Handles `T NAME = v;`, `T NAME{v};` and `T NAME(v);`.
 */
function findDefinition(code: string, name: string): string | null {
  const re = new RegExp(
    String.raw`(?:constexpr|const)\s+${TYPE}\s+${name}\s*(?:=\s*([^;]+)|(\{[^;]*\})|(\([^;]*\)))\s*;`,
  );
  const m = re.exec(code);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3]).trim();
}

/** Body of a function definition like `T MakeKrakenDriveConfig() { ... }`, by brace matching. */
function functionBodies(code: string, nameRe: RegExp): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = [];
  const re = new RegExp(String.raw`\b(${nameRe.source})\s*\([^)]*\)\s*\{`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    let depth = 1, i = m.index + m[0].length;
    while (i < code.length && depth > 0) {
      if (code[i] === '{') depth++;
      else if (code[i] === '}') depth--;
      i++;
    }
    out.push({ name: m[1], body: code.slice(m.index + m[0].length, i - 1) });
  }
  return out;
}

function assignedNumber(body: string, lhs: RegExp): number | null {
  const m = new RegExp(String.raw`${lhs.source}\s*=\s*\{?\s*(?:\.\w+\s*=\s*)?([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*(?:_\w+)?`).exec(body);
  return m ? parseFloat(m[1]) : null;
}

// ─── Extraction ──────────────────────────────────────────────────────────────

/** Motor controller settings for one drive motor family (TalonFX or SPARK). */
interface MotorControllerConfig {
  turnKP?: number;
  kS?: number;
  kV?: number;
  kP?: number;
  statorLimit?: number;
  supplyLimit?: number;
}

/** What one source file contributes; merged across files by buildDriveConfig. */
export interface DriveConfigPart extends Partial<Omit<DriveConfig, 'hardware' | 'warnings'>> {
  warnings?: string[];
  gearRatio?: number;
  turnGearRatio?: number;
  /** Per robot ("Comp", "Practice", "Robot"): motors and wheel radius. */
  robots?: Record<string, RobotPart>;
  /** Per controller family ("talon", "spark"): velocity loop and current limits. */
  controllers?: Record<string, MotorControllerConfig>;
}

interface RobotPart { motor?: string; turnMotor?: string; wheelRadius?: number }

const ROBOT_NAMES: Record<string, string> = { COMP_: 'Comp', PRACTICE_: 'Practice', '': 'Robot' };

/** Which controller family drives a motor. */
function controllerFamily(motor: string): string {
  return /^(Kraken|Falcon)/.test(motor) ? 'talon' : 'spark';
}

/**
 * Read whichever drivebase constants are defined in one source file.
 * Returns only the fields it found, so results from several files can be merged.
 */
export function extractDriveConfig(rawCode: string): DriveConfigPart {
  if (!/MAX_P2P|P2P_\w*PID|_POSITION|DRIVE_GEAR_RATIO|DRIVE_MOTOR|WHEEL_RADIUS|Make\w*DriveConfig/.test(rawCode)) return {};
  const code = removeComments(rawCode);
  const out: DriveConfigPart = {};
  const found: string[] = [];

  const scalars: [string, 'maxVelocity' | 'maxP2pVelocity' | 'maxP2pAccel' | 'maxP2pAngularAccel'][] = [
    ['MAX_VELOCITY', 'maxVelocity'],
    ['MAX_P2P_VELOCITY', 'maxP2pVelocity'],
    ['MAX_P2P_ACCEL', 'maxP2pAccel'],
    ['MAX_P2P_ANGULAR_ACCEL', 'maxP2pAngularAccel'],
  ];
  for (const [name, key] of scalars) {
    const init = findDefinition(code, name);
    const v = init !== null ? parseUnitLiteral(init.replace(/^[{(]|[})]$/g, '')) : null;
    if (v !== null) { out[key] = v; found.push(name); }
  }

  const pids: [string, 'translationPid' | 'rotationPid'][] = [
    ['P2P_TRANSLATION_PID', 'translationPid'],
    ['P2P_ROTATION_PID', 'rotationPid'],
  ];
  for (const [name, key] of pids) {
    const init = findDefinition(code, name);
    if (init === null) continue;
    const [p, i = 0, d = 0] = initializerParts(init).map(Number);
    if ([p, i, d].every(Number.isFinite)) { out[key] = { p, i, d }; found.push(name); }
  }

  let radius = 0;
  for (const name of ['FL_POSITION', 'FR_POSITION', 'BL_POSITION', 'BR_POSITION']) {
    const init = findDefinition(code, name);
    if (init === null) continue;
    const [x, y] = initializerParts(init).map(parseUnitLiteral);
    if (x != null && y != null) {
      radius = Math.max(radius, Math.hypot(x, y));
      found.push(name);
    }
  }
  if (radius > 0) out.moduleRadius = radius;

  // ── Swerve module hardware (SwerveModule.h) ──
  for (const [name, key] of [['DRIVE_GEAR_RATIO', 'gearRatio'], ['TURNING_GEAR_RATIO', 'turnGearRatio']] as const) {
    const init = findDefinition(code, name);
    if (init === null) continue;
    // e.g. `6.75` or `150.0 / 7.0`
    const parts = init.split('/').map(Number);
    const v = parts.length === 2 ? parts[0] / parts[1] : parts[0];
    if (Number.isFinite(v) && v > 0) { out[key] = v; found.push(name); }
  }
  for (const [prefix, robot] of Object.entries(ROBOT_NAMES)) {
    for (const [name, key] of [[`${prefix}DRIVE_MOTOR`, 'motor'], [`${prefix}TURN_MOTOR`, 'turnMotor']] as const) {
      const motor = findDefinition(code, name)?.match(/DCMotor::(\w+)\s*\(/)?.[1];
      if (motor && motor in MOTORS) {
        out.robots ??= {};
        (out.robots[robot] ??= {})[key] = motor;
        found.push(name);
      } else if (motor) {
        (out.warnings ??= []).push(`${name}: unknown motor DCMotor::${motor}(), using the default instead.`);
      }
    }
    const wheelInit = findDefinition(code, `${prefix}WHEEL_RADIUS`);
    const wheelRadius = wheelInit !== null ? parseUnitLiteral(wheelInit) : null;
    if (wheelRadius !== null) {
      out.robots ??= {};
      (out.robots[robot] ??= {}).wheelRadius = wheelRadius;
      found.push(`${prefix}WHEEL_RADIUS`);
    }
  }

  // ── Steering motor controller configs (SwerveModule.cpp) ──
  for (const { name, body } of functionBodies(code, /Make\w*TurnConfig/)) {
    const family = /Kraken|Falcon|Talon/i.test(name) ? 'talon' : 'spark';
    const kP = family === 'talon'
      ? assignedNumber(body, /Slot0\.kP/)
      : assignedNumber(body, /slot0\.p/);
    if (kP !== null) {
      ((out.controllers ??= {})[`${family}Turn`] ??= {}).turnKP = kP;
      found.push(`${name}()`);
    }
  }

  // ── Drive motor controller configs (SwerveModule.cpp) ──
  for (const { name, body } of functionBodies(code, /Make\w*DriveConfig/)) {
    const family = /Kraken|Falcon|Talon/i.test(name) ? 'talon' : 'spark';
    const cfg: MotorControllerConfig = {};
    if (family === 'talon') {
      // Velocity control uses Slot1 when it's set, otherwise Slot0.
      const slot = /Slot1\./.test(body) ? 'Slot1' : 'Slot0';
      cfg.kS = assignedNumber(body, new RegExp(String.raw`${slot}\.kS`)) ?? undefined;
      cfg.kV = assignedNumber(body, new RegExp(String.raw`${slot}\.kV`)) ?? undefined;
      cfg.kP = assignedNumber(body, new RegExp(String.raw`${slot}\.kP`)) ?? undefined;
      cfg.statorLimit = assignedNumber(body, /StatorCurrentLimit/) ?? undefined;
      cfg.supplyLimit = (assignedNumber(body, /SupplyCurrentLowerLimit/) ?? assignedNumber(body, /SupplyCurrentLimit/)) ?? undefined;
    } else {
      const slot = /slot1\./.test(body) ? 'slot1' : 'slot0';
      cfg.kS = assignedNumber(body, new RegExp(String.raw`${slot}\.feedForward\.kS`)) ?? undefined;
      cfg.kV = assignedNumber(body, new RegExp(String.raw`${slot}\.feedForward\.kV`)) ?? undefined;
      cfg.kP = assignedNumber(body, new RegExp(String.raw`${slot}\.p`)) ?? undefined;
      cfg.statorLimit = assignedNumber(body, /smartCurrentLimit/) ?? undefined;
    }
    if (Object.values(cfg).some(v => v !== undefined)) {
      (out.controllers ??= {})[family] = cfg;
      found.push(`${name}()`);
    }
  }

  if (found.length > 0) out.foundNames = found;
  return out;
}

/** Merge per-file results over the defaults. */
export function buildDriveConfig(parts: DriveConfigPart[]): DriveConfig {
  const cfg: DriveConfig = { ...DEFAULT_DRIVE_CONFIG, hardware: [], foundNames: [], warnings: [] };
  let gearRatio: number | undefined;
  let turnGearRatio: number | undefined;
  const robots: Record<string, RobotPart> = {};
  const controllers: Record<string, MotorControllerConfig> = {};

  for (const part of parts) {
    const { foundNames, warnings, robots: r, controllers: c, gearRatio: g, turnGearRatio: tg, ...rest } = part;
    if (warnings) cfg.warnings.push(...warnings);
    if (tg !== undefined) turnGearRatio = tg;
    Object.assign(cfg, rest);
    if (foundNames) cfg.foundNames.push(...foundNames);
    if (g !== undefined) gearRatio = g;
    for (const [name, v] of Object.entries(r ?? {})) robots[name] = { ...robots[name], ...v };
    for (const [family, v] of Object.entries(c ?? {})) controllers[family] = { ...controllers[family], ...v };
  }

  // A plain DRIVE_MOTOR/WHEEL_RADIUS applies to every robot; prefixed ones override it.
  const shared = robots.Robot ?? {};
  const named = Object.keys(robots).filter(n => n !== 'Robot');
  const names = named.length > 0 ? ['Comp', 'Practice'].filter(n => named.includes(n)) : ['Robot'];
  for (const name of names) {
    const r = { ...shared, ...robots[name] };
    const motor = r.motor ?? DEFAULT_HARDWARE.motor;
    const ctl = controllers[controllerFamily(motor)] ?? {};
    // Defaults are Kraken values: only borrow them for a TalonFX.
    const gr = gearRatio ?? DEFAULT_HARDWARE.gearRatio;
    // Without a kV, assume an ideal one: the motor's back-EMF per wheel turn/s.
    const idealKV = motorConstants(MOTORS[motor]).kE * gr * 2 * Math.PI;
    const base = controllerFamily(motor) === 'talon'
      ? DEFAULT_HARDWARE
      : { ...DEFAULT_HARDWARE, kS: 0, kV: idealKV, kP: 0, statorLimit: Infinity, supplyLimit: Infinity };
    cfg.hardware.push({
      name,
      motor,
      gearRatio: gr,
      wheelRadius: r.wheelRadius ?? DEFAULT_HARDWARE.wheelRadius,
      kS: ctl.kS ?? base.kS,
      kV: ctl.kV ?? base.kV,
      kP: ctl.kP ?? base.kP,
      statorLimit: ctl.statorLimit ?? base.statorLimit,
      supplyLimit: ctl.supplyLimit ?? base.supplyLimit,
      turnMotor: r.turnMotor ?? DEFAULT_HARDWARE.turnMotor,
      turnGearRatio: turnGearRatio ?? DEFAULT_HARDWARE.turnGearRatio,
      turnKP: controllers[`${controllerFamily(r.turnMotor ?? DEFAULT_HARDWARE.turnMotor)}Turn`]?.turnKP
        ?? DEFAULT_HARDWARE.turnKP,
    });
    // kV is volts per wheel turn per second; flag values far from what the motor needs.
    const kV = cfg.hardware[cfg.hardware.length - 1].kV;
    if (kV > 2 * idealKV || kV < 0.5 * idealKV) {
      const label = name === 'Robot' ? 'Drive' : `${name} bot drive`;
      cfg.warnings.push(
        `${label} kV is ${kV}, but a ${motor} on ${+gr.toFixed(2)}:1 needs about ${idealKV.toFixed(2)} ` +
        'volts per wheel turn per second. Check its units: paths will be wrong.',
      );
    }
  }
  return cfg;
}
