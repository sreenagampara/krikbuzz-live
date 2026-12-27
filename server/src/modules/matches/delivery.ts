import {
  BALLS_PER_OVER,
  BOWLER_WICKET_TYPES,
  type MatchSnapshot,
  type StoredBall,
  isLegalExtra,
} from './scoring.js';
import { getTeamRoster, type TeamRoster } from './rosters.js';

export type DeliveryDraft = Omit<StoredBall, 'matchId' | 'seq'>;

export type InningsLineupState = {
  striker: string;
  nonStriker: string;
  currentBowler: string;
  dismissed: Set<string>;
  nextBatterIndex: number;
  bowlerIndex: number;
};

const WICKET_TYPES = ['bowled', 'caught', 'lbw', 'stumped', 'hit_wicket', 'run_out'];

function pick<T>(items: T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)];
}

function randomInt(max: number, rng: () => number): number {
  return Math.floor(rng() * (max + 1));
}

function nextAvailableBatter(
  battingRoster: readonly string[],
  dismissed: Set<string>,
  currentlyIn: Set<string>,
  startIndex: number,
): { batter: string; nextIndex: number } | null {
  for (let i = startIndex; i < battingRoster.length; i += 1) {
    const candidate = battingRoster[i];
    if (!dismissed.has(candidate) && !currentlyIn.has(candidate)) {
      return { batter: candidate, nextIndex: i + 1 };
    }
  }
  for (let i = 0; i < battingRoster.length; i += 1) {
    const candidate = battingRoster[i];
    if (!dismissed.has(candidate) && !currentlyIn.has(candidate)) {
      return { batter: candidate, nextIndex: Math.max(startIndex, i + 1) };
    }
  }
  return null;
}

function shouldRotateStrikeForRuns(ball: Pick<StoredBall, 'extraType' | 'extraRuns' | 'runsOffBat'>): boolean {
  if (ball.extraType === 'bye' || ball.extraType === 'leg-bye') {
    return ball.extraRuns % 2 === 1;
  }
  if (ball.extraType === 'wide') {
    return Math.max(0, ball.extraRuns - 1) % 2 === 1;
  }
  return ball.runsOffBat % 2 === 1;
}

/**
 * Deterministically reconstructs striker, non-striker, dismissed batters, and current bowler
 * from the balls played so far in the current cycle & innings.
 */
export function deriveInningsLineupState(
  inningsBalls: StoredBall[],
  battingRoster: TeamRoster,
  bowlingRoster: TeamRoster,
): InningsLineupState {
  const players = battingRoster.players;
  const bowlers = bowlingRoster.bowlers;
  const rosterSet = new Set(players);

  let striker = players[0];
  let nonStriker = players[1] ?? players[0];
  let nextBatterIndex = Math.min(2, players.length);
  const dismissed = new Set<string>();
  let bowlerIndex = 0;
  let legalBalls = 0;

  const sorted = [...inningsBalls].sort((a, b) => a.seq - b.seq);
  for (const ball of sorted) {
    if (ball.isWicket) {
      const outName = ball.playerOut ?? ball.batter;
      if (rosterSet.has(outName)) {
        dismissed.add(outName);
        if (outName === nonStriker) {
          const replacement = nextAvailableBatter(
            players,
            dismissed,
            new Set([striker]),
            nextBatterIndex,
          );
          if (replacement) {
            nonStriker = replacement.batter;
            nextBatterIndex = replacement.nextIndex;
          }
        } else {
          const replacement = nextAvailableBatter(
            players,
            dismissed,
            new Set([nonStriker]),
            nextBatterIndex,
          );
          if (replacement) {
            striker = replacement.batter;
            nextBatterIndex = replacement.nextIndex;
          }
        }
      }
    }

    if (shouldRotateStrikeForRuns(ball)) {
      [striker, nonStriker] = [nonStriker, striker];
    }

    if (ball.isLegal) {
      legalBalls += 1;
      if (legalBalls % BALLS_PER_OVER === 0) {
        [striker, nonStriker] = [nonStriker, striker];
        bowlerIndex = (bowlerIndex + 1) % bowlers.length;
      }
    }
  }

  return {
    striker,
    nonStriker,
    currentBowler: bowlers[bowlerIndex],
    dismissed,
    nextBatterIndex,
    bowlerIndex,
  };
}

export function generateDelivery(
  snapshot: MatchSnapshot,
  teamA: string,
  teamB: string,
  rng: () => number = Math.random,
  currentInningsBalls: StoredBall[] = [],
): DeliveryDraft {
  const isFirstInnings = snapshot.currentInnings === 1;
  const battingRoster = getTeamRoster(
    isFirstInnings ? teamA : teamB,
    isFirstInnings ? 'A' : 'B',
  );
  const bowlingRoster = getTeamRoster(
    isFirstInnings ? teamB : teamA,
    isFirstInnings ? 'B' : 'A',
  );

  const lineup = deriveInningsLineupState(currentInningsBalls, battingRoster, bowlingRoster);
  const batter = lineup.striker;
  const bowler = lineup.currentBowler;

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
    if (wicketType === 'run_out') {
      playerOut = rng() < 0.5 ? lineup.striker : lineup.nonStriker;
    } else {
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
