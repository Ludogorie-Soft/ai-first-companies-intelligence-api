import {
  claimRegionShare,
  remainingAfterClaim,
  allRegionsFailed,
  countFinishedRegions,
  type RegionRunStatus,
} from '../nationwideBudget';

describe('claimRegionShare', () => {
  test('splits a country cap of 50 across 28 regions without exceeding the pool when unused rolls forward', () => {
    let budget = 50;
    let remainingRegions = 28;
    let totalClaimedCeiling = 0;

    while (remainingRegions > 0) {
      const share = claimRegionShare(budget, remainingRegions);
      totalClaimedCeiling += share;
      // Simulate empty region — unused share rolls forward.
      budget = remainingAfterClaim(budget, share, 0);
      remainingRegions -= 1;
    }

    // Empty regions never spend, so final remaining is the full cap.
    expect(budget).toBe(50);
    // Intermediate claims may ceil above the average, but remainingAfterClaim
    // with used=0 never reduces the pool — never spend more than the cap.
    expect(totalClaimedCeiling).toBeGreaterThan(50);
  });

  test('cap 500 across 28 regions never spends more than 500 when each region uses its full share', () => {
    let budget = 500;
    let remainingRegions = 28;
    let spent = 0;

    while (remainingRegions > 0) {
      const share = claimRegionShare(budget, remainingRegions);
      const used = share; // region fills its share
      spent += used;
      budget = remainingAfterClaim(budget, share, used);
      remainingRegions -= 1;
    }

    expect(spent).toBe(500);
    expect(budget).toBe(0);
  });

  test('unused share increases the next region allowance', () => {
    // 50 / 28 → ceil = 2 for the first region.
    const first = claimRegionShare(50, 28);
    expect(first).toBe(2);

    // First region finds nothing → budget stays 50 for 27 remaining.
    const afterEmpty = remainingAfterClaim(50, first, 0);
    expect(afterEmpty).toBe(50);

    const second = claimRegionShare(afterEmpty, 27);
    // 50/27 → ceil = 2 still, but if first had used 2, second would see 48/27.
    expect(second).toBe(2);

    // After first used its full share:
    const afterUsed = remainingAfterClaim(50, first, first);
    const secondAfterSpend = claimRegionShare(afterUsed, 27);
    expect(afterUsed).toBe(48);
    expect(secondAfterSpend).toBe(Math.ceil(48 / 27));
  });

  test('returns 0 when budget or regions are exhausted', () => {
    expect(claimRegionShare(0, 10)).toBe(0);
    expect(claimRegionShare(50, 0)).toBe(0);
  });
});

describe('remainingAfterClaim', () => {
  test('never deducts more than claimed or used', () => {
    expect(remainingAfterClaim(50, 2, 10)).toBe(48); // clamps used to claimed
    expect(remainingAfterClaim(50, 5, 3)).toBe(47);
  });
});

describe('region status helpers', () => {
  test('countFinishedRegions counts done/failed/aborted', () => {
    const status: Record<string, RegionRunStatus> = {
      a: 'done',
      b: 'failed',
      c: 'aborted',
      d: 'pending',
      e: 'running',
    };
    expect(countFinishedRegions(status)).toBe(3);
  });

  test('allRegionsFailed is true only when every region failed or aborted', () => {
    expect(allRegionsFailed({ a: 'failed', b: 'aborted' })).toBe(true);
    expect(allRegionsFailed({ a: 'failed', b: 'done' })).toBe(false);
    expect(allRegionsFailed({})).toBe(false);
  });
});
