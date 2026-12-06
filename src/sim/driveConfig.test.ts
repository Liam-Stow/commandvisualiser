import { describe, it, expect } from 'vitest';
import { extractDriveConfig, buildDriveConfig, DEFAULT_DRIVE_CONFIG } from './driveConfig';
import exampleConfig from '../../example-project-main/include/DrivebaseConfig.h?raw';

const HEADER = `
namespace DrivebaseConfig {
  constexpr units::meters_per_second_t MAX_VELOCITY = 4.5_mps;
  constexpr units::turns_per_second_t MAX_TELEOP_ANGULAR_VELOCITY = 290_deg_per_s;
  constexpr units::meters_per_second_t MAX_P2P_VELOCITY = 3_mps;
  constexpr units::meters_per_second_squared_t MAX_P2P_ACCEL = 10_mps_sq; // tuned
  constexpr units::turns_per_second_squared_t MAX_P2P_ANGULAR_ACCEL = 2_tr_per_s_sq;
  constexpr frc::Translation2d FL_POSITION{+0.3_m, +0.4_m};
  constexpr frc::Translation2d BR_POSITION{-0.3_m, -0.4_m};
  // const frc::PIDController P2P_TRANSLATION_PID{99, 0, 0};
  const frc::PIDController P2P_TRANSLATION_PID{6, 0.1, 0.5};
  const frc::PIDController P2P_ROTATION_PID = frc::PIDController(20, 0, 0);
}`;

describe('extractDriveConfig', () => {
  const cfg = extractDriveConfig(HEADER);

  it('reads velocities and accelerations in SI units', () => {
    expect(cfg.maxVelocity).toBeCloseTo(4.5);
    expect(cfg.maxP2pVelocity).toBeCloseTo(3);
    expect(cfg.maxP2pAccel).toBeCloseTo(10);
    expect(cfg.maxP2pAngularAccel).toBeCloseTo(2 * 2 * Math.PI);
  });

  it('reads PID gains, ignoring commented-out definitions', () => {
    expect(cfg.translationPid).toEqual({ p: 6, i: 0.1, d: 0.5 });
    expect(cfg.rotationPid).toEqual({ p: 20, i: 0, d: 0 });
  });

  it('uses the furthest swerve module for the turning radius', () => {
    expect(cfg.moduleRadius).toBeCloseTo(0.5);
  });

  it('does not mistake usages for definitions', () => {
    expect(extractDriveConfig('frc::SlewRateLimiter<units::meters_per_second> _x{DrivebaseConfig::MAX_P2P_ACCEL};')).toEqual({});
  });

  it('reads the example project config', () => {
    const merged = buildDriveConfig([extractDriveConfig(exampleConfig)]);
    expect({ ...merged, foundNames: [] }).toEqual({ ...DEFAULT_DRIVE_CONFIG, foundNames: [] });
    expect(merged.foundNames).toHaveLength(10);
  });
});

describe('buildDriveConfig', () => {
  it('falls back to defaults for anything not found', () => {
    const cfg = buildDriveConfig([{ maxP2pAccel: 8, foundNames: ['MAX_P2P_ACCEL'] }, {}]);
    expect(cfg.maxP2pAccel).toBe(8);
    expect(cfg.maxVelocity).toBe(DEFAULT_DRIVE_CONFIG.maxVelocity);
    expect(cfg.foundNames).toEqual(['MAX_P2P_ACCEL']);
  });
});

// Excerpts in the 2027 template's layout (drivebaseConfig namespace, SwerveModule.h/.cpp).
const NEXT_YEAR_CONFIG = `
namespace drivebaseConfig {
constexpr wpi::units::meters_per_second_t MAX_VELOCITY = 4_mps;
constexpr wpi::units::meters_per_second_squared_t MAX_P2P_ACCEL = 15_mps_sq;
constexpr std::array<double, 3> P2P_TRANSLATION_PID{5, 0, 0};
constexpr std::array<double, 3> P2P_ROTATION_PID{26, 0, 0};
}`;

const NEXT_YEAR_MODULE_H = `
class SwerveModule {
 public:
  static constexpr double TURNING_GEAR_RATIO = 150.0 / 7.0;
  static constexpr double DRIVE_GEAR_RATIO = 6.75;  // L2 - Fast kit
  static constexpr wpi::math::DCMotor COMP_DRIVE_MOTOR = wpi::math::DCMotor::KrakenX60FOC();
  static constexpr wpi::math::DCMotor COMP_TURN_MOTOR = wpi::math::DCMotor::Falcon500();
  static constexpr wpi::units::meter_t COMP_WHEEL_RADIUS = 0.0502044712_m;
  static constexpr wpi::math::DCMotor PRACTICE_DRIVE_MOTOR = wpi::math::DCMotor::NEO();
  static constexpr wpi::math::DCMotor PRACTICE_TURN_MOTOR = wpi::math::DCMotor::NEO();
  static constexpr wpi::units::meter_t PRACTICE_WHEEL_RADIUS = 49.5_mm;
};`;

const NEXT_YEAR_MODULE_CPP = `
ctre::phoenix6::configs::TalonFXConfiguration MakeKrakenTurnConfig() {
  ctre::phoenix6::configs::TalonFXConfiguration config;
  config.Slot0.kP = 60.0;  // Volts per module turn of error
  config.CurrentLimits.SupplyCurrentLowerLimit = 30.0_A;
  return config;
}
ctre::phoenix6::configs::TalonFXConfiguration MakeKrakenDriveConfig() {
  ctre::phoenix6::configs::TalonFXConfiguration config;
  config.Slot1.kP = 0.02;
  config.Slot1.kS = 0.1;    // Volts
  config.Slot1.kV = 0.8;  // Volts per wheel turn per second
  config.CurrentLimits.SupplyCurrentLowerLimit = 45.0_A;
  config.CurrentLimits.SupplyCurrentLimit = 60.0_A;
  config.CurrentLimits.StatorCurrentLimit = 90.0_A;
  return config;
}
devices::ICSparkMaxConfig MakeNeoTurnConfig() {
  devices::ICSparkMaxConfig config;
  config.base.closedLoop.slot0.p = 50.0;
  return config;
}
devices::ICSparkMaxConfig MakeNeoDriveConfig() {
  devices::ICSparkMaxConfig config;
  config.base.smartCurrentLimit = {.stallLimit = 40_A};
  config.base.closedLoop.slot1.p = 0.072;
  config.base.closedLoop.slot1.feedForward.kV = 0.9;
  return config;
}`;

describe('next year\'s template layout', () => {
  const cfg = buildDriveConfig([NEXT_YEAR_CONFIG, NEXT_YEAR_MODULE_H, NEXT_YEAR_MODULE_CPP].map(extractDriveConfig));

  it('reads std::array PID gains', () => {
    expect(cfg.translationPid).toEqual({ p: 5, i: 0, d: 0 });
    expect(cfg.rotationPid).toEqual({ p: 26, i: 0, d: 0 });
  });

  it('makes one hardware entry per robot', () => {
    expect(cfg.hardware.map(h => h.name)).toEqual(['Comp', 'Practice']);
  });

  it('reads the comp bot\'s TalonFX drive and turn settings', () => {
    const comp = cfg.hardware[0];
    expect(comp.motor).toBe('KrakenX60FOC');
    expect(comp.turnMotor).toBe('Falcon500');
    expect(comp.gearRatio).toBeCloseTo(6.75);
    expect(comp.turnGearRatio).toBeCloseTo(150 / 7);
    expect(comp.wheelRadius).toBeCloseTo(0.0502);
    expect(comp).toMatchObject({ kS: 0.1, kV: 0.8, kP: 0.02, statorLimit: 90, supplyLimit: 45, turnKP: 60 });
  });

  it('has nothing to warn about', () => {
    expect(cfg.warnings).toEqual([]);
  });

  it('reads the practice bot\'s SPARK drive and turn settings', () => {
    const practice = cfg.hardware[1];
    expect(practice.motor).toBe('NEO');
    expect(practice.wheelRadius).toBeCloseTo(0.0495);
    expect(practice).toMatchObject({ kS: 0, kV: 0.9, kP: 0.072, statorLimit: 40, supplyLimit: Infinity, turnKP: 50 });
  });
});

describe('warnings', () => {
  it('flags an unknown motor and falls back to the default', () => {
    const cfg = buildDriveConfig([extractDriveConfig(
      'static constexpr wpi::math::DCMotor COMP_DRIVE_MOTOR = wpi::math::DCMotor::MyMotor();')]);
    expect(cfg.hardware[0].motor).toBe(DEFAULT_DRIVE_CONFIG.hardware[0].motor);
    expect(cfg.warnings).toEqual([expect.stringContaining('DCMotor::MyMotor()')]);
  });

  it('flags a kV far from what the motor needs', () => {
    const cfg = buildDriveConfig([extractDriveConfig(NEXT_YEAR_MODULE_H), extractDriveConfig(
      NEXT_YEAR_MODULE_CPP.replace('feedForward.kV = 0.9', 'feedForward.kV = 10.152'))]);
    expect(cfg.warnings).toEqual([expect.stringMatching(/^Practice bot drive kV is 10\.152/)]);
  });
});
