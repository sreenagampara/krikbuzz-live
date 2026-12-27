import type { DeliveryDraft } from './delivery.js';

export function normalDraft(runsOffBat = 1): DeliveryDraft {
  return {
    cycle: 1,
    innings: 1,
    over: 1,
    deliveryInOver: 1,
    legalBallNumber: 1,
    batter: 'India Batter 1',
    bowler: 'Australia Bowler 1',
    runsOffBat,
    extraType: null,
    extraRuns: 0,
    totalRuns: runsOffBat,
    isLegal: true,
    isWicket: false,
    wicketType: null,
    playerOut: null,
    isBoundary: runsOffBat === 4 || runsOffBat === 6,
    countsAsBowlerWicket: false,
  };
}
