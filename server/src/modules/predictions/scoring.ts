export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'] as const;

export type PredictionBucket = (typeof PREDICTION_BUCKETS)[number];

export function getRunsBucket(runs: number): PredictionBucket {
  if (runs <= 5) {
    return '0-5';
  }
  if (runs <= 10) {
    return '6-10';
  }
  return '11+';
}

export function calculatePredictionPoints(selected: PredictionBucket, actual: PredictionBucket): number {
  const selectedIndex = PREDICTION_BUCKETS.indexOf(selected);
  const actualIndex = PREDICTION_BUCKETS.indexOf(actual);
  if (selectedIndex === actualIndex) {
    return 10;
  }
  if (Math.abs(selectedIndex - actualIndex) === 1) {
    return 3;
  }
  return 0;
}
