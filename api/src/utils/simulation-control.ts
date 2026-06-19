import * as fs from 'fs';
import * as path from 'path';

export interface SimulationControlState {
  paused: boolean;
  active: boolean;
  updatedAt: string;
  reason: string;
  actorLogin?: string;
}

export const SIMULATION_LOGIN_PREFIX = 'sim-';
export const SIMULATION_CONTROL_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'logs',
  'simulation-control.json',
);

export function isSimulationControlEnabled(): boolean {
  return process.env.NODE_ENV !== 'production';
}

export function isSimulationLogin(login: string | null | undefined): boolean {
  return Boolean(login?.startsWith(SIMULATION_LOGIN_PREFIX));
}

export function writeSimulationControlState(
  paused: boolean,
  reason: string,
  actorLogin?: string,
  active?: boolean,
): void {
  if (!isSimulationControlEnabled()) {
    return;
  }

  const previous = readSimulationControlState();
  const state: SimulationControlState = {
    paused,
    active: active ?? previous.active,
    reason,
    actorLogin,
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(path.dirname(SIMULATION_CONTROL_PATH), { recursive: true });
  fs.writeFileSync(SIMULATION_CONTROL_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

export function readSimulationControlState(): SimulationControlState {
  try {
    const raw = fs.readFileSync(SIMULATION_CONTROL_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SimulationControlState>;
    return {
      paused: Boolean(parsed.paused),
      active: Boolean(parsed.active),
      reason: parsed.reason ?? 'unknown',
      actorLogin: parsed.actorLogin,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
    };
  } catch {
    return {
      paused: false,
      active: false,
      reason: 'default',
      updatedAt: new Date(0).toISOString(),
    };
  }
}
