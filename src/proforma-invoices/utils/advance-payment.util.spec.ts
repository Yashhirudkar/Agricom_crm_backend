import {
  calculateAdvanceAmounts,
  parseAdvancePaymentTerm,
} from './advance-payment.util';

describe('advance-payment.util', () => {
  describe('parseAdvancePaymentTerm', () => {
    it('extracts percentage dynamically from advance payment terms', () => {
      expect(parseAdvancePaymentTerm('10% ADVANCE & 90% TT')).toEqual({
        isAdvance: true,
        advancePercentage: 10,
      });
      expect(parseAdvancePaymentTerm('25% ADVANCE')).toEqual({
        isAdvance: true,
        advancePercentage: 25,
      });
      expect(
        parseAdvancePaymentTerm(
          '30% ADVANCE AND 70% TT ON SCANNED COPIES OF DOCUMENTS',
        ),
      ).toEqual({
        isAdvance: true,
        advancePercentage: 30,
      });
      expect(parseAdvancePaymentTerm('100% ADVANCE PAYMENT')).toEqual({
        isAdvance: true,
        advancePercentage: 100,
      });
    });

    it('returns 0% advance for non-advance and explicit zero-advance terms', () => {
      expect(parseAdvancePaymentTerm('100% PAYMENT ON UNLOADING')).toEqual({
        isAdvance: false,
        advancePercentage: 0,
      });
      expect(parseAdvancePaymentTerm('No Advance Payment')).toEqual({
        isAdvance: false,
        advancePercentage: 0,
      });
      expect(parseAdvancePaymentTerm('')).toEqual({
        isAdvance: false,
        advancePercentage: 0,
      });
    });
  });

  describe('calculateAdvanceAmounts', () => {
    it('calculates contractValue, advance %, advanceAmount, balance %, balanceAmount for 30% on 65,940', () => {
      expect(calculateAdvanceAmounts(65940, 30)).toEqual({
        contractValue: 65940,
        totalAmount: 65940,
        advancePercentage: 30,
        advanceAmount: 19782,
        balancePercentage: 70,
        balanceAmount: 46158,
      });
    });

    it('calculates breakdown for 25%, 100%, and 0% (no advance)', () => {
      expect(calculateAdvanceAmounts(65940, 25)).toEqual({
        contractValue: 65940,
        totalAmount: 65940,
        advancePercentage: 25,
        advanceAmount: 16485,
        balancePercentage: 75,
        balanceAmount: 49455,
      });
      expect(calculateAdvanceAmounts(65940, 100)).toEqual({
        contractValue: 65940,
        totalAmount: 65940,
        advancePercentage: 100,
        advanceAmount: 65940,
        balancePercentage: 0,
        balanceAmount: 0,
      });
      expect(calculateAdvanceAmounts(65940, 0)).toEqual({
        contractValue: 65940,
        totalAmount: 65940,
        advancePercentage: 0,
        advanceAmount: 0,
        balancePercentage: 100,
        balanceAmount: 65940,
      });
    });
  });
});
