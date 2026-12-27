import { BallModel, type BallDocument } from '../../models/Ball.js';
import { MatchModel, type MatchDocument } from '../../models/Match.js';
import {
  processDeliveryCommit,
  reconcilePredictions,
  type PredictionEvent,
} from '../predictions/predictionService.js';
import type { DeliveryDraft } from './delivery.js';
import { withMatchLock } from './matchLock.js';
import { deriveMatchSnapshot, type MatchSnapshot, type StoredBall } from './scoring.js';

export const DEMO_MATCH_ID = 'demo';
export const DEMO_TEAM_A = 'India';
export const DEMO_TEAM_B = 'Australia';

export class MatchNotFoundError extends Error {
  status = 404;

  constructor() {
    super('Match not found');
  }
}

export async function seedDemoMatch(): Promise<MatchDocument> {
  const existing = await MatchModel.findOne({ matchId: DEMO_MATCH_ID });
  if (existing) {
    return existing;
  }
  return MatchModel.create({
    matchId: DEMO_MATCH_ID,
    teamA: DEMO_TEAM_A,
    teamB: DEMO_TEAM_B,
    status: 'scheduled',
    currentInnings: 1,
    cycle: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    runRate: 0,
    lastSeq: 0,
    simulatorRunning: false,
  });
}

export async function listMatches(): Promise<MatchDocument[]> {
  return MatchModel.find({}).sort({ matchId: 1 });
}

export async function getMatch(matchId: string): Promise<MatchDocument> {
  const match = await MatchModel.findOne({ matchId });
  if (!match) {
    throw new MatchNotFoundError();
  }
  return match;
}

export async function getBallsAfter(matchId: string, since: number, limit?: number): Promise<BallDocument[]> {
  const match = await MatchModel.findOne({ matchId });
  if (!match) {
    throw new MatchNotFoundError();
  }
  let query = BallModel.find({ matchId, seq: { $gt: since } }).sort({ seq: 1 });
  if (limit !== undefined) {
    query = query.limit(limit);
  }
  return query;
}

export async function getBallsSince(matchId: string, since: number): Promise<BallDocument[]> {
  return getBallsAfter(matchId, since);
}

export async function getMatchSnapshot(matchId: string): Promise<{ match: MatchDocument; snapshot: MatchSnapshot }> {
  const match = await getMatch(matchId);
  const balls = await BallModel.find({ matchId }).sort({ seq: 1 }).lean();
  const snapshot = deriveMatchSnapshot(balls as StoredBall[], {
    lastSeq: match.lastSeq,
    status: match.status,
    simulatorRunning: match.simulatorRunning,
  });
  return { match, snapshot };
}

export async function commitDelivery(
  matchId: string,
  draft: DeliveryDraft,
): Promise<{ ball: BallDocument; snapshot: MatchSnapshot; predictionEvents: PredictionEvent[] }> {
  return withMatchLock(matchId, async () => {
    const allocated = await MatchModel.findOneAndUpdate(
      { matchId },
      { $inc: { lastSeq: 1 } },
      { returnDocument: 'after' },
    );
    if (!allocated) {
      throw new MatchNotFoundError();
    }

    const seq = allocated.lastSeq;
    const ballsBefore = await BallModel.find({ matchId }).sort({ seq: 1 }).lean();
    const previousSnapshot = deriveMatchSnapshot(ballsBefore as StoredBall[], {
      lastSeq: seq - 1,
      status: allocated.status,
      simulatorRunning: allocated.simulatorRunning,
    });
    const ball = await BallModel.create({ matchId, seq, ...draft });
    const balls = [...ballsBefore, ball.toObject()];
    const snapshot = deriveMatchSnapshot(balls as StoredBall[], {
      lastSeq: seq,
      status: allocated.status,
      simulatorRunning: allocated.simulatorRunning,
    });

    await MatchModel.updateOne(
      { matchId },
      {
        $set: {
          cycle: snapshot.cycle,
          currentInnings: snapshot.currentInnings,
          runs: snapshot.runs,
          wickets: snapshot.wickets,
          legalBalls: snapshot.legalBalls,
          runRate: snapshot.runRate,
          status: snapshot.status,
          lastSeq: Math.max(allocated.lastSeq, snapshot.lastSeq),
        },
      },
    );

    const predictionEvents = await processDeliveryCommit(matchId, balls as StoredBall[], previousSnapshot, snapshot, ball);

    return { ball, snapshot, predictionEvents };
  });
}

export async function setSimulatorRunning(matchId: string, running: boolean): Promise<void> {
  await MatchModel.updateOne({ matchId }, { $set: { simulatorRunning: running } });
}

export async function reconstructMatch(matchId: string): Promise<MatchSnapshot> {
  return withMatchLock(matchId, async () => {
    const match = await getMatch(matchId);
    const balls = await BallModel.find({ matchId }).sort({ seq: 1 }).lean();
    const snapshot = deriveMatchSnapshot(balls as StoredBall[], {
      lastSeq: match.lastSeq,
      status: match.status,
      simulatorRunning: false,
    });

    await MatchModel.updateOne(
      { matchId },
      {
        $set: {
          cycle: snapshot.cycle,
          currentInnings: snapshot.currentInnings,
          runs: snapshot.runs,
          wickets: snapshot.wickets,
          legalBalls: snapshot.legalBalls,
          runRate: snapshot.runRate,
          status: snapshot.status,
          lastSeq: snapshot.lastSeq,
          simulatorRunning: false,
        },
      },
    );

    await reconcilePredictions(matchId, balls as StoredBall[], snapshot);

    return snapshot;
  });
}

export function toBallResponse(ball: BallDocument) {
  return {
    seq: ball.seq,
    cycle: ball.cycle,
    innings: ball.innings,
    over: ball.over,
    deliveryInOver: ball.deliveryInOver,
    legalBallNumber: ball.legalBallNumber,
    batter: ball.batter,
    bowler: ball.bowler,
    runsOffBat: ball.runsOffBat,
    extraType: ball.extraType,
    extraRuns: ball.extraRuns,
    totalRuns: ball.totalRuns,
    isLegal: ball.isLegal,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    playerOut: ball.playerOut,
    isBoundary: ball.isBoundary,
    countsAsBowlerWicket: ball.countsAsBowlerWicket,
    commentary: ball.commentary,
    commentaryStatus: ball.commentaryStatus,
    createdAt: ball.createdAt,
  };
}

export function toMatchResponse(match: MatchDocument, snapshot: MatchSnapshot) {
  return {
    id: match.matchId,
    teamA: match.teamA,
    teamB: match.teamB,
    status: snapshot.status,
    cycle: snapshot.cycle,
    currentInnings: snapshot.currentInnings,
    runs: snapshot.runs,
    wickets: snapshot.wickets,
    legalBalls: snapshot.legalBalls,
    overs: snapshot.overs,
    runRate: snapshot.runRate,
    lastSeq: snapshot.lastSeq,
    predictionOpenOver: snapshot.predictionOpenOver,
    simulatorRunning: snapshot.simulatorRunning,
  };
}
