/**
 * Resolves single-bag weight in kilograms from a Sales Contract item,
 * supporting KG, MT/TON, and GM packing labels as well as explicit spec weights.
 */
export function getBagWeightKg(item: any): number {
  const specificationWeight = Number(
    item?.bagSpecification?.size ??
      item?.bagSpecification?.capacityKg ??
      item?.bagSpecification?.weightKg,
  );
  if (Number.isFinite(specificationWeight) && specificationWeight > 0) {
    return specificationWeight;
  }

  const candidates = [
    item?.packingType?.name,
    item?.bagSpecification?.packingType?.name,
    typeof item?.packingType === 'string' ? item.packingType : '',
    item?.packingTypeName,
  ];

  for (const candidate of candidates) {
    const text = String(candidate || '').trim();
    if (!text) continue;

    const mtMatch = text.match(
      /(\d+(?:[.,]\d+)?)\s*(?:MT|MTS|METRIC\s*TONS?|TONNES?|TONS?)\b/i,
    );
    if (mtMatch) {
      const tons = Number(mtMatch[1].replace(',', '.'));
      if (Number.isFinite(tons) && tons > 0) {
        return tons * 1000;
      }
    }

    const kgMatch = text.match(
      /(\d+(?:[.,]\d+)?)\s*(?:KG|KGS|KILOGRAMS?)\b/i,
    );
    if (kgMatch) {
      const weight = Number(kgMatch[1].replace(',', '.'));
      if (Number.isFinite(weight) && weight > 0) {
        return weight;
      }
    }

    const gmMatch = text.match(
      /(\d+(?:[.,]\d+)?)\s*(?:GM|GMS|GRAMS?)\b/i,
    );
    if (gmMatch) {
      const grams = Number(gmMatch[1].replace(',', '.'));
      if (Number.isFinite(grams) && grams > 0) {
        return grams / 1000;
      }
    }
  }

  return 0;
}

/**
 * Calculates total bag count from MT quantity and item/bag weight (in KG).
 */
export function calculateBagCount(
  quantityMt: number | string | null | undefined,
  itemOrBagWeightKg: any,
): number {
  const qty = Number(quantityMt || 0);
  if (!Number.isFinite(qty) || qty <= 0) return 0;

  const bagSizeKg =
    typeof itemOrBagWeightKg === 'number'
      ? itemOrBagWeightKg
      : getBagWeightKg(itemOrBagWeightKg);

  if (!Number.isFinite(bagSizeKg) || bagSizeKg <= 0) return 0;
  return Math.round((qty * 1000) / bagSizeKg);
}

/**
 * Builds standardized No. & Kind of Pkgs text for Export Invoices,
 * Packing Lists, and Proforma Invoices.
 */
export function buildPackagesText(params: {
  totalBags?: number;
  bagTypeName?: string | null;
  packingTypeName?: string | null;
  emptyFallback?: string;
}): string {
  const totalBags = Number(params.totalBags || 0);
  const packUpper = String(params.packingTypeName || '')
    .trim()
    .toUpperCase();
  const bagUpper = String(params.bagTypeName || '')
    .trim()
    .toUpperCase();

  if (totalBags <= 0 && packUpper === 'BULK') {
    return 'IN BULK';
  }

  if (totalBags <= 0 && !bagUpper && !packUpper && params.emptyFallback) {
    return params.emptyFallback;
  }

  const lines: string[] =
    totalBags > 0 ? [`${totalBags} BAGS`, 'PACKING:'] : ['PACKING:'];
  if (bagUpper) {
    lines.push(bagUpper);
  }
  if (packUpper) {
    lines.push(packUpper === 'BULK' ? 'IN BULK' : `OF ${packUpper} EACH`);
  }

  return lines.join('\n');
}
