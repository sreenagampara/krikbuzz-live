import { describe, expect, it } from 'vitest';
import { calculatePredictionPoints, getRunsBucket, PREDICTION_BUCKETS } from './scoring.js';

describe('prediction buckets and points', () => {
  it('maps over runs to the documented buckets including boundary values', () => {
    expect(getRunsBucket(0)).toBe('0-5');
    expect(getRunsBucket(5)).toBe('0-5');
    expect(getRunsBucket(6)).toBe('6-10');
    expect(getRunsBucket(10)).toBe('6-10');
    expect(getRunsBucket(11)).toBe('11+');
    expect(getRunsBucket(30)).toBe('11+');
  });

  it('awards 10 for exact, 3 for adjacent, and 0 for non-adjacent buckets', () => {
    expect(calculatePredictionPoints('0-5', '0-5')).toBe(10);
    expect(calculatePredictionPoints('6-10', '6-10')).toBe(10);
    expect(calculatePredictionPoints('11+', '11+')).toBe(10);

    expect(calculatePredictionPoints('0-5', '6-10')).toBe(3);
    expect(calculatePredictionPoints('6-10', '0-5')).toBe(3);
    expect(calculatePredictionPoints('6-10', '11+')).toBe(3);
    expect(calculatePredictionPoints('11+', '6-10')).toBe(3);

    expect(calculatePredictionPoints('0-5', '11+')).toBe(0);
    expect(calculatePredictionPoints('11+', '0-5')).toBe(0);
  });

  it('uses exactly the three allowed bucket values', () => {
    expect(PREDICTION_BUCKETS).toEqual(['0-5', '6-10', '11+']);
  });
});
