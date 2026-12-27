import type { BallItem, MatchSnapshot } from '../services/api.js';

export type BallKind = 'wicket' | 'six' | 'four' | 'extra' | 'dot' | 'run';

export const EXAMPLE_ASK_QUESTIONS = [
  'What is the current team score?',
  'Who is the top scorer?',
  'Compare the team runs in innings 1 and innings 2.',
  'Who scored the most boundaries?',
] as const;

export function getBallKind(ball: Pick<BallItem, 'isWicket' | 'isBoundary' | 'runsOffBat' | 'extraType' | 'totalRuns'>): BallKind {
  if (ball.isWicket) {
    return 'wicket';
  }
  if (ball.isBoundary && ball.runsOffBat >= 6) {
    return 'six';
  }
  if (ball.isBoundary && ball.runsOffBat >= 4) {
    return 'four';
  }
  if (ball.extraType) {
    return 'extra';
  }
  if (ball.totalRuns === 0) {
    return 'dot';
  }
  return 'run';
}

export function getBallChipLabel(ball: Pick<BallItem, 'isWicket' | 'extraType' | 'totalRuns'>): string {
  if (ball.isWicket) {
    return 'W';
  }
  if (ball.extraType === 'wide') {
    return `${ball.totalRuns}wd`;
  }
  if (ball.extraType === 'no-ball') {
    return `${ball.totalRuns}nb`;
  }
  if (ball.extraType === 'bye') {
    return `${ball.totalRuns}b`;
  }
  if (ball.extraType === 'leg-bye') {
    return `${ball.totalRuns}lb`;
  }
  return String(ball.totalRuns);
}

export function formatChatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function getMatchStatusLabel(snapshot: MatchSnapshot | null): 'LIVE' | 'PAUSED' | 'COMPLETED' | 'SCHEDULED' {
  if (!snapshot) {
    return 'SCHEDULED';
  }
  if (snapshot.status === 'completed') {
    return 'COMPLETED';
  }
  if (snapshot.status === 'scheduled') {
    return 'SCHEDULED';
  }
  return snapshot.simulatorRunning ? 'LIVE' : 'PAUSED';
}
