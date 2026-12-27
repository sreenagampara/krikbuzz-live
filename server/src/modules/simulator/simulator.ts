import { activeViewerCount, broadcastBall, broadcastMatchEvent } from '../../websocket/registry.js';
import { BallModel } from '../../models/Ball.js';
import { enqueueBallCommentary } from '../ai/commentary.js';
import { generateDelivery } from '../matches/delivery.js';
import type { StoredBall } from '../matches/scoring.js';
import { getOpenedEvent, hasPredictions } from '../predictions/predictionService.js';
import {
  commitDelivery,
  getMatchSnapshot,
  reconstructMatch,
  setSimulatorRunning,
  toBallResponse,
} from '../matches/matchService.js';

export const DELIVERY_INTERVAL_MS = 3000;
export const GRACE_PERIOD_MS = 60000;

type SimulatorState = {
  timer?: NodeJS.Timeout;
  stopped?: boolean;
};

const simulators = new Map<string, SimulatorState>();
const graceTimers = new Map<string, NodeJS.Timeout>();
const busyTicks = new Set<string>();
const lastOpenedKey = new Map<string, string>();

function openedKey(event: { cycle: number; innings: number; over: number }): string {
  return `${event.cycle}:${event.innings}:${event.over}`;
}

export function isSimulatorRunning(matchId: string): boolean {
  return simulators.has(matchId);
}

export function hasPendingGracePeriod(matchId: string): boolean {
  return graceTimers.has(matchId);
}

export function cancelGracePeriod(matchId: string): void {
  const timer = graceTimers.get(matchId);
  if (timer) {
    clearTimeout(timer);
    graceTimers.delete(matchId);
  }
}

function scheduleGracePeriod(matchId: string, graceMs: number): void {
  cancelGracePeriod(matchId);
  const timer = setTimeout(() => {
    graceTimers.delete(matchId);
    if (activeViewerCount(matchId) === 0 && simulators.has(matchId)) {
      void stopSimulator(matchId);
    }
  }, graceMs);
  graceTimers.set(matchId, timer);
}

export async function startSimulator(
  matchId: string,
  intervalMs = DELIVERY_INTERVAL_MS,
  graceMs = GRACE_PERIOD_MS,
): Promise<boolean> {
  if (simulators.has(matchId)) {
    return false;
  }

  const state: SimulatorState = {};
  simulators.set(matchId, state);

  try {
    const { snapshot } = await getMatchSnapshot(matchId);
    if (simulators.get(matchId) !== state) {
      return false;
    }
    await setSimulatorRunning(matchId, true);
    if (simulators.get(matchId) !== state) {
      return false;
    }
    const opened = await getOpenedEvent(matchId, snapshot);
    if (
      opened &&
      opened.type === 'prediction:opened' &&
      (await hasPredictions(matchId)) &&
      simulators.get(matchId) === state
    ) {
      const key = openedKey(opened);
      if (activeViewerCount(matchId) > 0 && lastOpenedKey.get(matchId) !== key) {
        lastOpenedKey.set(matchId, key);
        broadcastMatchEvent(matchId, opened);
      }
    }
    state.timer = setInterval(() => {
      void tick(matchId, state);
    }, intervalMs);
    if (activeViewerCount(matchId) === 0) {
      scheduleGracePeriod(matchId, graceMs);
    } else {
      cancelGracePeriod(matchId);
    }
    return true;
  } catch (error) {
    if (simulators.get(matchId) === state) {
      simulators.delete(matchId);
    }
    throw error;
  }
}

export async function stopSimulator(matchId: string): Promise<boolean> {
  cancelGracePeriod(matchId);
  const state = simulators.get(matchId);
  if (!state) {
    return false;
  }
  state.stopped = true;
  simulators.delete(matchId);
  if (state.timer) {
    clearInterval(state.timer);
  }
  await setSimulatorRunning(matchId, false);
  return true;
}

export async function handleViewerConnected(matchId: string, intervalMs = DELIVERY_INTERVAL_MS): Promise<void> {
  cancelGracePeriod(matchId);
  if (!simulators.has(matchId)) {
    await startSimulator(matchId, intervalMs);
  }
}

export function handleViewerDisconnected(matchId: string, graceMs = GRACE_PERIOD_MS): void {
  if (activeViewerCount(matchId) === 0 && simulators.has(matchId)) {
    scheduleGracePeriod(matchId, graceMs);
  }
}

export function shutdownSimulators(): void {
  for (const timer of graceTimers.values()) {
    clearTimeout(timer);
  }
  graceTimers.clear();
  for (const state of simulators.values()) {
    state.stopped = true;
    if (state.timer) {
      clearInterval(state.timer);
    }
  }
  simulators.clear();
  busyTicks.clear();
  lastOpenedKey.clear();
}

async function tick(matchId: string, state: SimulatorState): Promise<void> {
  if (state.stopped || !simulators.has(matchId) || busyTicks.has(matchId)) {
    return;
  }
  busyTicks.add(matchId);

  try {
    const { match, snapshot } = await getMatchSnapshot(matchId);
    if (state.stopped || simulators.get(matchId) !== state) {
      return;
    }
    const currentInningsBalls = await BallModel.find({
      matchId,
      cycle: snapshot.cycle,
      innings: snapshot.currentInnings,
    })
      .sort({ seq: 1 })
      .lean();
    if (state.stopped || simulators.get(matchId) !== state) {
      return;
    }
    const draft = generateDelivery(
      snapshot,
      match.teamA,
      match.teamB,
      Math.random,
      currentInningsBalls as StoredBall[],
    );
    const { ball, predictionEvents } = await commitDelivery(matchId, draft);
    if (state.stopped || simulators.get(matchId) !== state) {
      return;
    }
    broadcastBall(matchId, { type: 'ball', seq: ball.seq, ball: toBallResponse(ball) });
    enqueueBallCommentary(ball);
    for (const event of predictionEvents) {
      if (event.type === 'prediction:opened') {
        lastOpenedKey.set(matchId, openedKey(event));
      }
      broadcastMatchEvent(matchId, event);
    }
  } catch (error) {
    if (!state.stopped) {
      await stopSimulator(matchId);
      await reconstructMatch(matchId);
      console.error(`Simulator paused for ${matchId}:`, error instanceof Error ? error.message : error);
    }
  } finally {
    busyTicks.delete(matchId);
  }
}
