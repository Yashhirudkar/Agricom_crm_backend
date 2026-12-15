export interface SellerExporterRefInfo {
  iecNumber: string;
  exporterRef: string;
}

const SELLER_EXPORTER_REF_MAP: Record<string, SellerExporterRefInfo> = {
  'AGRICOM IMPEX': {
    iecNumber: '0307027422',
    exporterRef: 'I.E.C. NO.0307027422',
  },
  'AGRICOM IMPEX PVT LTD': {
    iecNumber: 'ABBCA7540G',
    exporterRef: 'I.E.C. NO.ABBCA7540G',
  },
};

export function normalizeMappedSellerName(sellerName?: string | null): string {
  if (!sellerName) return '';
  const normalized = String(sellerName)
    .trim()
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ');
  if (normalized === 'AGRICOM IMPEX PRIVATE LIMITED') {
    return 'AGRICOM IMPEX PVT LTD';
  }
  return normalized;
}

/**
 * Resolves company-specific IEC Number and Exporter Ref strictly from the
 * selected Seller name for the two supported Indian Agricom entities.
 * Returns null for all other seller companies (e.g. AGRICOM IMPEX RUS LLC, AGRICOM TRADING LLC).
 */
export function resolveSellerExporterRef(
  sellerName?: string | null,
): SellerExporterRefInfo | null {
  const canonical = normalizeMappedSellerName(sellerName);
  if (!canonical) return null;
  return SELLER_EXPORTER_REF_MAP[canonical] || null;
}
