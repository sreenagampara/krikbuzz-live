import type { Types } from 'mongoose';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { PredictionModel } from '../../models/Prediction.js';
import { UserModel } from '../../models/User.js';
import { MatchNotFoundError, getMatchSnapshot } from '../matches/matchService.js';
import { withMatchLock } from '../matches/matchLock.js';
import { BALLS_PER_OVER, calculateOverRuns, type MatchSnapshot, type StoredBall } from '../matches/scoring.js';
import { calculatePredictionPoints, getRunsBucket, PREDICTION_BUCKETS, type PredictionBucket } from './scoring.js';

export class PredictionConflictError extends Error {
  status = 409;

  constructor(message: string) {
    super(message);
  }
}

export type PredictionEvent =
  | { type: 'prediction:opened'; cycle: number; innings: number; over: number }
  | { type: 'prediction:locked'; cycle: number; innings: number; over: number }
  | {
      type: 'prediction:result';
      cycle: number;
      innings: number;
      over: number;
      overRuns: number;
      actualBucket: PredictionBucket;
      scoredAt: string;
    }
  | { type: 'prediction:cancelled'; cycle: number; innings: number; over: number; reason: 'innings_ended' }
  | { type: 'leaderboard:updated' };

export type PredictedOver = {
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number;
  status: 'submitted';
};

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

export async function hasPredictions(matchId: string): Promise<boolean> {
  return Boolean(await PredictionModel.exists({ matchId }));
}

export async function getPredictionOpenOver(_matchId: string, snapshot: MatchSnapshot): Promise<number | null> {
  return snapshot.predictionOpenOver;
}

export async function getOpenedEvent(matchId: string, snapshot: MatchSnapshot): Promise<PredictionEvent | null> {
  const over = await getPredictionOpenOver(matchId, snapshot);
  if (over === null) {
    return null;
  }
  return {
    type: 'prediction:opened',
    cycle: snapshot.cycle,
    innings: snapshot.currentInnings,
    over,
  };
}

export async function getMyPrediction(
  matchId: string,
  userId: string,
): Promise<PredictedOver | null> {
  const { snapshot } = await getMatchSnapshot(matchId);
  if (snapshot.predictionOpenOver === null) {
    return null;
  }
  const existing = await PredictionModel.findOne({
    matchId,
    userId,
    cycle: snapshot.cycle,
    innings: snapshot.currentInnings,
    over: snapshot.predictionOpenOver,
  }).lean();
  if (!existing) {
    return null;
  }
  return {
    matchId: existing.matchId,
    cycle: existing.cycle,
    innings: existing.innings,
    over: existing.over,
    bucket: existing.bucket as PredictionBucket,
    points: existing.points,
    status: existing.status as 'submitted',
  };
}

export async function submitPrediction(
  matchId: string,
  userId: string,
  bucket: PredictionBucket,
): Promise<PredictedOver> {
  return withMatchLock(matchId, async () => {
    const { snapshot } = await getMatchSnapshot(matchId);
    const over = snapshot.predictionOpenOver;
    if (over === null) {
      throw new PredictionConflictError('No over is open for predictions');
    }

    const cycle = snapshot.cycle;
    const innings = snapshot.currentInnings;

    const started = await BallModel.exists({ matchId, cycle, innings, over });
    if (started) {
      throw new PredictionConflictError('Predictions for this over are locked');
    }

    try {
      await PredictionModel.create({
        matchId,
        userId,
        cycle,
        innings,
        over,
        bucket,
        points: 0,
        status: 'submitted',
        actualBucket: null,
        scoredAt: null,
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new PredictionConflictError('Prediction already submitted');
      }
      throw error;
    }

    return { matchId, cycle, innings, over, bucket, points: 0, status: 'submitted' };
  });
}

async function scoreOver(
  matchId: string,
  cycle: number,
  innings: number,
  over: number,
  overBalls: StoredBall[],
): Promise<PredictionEvent | null> {
  const pending = await PredictionModel.find({ matchId, cycle, innings, over, status: 'submitted' });
  if (pending.length === 0) {
    return null;
  }

  const overRuns = calculateOverRuns(overBalls);
  const actualBucket = getRunsBucket(overRuns);
  const scoredAt = new Date();
  let scoredCount = 0;

  for (const prediction of pending) {
    const points = calculatePredictionPoints(prediction.bucket as PredictionBucket, actualBucket);
    const result = await PredictionModel.updateOne(
      { _id: prediction._id, status: 'submitted' },
      { $set: { points, status: 'scored', actualBucket, scoredAt } },
    );
    if (result.modifiedCount > 0) {
      scoredCount += 1;
    }
  }

  if (scoredCount === 0) {
    return null;
  }

  return {
    type: 'prediction:result',
    cycle,
    innings,
    over,
    overRuns,
    actualBucket,
    scoredAt: scoredAt.toISOString(),
  };
}

async function cancelInningsPredictions(
  matchId: string,
  cycle: number,
  innings: number,
): Promise<{ overs: number[]; cancelled: number }> {
  const pending = await PredictionModel.find({ matchId, cycle, innings, status: 'submitted' });
  const cancelledOvers = new Set<number>();
  let cancelled = 0;

  for (const prediction of pending) {
    const result = await PredictionModel.updateOne(
      { _id: prediction._id, status: 'submitted' },
      { $set: { status: 'cancelled', points: 0, actualBucket: null, scoredAt: null } },
    );
    if (result.modifiedCount > 0) {
      cancelled += 1;
      cancelledOvers.add(prediction.over);
    }
  }

  const overs = [...cancelledOvers].sort((a, b) => a - b);
  return { overs, cancelled };
}

export async function processDeliveryCommit(
  matchId: string,
  balls: StoredBall[],
  previousSnapshot: MatchSnapshot,
  snapshot: MatchSnapshot,
  ball: { cycle: number; innings: number; over: number },
): Promise<PredictionEvent[]> {
  if (!(await hasPredictions(matchId))) {
    return [];
  }

  const events: PredictionEvent[] = [];
  const overBalls = balls.filter(
    (item) => item.cycle === ball.cycle && item.innings === ball.innings && item.over === ball.over,
  );

  const inningsEnded =
    previousSnapshot.cycle !== snapshot.cycle || previousSnapshot.currentInnings !== snapshot.currentInnings;

  if (overBalls.length === 1 && !inningsEnded) {
    events.push({
      type: 'prediction:locked',
      cycle: ball.cycle,
      innings: ball.innings,
      over: ball.over,
    });
    const opened = await getOpenedEvent(matchId, snapshot);
    if (opened) {
      events.push(opened);
    }
  }

  if (overBalls.filter((item) => item.isLegal).length === BALLS_PER_OVER) {
    const result = await scoreOver(matchId, ball.cycle, ball.innings, ball.over, overBalls);
    if (result) {
      events.push(result);
      events.push({ type: 'leaderboard:updated' });
    }
  }

  if (inningsEnded) {
    const cancelled = await cancelInningsPredictions(
      matchId,
      previousSnapshot.cycle,
      previousSnapshot.currentInnings,
    );
    for (const cancelledOver of cancelled.overs) {
      events.push({
        type: 'prediction:cancelled',
        cycle: previousSnapshot.cycle,
        innings: previousSnapshot.currentInnings,
        over: cancelledOver,
        reason: 'innings_ended',
      });
    }
    const opened = await getOpenedEvent(matchId, snapshot);
    if (opened) {
      events.push(opened);
    }
  }

  return events;
}

export async function reconcilePredictions(
  matchId: string,
  balls: StoredBall[],
  snapshot: MatchSnapshot,
): Promise<void> {
  const pending = await PredictionModel.find({ matchId, status: 'submitted' });
  if (pending.length === 0) {
    return;
  }

  const overBallsByKey = new Map<string, StoredBall[]>();
  for (const ball of [...balls].sort((a, b) => a.seq - b.seq)) {
    const key = `${ball.cycle}:${ball.innings}:${ball.over}`;
    const list = overBallsByKey.get(key) ?? [];
    list.push(ball);
    overBallsByKey.set(key, list);
  }

  const openOver = await getPredictionOpenOver(matchId, snapshot);
  for (const prediction of pending) {
    const key = `${prediction.cycle}:${prediction.innings}:${prediction.over}`;
    const isOpenOver =
      prediction.cycle === snapshot.cycle &&
      prediction.innings === snapshot.currentInnings &&
      prediction.over === openOver;
    const overBalls = overBallsByKey.get(key);

    if (overBalls && overBalls.filter((ball) => ball.isLegal).length === BALLS_PER_OVER) {
      const overRuns = calculateOverRuns(overBalls);
      const actualBucket = getRunsBucket(overRuns);
      const points = calculatePredictionPoints(prediction.bucket as PredictionBucket, actualBucket);
      await PredictionModel.updateOne(
        { _id: prediction._id, status: 'submitted' },
        { $set: { points, status: 'scored', actualBucket, scoredAt: new Date() } },
      );
    } else if (!isOpenOver || overBalls) {
      await PredictionModel.updateOne(
        { _id: prediction._id, status: 'submitted' },
        { $set: { status: 'cancelled', points: 0, actualBucket: null, scoredAt: null } },
      );
    }
  }
}

export async function getLeaderboard(
  matchId: string,
): Promise<{ userId: string; name: string; points: number }[]> {
  const exists = await MatchModel.exists({ matchId });
  if (!exists) {
    throw new MatchNotFoundError();
  }

  const rows = await PredictionModel.aggregate<{ _id: Types.ObjectId; points: number }>([
    { $match: { matchId, status: 'scored' } },
    { $group: { _id: '$userId', points: { $sum: '$points' } } },
  ]);

  const users = await UserModel.find({ _id: { $in: rows.map((row) => row._id) } })
    .select('name')
    .lean();
  const names = new Map(users.map((user) => [String(user._id), user.name]));

  return rows
    .map((row) => ({
      userId: String(row._id),
      name: names.get(String(row._id)) ?? 'Unknown fan',
      points: row.points,
    }))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
}

export const PREDICTION_BUCKET_VALUES = PREDICTION_BUCKETS;
