import { resolveSellerExporterRef } from './seller-exporter-ref.util';

describe('resolveSellerExporterRef', () => {
  it('maps AGRICOM IMPEX to 0307027422', () => {
    expect(resolveSellerExporterRef('AGRICOM IMPEX')).toEqual({
      iecNumber: '0307027422',
      exporterRef: 'I.E.C. NO.0307027422',
    });
    expect(resolveSellerExporterRef('  Agricom Impex  ')).toEqual({
      iecNumber: '0307027422',
      exporterRef: 'I.E.C. NO.0307027422',
    });
  });

  it('maps AGRICOM IMPEX PVT LTD and AGRICOM IMPEX PRIVATE LIMITED to ABBCA7540G', () => {
    expect(resolveSellerExporterRef('AGRICOM IMPEX PRIVATE LIMITED')).toEqual({
      iecNumber: 'ABBCA7540G',
      exporterRef: 'I.E.C. NO.ABBCA7540G',
    });
    expect(resolveSellerExporterRef('AGRICOM IMPEX PVT LTD')).toEqual({
      iecNumber: 'ABBCA7540G',
      exporterRef: 'I.E.C. NO.ABBCA7540G',
    });
    expect(resolveSellerExporterRef('Agricom Impex Pvt. Ltd.')).toEqual({
      iecNumber: 'ABBCA7540G',
      exporterRef: 'I.E.C. NO.ABBCA7540G',
    });
  });

  it('ignores other seller companies', () => {
    expect(resolveSellerExporterRef('AGRICOM IMPEX RUS LLC')).toBeNull();
    expect(resolveSellerExporterRef('AGRICOM TRADING LLC')).toBeNull();
    expect(resolveSellerExporterRef('')).toBeNull();
    expect(resolveSellerExporterRef(null)).toBeNull();
  });
});
