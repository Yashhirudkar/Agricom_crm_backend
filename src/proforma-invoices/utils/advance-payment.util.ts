export interface AdvancePaymentParseResult {
  isAdvance: boolean;
  advancePercentage: number;
}

export interface AdvanceAmountsResult {
  contractValue: number;
  totalAmount: number;
  advancePercentage: number;
  advanceAmount: number;
  balancePercentage: number;
  balanceAmount: number;
}

/**
 * Parses a payment term label to determine whether it includes an advance
 * payment and extracts the advance percentage (0-100).
 *
 * Examples:
 * - "100% Advance Payment" => { isAdvance: true, advancePercentage: 100 }
 * - "30% Advance & 70% TT" => { isAdvance: true, advancePercentage: 30 }
 * - "100% Payment on Unloading" => { isAdvance: false, advancePercentage: 0 }
 * - "Cash Against Documents" => { isAdvance: false, advancePercentage: 0 }
 */
export function parseAdvancePaymentTerm(
  paymentTermName?: string | null,
): AdvancePaymentParseResult {
  const raw = String(paymentTermName || '').trim();
  if (!raw) {
    return { isAdvance: false, advancePercentage: 0 };
  }

  const lower = raw.toLowerCase();
  const hasAdvanceKeyword = /\badv(?:ance)?\b/i.test(lower);
  if (!hasAdvanceKeyword) {
    return { isAdvance: false, advancePercentage: 0 };
  }

  // Match patterns like "30% Advance", "30 % adv", "Advance 30%", "100% Advance Payment"
  const beforeMatch = lower.match(/(\d+(?:\.\d+)?)\s*%\s*(?:[a-z\s]*\b)?adv(?:ance)?\b/i);
  const afterMatch = lower.match(/\badv(?:ance)?\b[^0-9%]*(\d+(?:\.\d+)?)\s*%/i);
  const pctStr = beforeMatch?.[1] ?? afterMatch?.[1];

  if (pctStr != null) {
    const pct = Number(pctStr);
    if (!Number.isFinite(pct) || pct <= 0) {
      return { isAdvance: false, advancePercentage: 0 };
    }
    return {
      isAdvance: true,
      advancePercentage: Math.min(100, Math.round(pct * 100) / 100),
    };
  }

  // If term explicitly mentions "no advance" or "zero advance", reject
  if (/\b(?:no|zero|without)\s+adv(?:ance)?\b/i.test(lower)) {
    return { isAdvance: false, advancePercentage: 0 };
  }

  // Fallback when term says "Advance Payment" without an explicit number
  return { isAdvance: true, advancePercentage: 100 };
}

export function calculateAdvanceAmounts(
  totalAmountInput: number,
  advancePercentageInput: number,
): AdvanceAmountsResult {
  const totalAmount = Math.round((Number(totalAmountInput) || 0) * 100) / 100;
  const advancePercentage = Math.max(
    0,
    Math.min(100, Math.round((Number(advancePercentageInput) || 0) * 100) / 100),
  );
  const advanceAmount =
    Math.round(((totalAmount * advancePercentage) / 100) * 100) / 100;
  const balancePercentage =
    Math.round(Math.max(0, 100 - advancePercentage) * 100) / 100;
  const balanceAmount =
    Math.round(Math.max(0, totalAmount - advanceAmount) * 100) / 100;

  return {
    contractValue: totalAmount,
    totalAmount,
    advancePercentage,
    advanceAmount,
    balancePercentage,
    balanceAmount,
  };
}
