/// <reference types="jest" />

import {
  doesContractNumberMatchSellerConfig,
  getAutoContractConfig,
} from './contract-number.util';

describe('getAutoContractConfig', () => {
  it.each([
    'AGRICOM IMPEX PRIVATE LIMITED',
    'Agricom Impex Pvt. Ltd.',
  ])('recognizes the Pvt Ltd seller name variant: %s', (sellerName) => {
    expect(getAutoContractConfig(sellerName)).toEqual({
      sellerCode: 'AGPL',
      initialSequence: 1501,
      includeBuyerInitial: false,
    });
  });

  it('resolves seller config by linkedCompanyId when provided', () => {
    expect(getAutoContractConfig('ANY NAME', 1)).toEqual({
      sellerCode: 'AGPL',
      initialSequence: 1501,
      includeBuyerInitial: false,
    });
    expect(getAutoContractConfig('ANY NAME', 2)).toEqual({
      sellerCode: 'A',
      initialSequence: 1,
      includeBuyerInitial: true,
    });
    expect(getAutoContractConfig('AGRICOM IMPEX RUS LLC', 7)).toBeUndefined();
  });
});

describe('doesContractNumberMatchSellerConfig', () => {
  it('distinguishes AGRICOM IMPEX (FA) from AGRICOM IMPEX PVT LTD (AGPL)', () => {
    const agplConfig = getAutoContractConfig('AGRICOM IMPEX PVT LTD', 1)!;
    const impexConfig = getAutoContractConfig('AGRICOM IMPEX', 2)!;

    expect(
      doesContractNumberMatchSellerConfig('FA.1912627', agplConfig, '2026-2027'),
    ).toBe(false);
    expect(
      doesContractNumberMatchSellerConfig('AGPL.15012627', agplConfig, '2026-2027'),
    ).toBe(true);
    expect(
      doesContractNumberMatchSellerConfig('FA.1912627', impexConfig, '2026-2027'),
    ).toBe(true);
  });
});
