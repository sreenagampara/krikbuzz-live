import {
  BALLS_PER_OVER,
  BOWLER_WICKET_TYPES,
  type MatchSnapshot,
  type StoredBall,
  isLegalExtra,
} from './scoring.js';

export type DeliveryDraft = Omit<StoredBall, 'matchId' | 'seq'>;

const WICKET_TYPES = ['bowled', 'caught', 'lbw', 'stumped', 'hit_wicket', 'run_out'];

function pick<T>(items: T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)];
}

function randomInt(max: number, rng: () => number): number {
  return Math.floor(rng() * (max + 1));
}

export function generateDelivery(
  snapshot: MatchSnapshot,
  teamA: string,
  teamB: string,
  rng: () => number = Math.random,
): DeliveryDraft {
  const battingTeam = snapshot.currentInnings === 1 ? teamA : teamB;
  const bowlingTeam = snapshot.currentInnings === 1 ? teamB : teamA;
  const batter = `${battingTeam} Batter ${randomInt(6, rng) + 1}`;
  const bowler = `${bowlingTeam} Bowler ${randomInt(5, rng) + 1}`;

  let runsOffBat = 0;
  let extraType: string | null = null;
  let extraRuns = 0;
  let isWicket = false;
  let wicketType: string | null = null;
  let playerOut: string | null = null;

  const roll = rng();
  if (roll < 0.04) {
    isWicket = true;
    wicketType = pick(WICKET_TYPES, rng);
    if (wicketType !== 'run_out') {
      playerOut = batter;
    }
  } else if (roll < 0.10) {
    extraType = 'wide';
    extraRuns = 1;
  } else if (roll < 0.14) {
    extraType = 'no-ball';
    extraRuns = 1;
    runsOffBat = pick([0, 1, 2, 4, 6], rng);
  } else if (roll < 0.18) {
    extraType = pick(['bye', 'leg-bye'], rng);
    extraRuns = randomInt(2, rng) + 1;
  } else {
    runsOffBat = pick([0, 0, 1, 1, 2, 3, 4, 4, 6], rng);
  }

  const isLegal = isLegalExtra(extraType);
  const totalRuns = runsOffBat + extraRuns;
  const isBoundary = runsOffBat === 4 || runsOffBat === 6;
  const countsAsBowlerWicket = isWicket && wicketType !== null && BOWLER_WICKET_TYPES.has(wicketType);

  return {
    cycle: snapshot.cycle,
    innings: snapshot.currentInnings,
    over: Math.floor(snapshot.legalBalls / BALLS_PER_OVER) + 1,
    deliveryInOver: snapshot.deliveryInOver + 1,
    legalBallNumber: isLegal ? snapshot.legalBalls + 1 : null,
    batter,
    bowler,
    runsOffBat,
    extraType,
    extraRuns,
    totalRuns,
    isLegal,
    isWicket,
    wicketType,
    playerOut,
    isBoundary,
    countsAsBowlerWicket,
  };
}
