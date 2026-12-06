import { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import type { CommandFunction } from '../types/command';
import type { DriveWaypoint } from '../parser/driveToPoseParser';
import type { ExpressionPoseMap } from '../parser/expressionPoseResolver';
import { extractWaypoints } from '../parser/driveToPoseParser';
import { TimelineView } from './TimelineView';
import { FieldView } from './FieldView';
import type { DriveConfig } from '../sim/driveConfig';
import { DEFAULT_DRIVE_CONFIG } from '../sim/driveConfig';
import {
  DEFAULT_BATTERY_VOLTAGE, DEFAULT_OTHER_LOAD, DEFAULT_MASS,
} from '../sim/driveSim';

// ─── Simulation settings ──────────────────────────────────────────────────────

/** Things the simulation needs that aren't in the robot code. */
export interface SimSettings {
  batteryVoltage: number;
  otherLoad: number;
  mass: number;
  /** Name of the robot whose hardware to use ("Comp", "Practice"). */
  robot: string;
}

const SIM_SETTINGS_KEY = 'simSettings';
const DEFAULT_SIM_SETTINGS: SimSettings = {
  batteryVoltage: DEFAULT_BATTERY_VOLTAGE,
  otherLoad: DEFAULT_OTHER_LOAD,
  mass: DEFAULT_MASS,
  robot: 'Comp',
};

function loadSimSettings(): SimSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SIM_SETTINGS_KEY) ?? '{}');
    return { ...DEFAULT_SIM_SETTINGS, ...stored };
  } catch {
    return DEFAULT_SIM_SETTINGS;
  }
}

function NumberSetting({ label, unit, title, value, min, max, step, onChange }: {
  label: string; unit: string; title: string; value: number;
  min: number; max: number; step: number; onChange: (v: number) => void;
}) {
  return (
    <label className="sim-setting" title={title}>
      {label}
      <input
        type="number" value={value} min={min} max={max} step={step}
        onChange={e => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) onChange(v); }}
      />
      {unit}
    </label>
  );
}

// ─── Combined header ──────────────────────────────────────────────────────────

interface HeaderProps {
  command: CommandFunction;
  hasWaypoints: boolean;
  redAlliance: boolean;
  setRedAlliance: (v: boolean) => void;
  showPosTolerance: boolean;
  setShowPosTolerance: (v: boolean) => void;
  showRotTolerance: boolean;
  setShowRotTolerance: (v: boolean) => void;
  showSpeed: boolean;
  setShowSpeed: (v: boolean) => void;
  simulatePaths: boolean;
  setSimulatePaths: (v: boolean) => void;
  driveConfig: DriveConfig;
  simSettings: SimSettings;
  setSimSettings: (s: SimSettings) => void;
}

function ViewerHeader({
  command, hasWaypoints,
  redAlliance, setRedAlliance,
  showPosTolerance, setShowPosTolerance,
  showRotTolerance, setShowRotTolerance,
  showSpeed, setShowSpeed,
  simulatePaths, setSimulatePaths,
  driveConfig,
  simSettings, setSimSettings,
}: HeaderProps) {
  const set = (patch: Partial<SimSettings>) => setSimSettings({ ...simSettings, ...patch });
  const simTitle = [
    'Curve paths using a simulation of the drive-to-pose controller.',
    driveConfig.foundNames.length > 0
      ? `Read from project: ${driveConfig.foundNames.join(', ')}`
      : 'No drivebase constants found in the project: using defaults.',
    ...driveConfig.warnings.map(w => `⚠ ${w}`),
  ].join('\n');
  return (
    <div className="viewer-header">
      {/* Command name */}
      <div className="vh-title">
        <span className="timeline-cmd-name">{command.name}</span>
        {command.fullName !== command.name && (
          <span className="timeline-cmd-full">{command.fullName}</span>
        )}
      </div>

      {/* Field controls — only when field view is visible */}
      {hasWaypoints && (
        <>
          <div className="vh-divider" />
          <div className="vh-field-controls">
            <label className="toggle-label">
              <input type="checkbox" checked={showPosTolerance} onChange={e => setShowPosTolerance(e.target.checked)} />
              Pos Tol
            </label>
            <label className="toggle-label">
              <input type="checkbox" checked={showRotTolerance} onChange={e => setShowRotTolerance(e.target.checked)} />
              Rot Tol
            </label>
            <label className="toggle-label">
              <input type="checkbox" checked={showSpeed} onChange={e => setShowSpeed(e.target.checked)} />
              Speed
            </label>
            <label className="toggle-label" title={simTitle}>
              <input type="checkbox" checked={simulatePaths} onChange={e => setSimulatePaths(e.target.checked)} />
              Sim Paths
              {driveConfig.warnings.length > 0 && <span className="sim-warning">⚠</span>}
            </label>
            {simulatePaths && (
              <>
                {driveConfig.hardware.length > 1 && (
                  <label className="sim-setting" title="Which robot's swerve hardware to simulate">
                    <select value={simSettings.robot} onChange={e => set({ robot: e.target.value })}>
                      {driveConfig.hardware.map(h => <option key={h.name} value={h.name}>{h.name} bot</option>)}
                    </select>
                  </label>
                )}
                <NumberSetting
                  label="Battery" unit="V" value={simSettings.batteryVoltage} min={10} max={13.5} step={0.1}
                  title="Battery voltage at rest. It sags as the drive and other mechanisms draw current."
                  onChange={v => set({ batteryVoltage: v })}
                />
                <NumberSetting
                  label="Other load" unit="A" value={simSettings.otherLoad} min={0} max={300} step={10}
                  title="Current drawn by everything except the drive (shooter, intake…), which sags the battery. Assumed constant for the whole routine, so use a typical average."
                  onChange={v => set({ otherLoad: v })}
                />
                <NumberSetting
                  label="Mass" unit="kg" value={simSettings.mass} min={20} max={80} step={1}
                  title="Robot mass including bumpers and battery."
                  onChange={v => set({ mass: v })}
                />
              </>
            )}
            <div className="alliance-toggle">
              <button className={`alliance-btn ${!redAlliance ? 'active-blue' : ''}`} onClick={() => setRedAlliance(false)}>Blue</button>
              <button className={`alliance-btn ${redAlliance  ? 'active-red'  : ''}`} onClick={() => setRedAlliance(true)}>Red</button>
            </div>
          </div>
        </>
      )}

    </div>
  );
}

// ─── Viewer ───────────────────────────────────────────────────────────────────

interface Props {
  command: CommandFunction | null;
  expressionPoseMap?: ExpressionPoseMap;
  driveCommandNames?: string[];
  driveConfig?: DriveConfig;
}

export function Viewer({ command, expressionPoseMap, driveCommandNames, driveConfig = DEFAULT_DRIVE_CONFIG }: Props) {
  const [hoveredWaypointIndex, setHoveredWaypointIndex] = useState<number | null>(null);
  const [fieldHeight, setFieldHeight] = useState(() => Math.round(window.innerHeight / 2));
  const fieldHeightRef = useRef(fieldHeight);
  useEffect(() => { fieldHeightRef.current = fieldHeight; }, [fieldHeight]);

  // Lifted from FieldView
  const [redAlliance,   setRedAlliance  ] = useState(false);
  const [showPosTolerance, setShowPosTolerance] = useState(true);
  const [showRotTolerance,  setShowRotTolerance ] = useState(true);
  const [showSpeed,  setShowSpeed ] = useState(false);
  const [simulatePaths, setSimulatePaths] = useState(true);
  const [simSettings, setSimSettingsState] = useState<SimSettings>(loadSimSettings);
  const setSimSettings = useCallback((s: SimSettings) => {
    setSimSettingsState(s);
    try { localStorage.setItem(SIM_SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
  }, []);

  // Lifted from TimelineView
  const [zoom, setZoom] = useState(1.0);

  const waypoints: DriveWaypoint[] = useMemo(
    () => command ? extractWaypoints(command.node, expressionPoseMap, driveCommandNames) : [],
    [command, expressionPoseMap, driveCommandNames],
  );

  const hasWaypoints = waypoints.length > 0;

  const startVerticalResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = fieldHeightRef.current;
    document.body.style.cursor     = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const maxH = Math.round(window.innerHeight * 0.75);
      setFieldHeight(Math.max(150, Math.min(maxH, startH + ev.clientY - startY)));
    };
    const onUp = () => {
      document.body.style.cursor     = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup',   onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup',   onUp);
  }, []);

  if (!command) {
    return (
      <div className="viewer viewer-empty">
        <img src={`${import.meta.env.BASE_URL}Logo.Grey.png`} alt="" className="viewer-empty-logo" />
      </div>
    );
  }

  const header = (
    <ViewerHeader
      command={command}
      hasWaypoints={hasWaypoints}
      redAlliance={redAlliance} setRedAlliance={setRedAlliance}
      showPosTolerance={showPosTolerance} setShowPosTolerance={setShowPosTolerance}
      showRotTolerance={showRotTolerance} setShowRotTolerance={setShowRotTolerance}
      showSpeed={showSpeed} setShowSpeed={setShowSpeed}
      simulatePaths={simulatePaths} setSimulatePaths={setSimulatePaths}
      driveConfig={driveConfig}
      simSettings={simSettings} setSimSettings={setSimSettings}
    />
  );

  if (!hasWaypoints) {
    return (
      <div className="viewer">
        {header}
        <TimelineView command={command} zoom={zoom} setZoom={setZoom} />
      </div>
    );
  }

  return (
    <div className="viewer viewer-split">
      {header}
      <div className="viewer-field-pane" style={{ height: fieldHeight }}>
        <FieldView
          key={command.fullName}
          command={command}
          waypoints={waypoints}
          hoveredIndex={hoveredWaypointIndex}
          onHoverIndex={setHoveredWaypointIndex}
          redAlliance={redAlliance}
          showPosTolerance={showPosTolerance}
          showRotTolerance={showRotTolerance}
          showSpeed={showSpeed}
          simulatePaths={simulatePaths}
          driveConfig={driveConfig}
          simSettings={simSettings}
        />
      </div>
      <div className="resize-handle-h" onMouseDown={startVerticalResize} />
      <div className="viewer-timeline-pane">
        <TimelineView
          command={command}
          zoom={zoom}
          setZoom={setZoom}
          waypoints={waypoints}
          hoveredWaypointIndex={hoveredWaypointIndex}
          onHoverWaypointIndex={setHoveredWaypointIndex}
        />
      </div>
    </div>
  );
}
