/**
 * DC motor specs, matching WPILib's `DCMotor` factories (all at 12 V nominal).
 * Keyed by the factory name, as written in robot code: `DCMotor::KrakenX60FOC()`.
 */
export interface MotorSpec {
  stallTorque: number;  // N·m
  stallCurrent: number; // A
  freeCurrent: number;  // A
  freeSpeedRpm: number;
}

export const MOTORS: Record<string, MotorSpec> = {
  KrakenX60:    { stallTorque: 7.09, stallCurrent: 366, freeCurrent: 2,   freeSpeedRpm: 6000 },
  KrakenX60FOC: { stallTorque: 9.37, stallCurrent: 483, freeCurrent: 2,   freeSpeedRpm: 5800 },
  Falcon500:    { stallTorque: 4.69, stallCurrent: 257, freeCurrent: 1.5, freeSpeedRpm: 6380 },
  Falcon500FOC: { stallTorque: 5.84, stallCurrent: 304, freeCurrent: 1.5, freeSpeedRpm: 6080 },
  NEO:          { stallTorque: 2.6,  stallCurrent: 105, freeCurrent: 1.8, freeSpeedRpm: 5676 },
  NeoVortex:    { stallTorque: 3.6,  stallCurrent: 211, freeCurrent: 3.6, freeSpeedRpm: 6784 },
  CIM:          { stallTorque: 2.42, stallCurrent: 133, freeCurrent: 2.7, freeSpeedRpm: 5310 },
  MiniCIM:      { stallTorque: 1.41, stallCurrent: 89,  freeCurrent: 3,   freeSpeedRpm: 5840 },
};

export const NOMINAL_VOLTAGE = 12;

/** Resistance (Ω), torque constant (N·m/A) and back-EMF constant (V per rad/s). */
export function motorConstants(m: MotorSpec): { R: number; kT: number; kE: number } {
  const R = NOMINAL_VOLTAGE / m.stallCurrent;
  const freeSpeed = m.freeSpeedRpm * 2 * Math.PI / 60;
  return {
    R,
    kT: m.stallTorque / m.stallCurrent,
    kE: (NOMINAL_VOLTAGE - R * m.freeCurrent) / freeSpeed,
  };
}
