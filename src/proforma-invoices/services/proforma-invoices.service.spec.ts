import { ProformaInvoicesService } from './proforma-invoices.service';

describe('ProformaInvoicesService Edit & Regenerate', () => {
  const createMocks = (piRecord: any, contractRecord?: any) => {
    const piModel = {
      findOne: jest.fn().mockResolvedValue(piRecord),
      findAndCountAll: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    } as any;
    const sequenceModel = {
      findOne: jest.fn().mockResolvedValue({
        prefix: 'PI',
        currentSequence: 1,
        update: jest.fn().mockResolvedValue(true),
      }),
      create: jest.fn(),
    } as any;
    const salesContractModel = {
      findByPk: jest.fn().mockResolvedValue(contractRecord),
      update: jest.fn(),
    } as any;
    const service = new ProformaInvoicesService(
      piModel,
      sequenceModel,
      salesContractModel,
    );
    return { service, piModel, salesContractModel };
  };

  it('update saves PI overrides without modifying contractValue, advanceAmount, or SalesContract', async () => {
    const mockPi: any = {
      id: 10,
      companyId: 1,
      salesContractId: 31,
      status: 'Issued',
      contractValue: 99440,
      totalAmount: 99440,
      advancePercentage: 30,
      advanceAmount: 29832,
      balancePercentage: 70,
      balanceAmount: 69608,
      destination: 'ROTTERDAM',
      goodsItems: [
        {
          id: 1,
          descriptionOfGoods: 'BROWN LINSEED',
          quantity: 176,
          rate: 565,
          amount: 99440,
        },
      ],
      metadata: {},
      salesContract: { id: 31, advancePercentage: 30 },
      update: jest.fn().mockResolvedValue(true),
    };

    const { service, salesContractModel } = createMocks(mockPi);

    await service.update(
      10,
      {
        consigneeDetails: { name: 'CUSTOM CONSIGNEE GMBH', address: 'HAMBURG' },
        notifyPartyDetails: { name: '', address: '' },
        truckNo: 'TRK-999',
        placeOfLoading: '',
        declaration: 'CUSTOM DECLARATION',
        // Attempt to tamper with Contract Value / Advance should be ignored
        totalAmount: 500,
        advancePercentage: 10,
        goodsItems: [
          {
            id: 1,
            marksAndNos: 'CUSTOM MARK',
            noAndKindOfPackages: '',
            descriptionOfGoods: 'CUSTOM LINSEED DESC',
            hsCode: '120400',
            quantity: 999,
            rate: 1,
            amount: 999,
          },
        ],
      },
      { companyId: 1, id: 7 },
    );

    expect(salesContractModel.update).not.toHaveBeenCalled();
    expect(mockPi.update).toHaveBeenCalledTimes(1);
    const saved = mockPi.update.mock.calls[0][0];
    expect(saved.contractValue).toBe(99440);
    expect(saved.totalAmount).toBe(99440);
    expect(saved.advancePercentage).toBe(30);
    expect(saved.advanceAmount).toBe(29832);
    expect(saved.goodsItems[0].descriptionOfGoods).toBe('CUSTOM LINSEED DESC');
    expect(saved.goodsItems[0].quantity).toBe(176);
    expect(saved.goodsItems[0].amount).toBe(99440);
    expect(saved.metadata.consigneeDetails).toEqual({
      name: 'CUSTOM CONSIGNEE GMBH',
      address: 'HAMBURG',
    });
    expect(saved.metadata.notifyPartyDetails).toEqual({ name: '', address: '' });
    expect(saved.metadata.truckNo).toBe('TRK-999');
    expect(saved.metadata.manualOverrides.consigneeDetails).toBe(true);
    expect(saved.metadata.manualOverrides.goodsItems).toBe(true);
  });

  it('regenerate refreshes non-overridden fields from SC while keeping manual override sections', async () => {
    const existingPi: any = {
      id: 10,
      companyId: 1,
      salesContractId: 31,
      piNumber: 'PI-EA.2752627',
      status: 'Issued',
      contractNumber: 'EA.2752627',
      destination: 'OLD PORT',
      declaration: 'MANUAL CUSTOM DECLARATION',
      remarks: 'OLD SC REMARK',
      goodsItems: [
        {
          id: 1,
          descriptionOfGoods: 'OLD ITEM',
          quantity: 100,
          rate: 500,
          amount: 50000,
        },
      ],
      metadata: {
        truckNo: 'MANUAL-TRUCK-1',
        consigneeDetails: { name: 'OVERRIDDEN BUYER', address: 'BERLIN' },
        manualOverrides: {
          consigneeDetails: true,
          truckNo: true,
          declaration: true,
          remarks: false,
          goodsItems: false,
        },
      },
      update: jest.fn().mockResolvedValue(true),
    };

    const latestContract: any = {
      id: 31,
      companyId: 1,
      contractNumber: 'EA.2752627',
      exportCommercialCode: '00150',
      contractDate: '2026-12-14',
      originCountry: 'INDIA',
      destinationCountry: 'NETHERLANDS',
      destinationLocationName: 'ROTTERDAM PORT',
      totalQuantity: 176,
      totalAmount: 99440,
      currencyCode: 'EUR',
      advancePercentage: 30,
      remarks: 'UPDATED SC REMARK',
      seller: { entityName: 'AGRICOM IMPEX' },
      buyer: { entityName: 'FRESH SC BUYER', address: 'AMSTERDAM' },
      paymentTerm: { name: '30% ADVANCE' },
      shipmentType: { name: 'CIF' },
      items: [
        {
          id: 1,
          product: { name: 'BROWN LINSEED', hsCode: '120400' },
          quantity: 176,
          unitPrice: 565,
          amount: 99440,
          quality: '97% CLEAN',
          origin: 'INDIA',
        },
      ],
      shipments: [],
    };

    const { service, piModel } = createMocks(existingPi, latestContract);
    piModel.findOne
      .mockResolvedValueOnce(existingPi) // findOne in regenerate()
      .mockResolvedValueOnce(existingPi) // piModel.findOne in syncOrCreateFromSalesContract()
      .mockResolvedValueOnce(null) // duplicate piNumber check in generateNextPiNumber()
      .mockResolvedValueOnce(existingPi); // final findOne(existing.id)

    await service.regenerate(10, { companyId: 1, id: 7 });

    expect(existingPi.update).toHaveBeenCalledTimes(1);
    const updatedPayload = existingPi.update.mock.calls[0][0];
    expect(updatedPayload.piNumber).toBe('PI-2752627');

    // Auto-generated / non-overridden fields refreshed from latest SC
    expect(updatedPayload.contractValue).toBe(99440);
    expect(updatedPayload.advanceAmount).toBe(29832);
    expect(updatedPayload.remarks).toBeNull();
    expect(updatedPayload.destination).toBe('ROTTERDAM PORT');
    expect(updatedPayload.goodsItems[0].descriptionOfGoods).toContain(
      'BROWN LINSEED',
    );
    expect(updatedPayload.goodsItems[0].descriptionOfGoods).not.toContain(
      '97% CLEAN',
    );

    // Manually overridden fields preserved
    expect(updatedPayload.declaration).toBe('MANUAL CUSTOM DECLARATION');
    expect(updatedPayload.metadata.consigneeDetails).toEqual({
      name: 'OVERRIDDEN BUYER',
      address: 'BERLIN',
    });
    expect(updatedPayload.metadata.truckNo).toBe('MANUAL-TRUCK-1');
  });

  it('keeps manual PI remarks on regenerate when remarks override is enabled', async () => {
    const existingPi: any = {
      id: 11,
      companyId: 1,
      salesContractId: 31,
      piNumber: 'PI-2752627',
      status: 'Issued',
      contractNumber: 'EA.2752627',
      remarks: 'CUSTOM PI REMARK',
      goodsItems: [],
      metadata: {
        manualOverrides: {
          remarks: true,
        },
      },
      update: jest.fn().mockResolvedValue(true),
    };

    const latestContract: any = {
      id: 31,
      companyId: 1,
      contractNumber: 'EA.2752627',
      totalQuantity: 100,
      totalAmount: 50000,
      currencyCode: 'USD',
      advancePercentage: 20,
      remarks:
        'IF BUYER CANCEL THE CONTRACT, THE MARKET PRICE DIFFERENCE WILL BE PAID BY BUYER TO SELLER ACCOUNT WITHIN 2 DAYS OF CANCELLATION OF THE CONTRACT',
      seller: { entityName: 'AGRICOM IMPEX' },
      buyer: { entityName: 'BUYER' },
      paymentTerm: { name: '20% ADVANCE' },
      shipmentType: { name: 'CIF' },
      items: [],
      shipments: [],
    };

    const { service, piModel } = createMocks(existingPi, latestContract);
    piModel.findOne
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi);

    await service.regenerate(11, { companyId: 1, id: 7 });

    expect(existingPi.update).toHaveBeenCalledTimes(1);
    const updatedPayload = existingPi.update.mock.calls[0][0];
    expect(updatedPayload.remarks).toBe('CUSTOM PI REMARK');
  });

  it('sets ABBCA7540G for AGRICOM IMPEX PRIVATE LIMITED and 0307027422 for AGRICOM IMPEX on PI sync', async () => {
    const existingPi: any = {
      id: 12,
      companyId: 1,
      salesContractId: 31,
      piNumber: 'PI-2752627',
      status: 'Draft',
      contractNumber: 'EA.2752627',
      exporterRef: 'I.E.C. NO.0307027422',
      iecNumber: '0307027422',
      sellerDetails: { name: 'AGRICOM IMPEX' },
      goodsItems: [],
      metadata: { manualOverrides: { exporterRef: true } },
      update: jest.fn().mockResolvedValue(true),
    };

    const latestContract: any = {
      id: 31,
      companyId: 1,
      contractNumber: 'EA.2752627',
      totalQuantity: 100,
      totalAmount: 50000,
      currencyCode: 'USD',
      advancePercentage: 20,
      seller: { entityName: 'AGRICOM IMPEX PRIVATE LIMITED' },
      buyer: { entityName: 'BUYER' },
      paymentTerm: { name: '20% ADVANCE' },
      shipmentType: { name: 'CIF' },
      items: [],
      shipments: [],
    };

    const { service, piModel } = createMocks(existingPi, latestContract);
    piModel.findOne
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi);

    await service.regenerate(12, { companyId: 1, id: 7 });

    expect(existingPi.update).toHaveBeenCalledTimes(1);
    const updatedPayload = existingPi.update.mock.calls[0][0];
    expect(updatedPayload.exporterRef).toBe('I.E.C. NO.ABBCA7540G');
    expect(updatedPayload.iecNumber).toBe('ABBCA7540G');
  });

  it('computes bag count in noAndKindOfPackages for MT packing and omits quality from descriptionOfGoods', async () => {
    const existingPi: any = {
      id: 13,
      companyId: 1,
      salesContractId: 33,
      piNumber: 'PI-2512627',
      status: 'Draft',
      contractNumber: 'VA.2512627',
      goodsItems: [],
      metadata: {},
      update: jest.fn().mockResolvedValue(true),
    };

    const latestContract: any = {
      id: 33,
      companyId: 1,
      contractNumber: 'VA.2512627',
      originCountry: 'Kazakhstan',
      originTransportMode: 'road',
      totalQuantity: 88,
      totalAmount: 61600,
      currencyCode: 'USD',
      advancePercentage: 20,
      seller: { entityName: 'AGRICOM IMPEX' },
      buyer: { entityName: 'BUYER' },
      paymentTerm: { name: '20% ADVANCE' },
      shipmentType: { name: 'CIF' },
      items: [
        {
          id: 1,
          product: { name: 'GOLDEN LINSEED', hsCode: '' },
          bagType: { name: 'BIG BAG' },
          packingType: { name: '1.1 MT' },
          quantity: 88,
          unitPrice: 700,
          amount: 61600,
          quality:
            '97% CLEAN, 9 % MOISTURE, 3% FM , 5% OIL SEED ADMIXTURE , NO PESTICIDE REPORT',
          origin: 'Kazakhstan',
        },
      ],
      shipments: [],
    };

    const { service, piModel } = createMocks(existingPi, latestContract);
    piModel.findOne
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi)
      .mockResolvedValueOnce(existingPi);

    await service.regenerate(13, { companyId: 1, id: 7 });

    const updatedPayload = existingPi.update.mock.calls[0][0];
    expect(updatedPayload.goodsItems[0].noAndKindOfPackages).toBe(
      '80 BAGS\nPACKING:\nBIG BAG\nOF 1.1 MT EACH',
    );
    expect(updatedPayload.goodsItems[0].descriptionOfGoods).toBe(
      'GOLDEN LINSEED KAZAKHSTAN ORIGIN',
    );
    expect(updatedPayload.goodsItems[0].quality).toBe('');
  });

  it('findAll, findOne, and regenerate resolve Sales Contract Business Ref No. (REF-XXXXXX) from BusinessTransaction', async () => {
    const rowWithLegacyCodeRef: any = {
      id: 21,
      companyId: 1,
      salesContractId: 55,
      piNumber: 'PI-2752627',
      contractNumber: 'EA.2752627',
      businessRef: '00150',
      salesContract: {
        id: 55,
        contractNumber: 'EA.2752627',
        exportCommercialCode: '00150',
        advancePercentage: 25,
        seller: { id: 1, entityName: 'AGRICOM IMPEX' },
        businessTransaction: { id: 26, businessReference: 'REF-000026' },
      },
      setDataValue: jest.fn(function (this: any, k: string, v: any) {
        this[k] = v;
      }),
    };

    const { service, piModel, salesContractModel } = createMocks(rowWithLegacyCodeRef);
    salesContractModel.findAll = jest.fn().mockResolvedValue([{ id: 55 }]);
    piModel.findAndCountAll.mockResolvedValue({
      rows: [rowWithLegacyCodeRef],
      count: 1,
    });

    const listRes: any = await service.findAll(
      {
        page: 1,
        limit: 20,
        search: 'REF-000026',
        sortBy: 'businessReference',
        sortOrder: 'ASC',
      },
      { companyId: 1 },
    );

    expect(salesContractModel.findAll).toHaveBeenCalled();
    expect(piModel.findAndCountAll).toHaveBeenCalledWith(
      expect.objectContaining({
        order: expect.arrayContaining([
          [
            expect.objectContaining({ as: 'salesContract' }),
            expect.objectContaining({ as: 'businessTransaction' }),
            'businessReference',
            'ASC',
          ],
        ]),
      }),
    );
    expect(listRes.data[0].businessReference).toBe('REF-000026');
    expect(listRes.data[0].businessRef).toBe('REF-000026');
    expect(rowWithLegacyCodeRef.setDataValue).toHaveBeenCalledWith(
      'businessReference',
      'REF-000026',
    );

    const oneRes: any = await service.findOne(21, { companyId: 1 });
    expect(oneRes.businessReference).toBe('REF-000026');
  });
});
