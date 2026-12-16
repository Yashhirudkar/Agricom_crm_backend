import {
  buildPackagesText,
  calculateBagCount,
  getBagWeightKg,
} from './bag-weight.util';

describe('bag-weight.util', () => {
  it('resolves KG, MT, and GM packing sizes accurately', () => {
    expect(getBagWeightKg({ packingType: { name: '25 KG' } })).toBe(25);
    expect(getBagWeightKg({ packingType: { name: '1 MT' } })).toBe(1000);
    expect(getBagWeightKg({ packingType: { name: '1.1 MT' } })).toBe(1100);
    expect(
      getBagWeightKg({ bagSpecification: { packingType: { name: '50 KGS' } } }),
    ).toBe(50);
    expect(getBagWeightKg({ packingType: { name: '500 GM' } })).toBe(0.5);
    expect(getBagWeightKg({ packingType: { name: 'BULK' } })).toBe(0);
    expect(getBagWeightKg({ packingType: { name: 'BIG BAG' } })).toBe(0);
  });

  it('calculates bag counts from MT quantity for 1.1 MT and 25 KG packing', () => {
    expect(calculateBagCount(22, { packingType: { name: '1.1 MT' } })).toBe(20);
    expect(calculateBagCount(88, { packingType: { name: '1.1 MT' } })).toBe(80);
    expect(calculateBagCount(84, { packingType: { name: '25 KG' } })).toBe(
      3360,
    );
    expect(calculateBagCount(22, { packingType: { name: 'BULK' } })).toBe(0);
  });

  it('formats package text with bag count when available', () => {
    expect(
      buildPackagesText({
        totalBags: 20,
        bagTypeName: 'BIG BAG',
        packingTypeName: '1.1 MT',
      }),
    ).toBe('20 BAGS\nPACKING:\nBIG BAG\nOF 1.1 MT EACH');

    expect(
      buildPackagesText({
        totalBags: 0,
        bagTypeName: 'BULK',
        packingTypeName: 'BULK',
      }),
    ).toBe('IN BULK');
  });
});
