import { ForbiddenException, BadRequestException } from '@nestjs/common';
import { InvoiceLockService } from './invoice-lock.service';
import { ExportInvoicesService } from './export-invoices.service';
import { PackingListsService } from '../../packing-lists/services/packing-lists.service';
import { ShipmentService } from '../../sales-contracts/shipment.service';
import { LogisticsService } from '../../logistics/services/logistics.service';

describe('P0 Wagon Flow Fixes (Invoice Lock Cascade, Audit Log, Mapping, Cancelled, Mode, Validation)', () => {
  describe('InvoiceLockService & Audit Logging', () => {
    it('blocks non-cancelled invoices, ignores Cancelled invoices, and logs INVOICE_LOCK_VIOLATION', async () => {
      const mockAudit = { writeLog: jest.fn().mockResolvedValue(undefined) };
      const mockInvoiceModel: any = {
        findAll: jest.fn().mockResolvedValue([
          {
            id: 901,
            companyId: 1,
            invoiceNumber: 'EXP-001-00901',
            shipmentId: 44,
            status: 'Issued',
            metadata: { shipmentIds: [44, 45] },
          },
        ]),
        findByPk: jest.fn(),
      };
      const mockGroupModel: any = { findAll: jest.fn().mockResolvedValue([]) };
      const mockGroupItemModel: any = { findAll: jest.fn().mockResolvedValue([]) };

      const lockService = new InvoiceLockService(
        mockInvoiceModel,
        mockGroupModel,
        mockGroupItemModel,
        mockAudit as any,
      );

      await expect(
        lockService.assertUnlockedByInvoice({
          shipmentIds: [44],
          module: 'shipments',
          entityType: 'SalesContractShipment',
          entityId: 44,
          action: 'UPDATE_SHIPMENT',
          errorMessage:
            'Shipment is locked because a Commercial Invoice has already been generated.',
          user: { userId: 7, name: 'Test User', companyId: 1 },
        }),
      ).rejects.toThrow(
        new ForbiddenException(
          'Shipment is locked because a Commercial Invoice has already been generated.',
        ),
      );

      expect(mockAudit.writeLog).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 7,
          entityType: 'SalesContractShipment',
          entityId: 44,
          action: 'INVOICE_LOCK_VIOLATION',
          newValue: expect.objectContaining({
            module: 'shipments',
            entity: 'SalesContractShipment',
            entityId: 44,
            attemptedAction: 'UPDATE_SHIPMENT',
            reason: 'Invoice Locked',
            blockingInvoiceId: 901,
            blockingInvoiceNumber: 'EXP-001-00901',
          }),
        }),
      );

      // Cancelled invoice must NOT lock upstream records
      mockAudit.writeLog.mockClear();
      mockInvoiceModel.findAll.mockResolvedValue([
        {
          id: 902,
          invoiceNumber: 'EXP-002-00902',
          shipmentId: 44,
          status: 'Cancelled',
        },
      ]);
      await expect(
        lockService.assertUnlockedByInvoice({
          shipmentIds: [44],
          module: 'shipments',
          entityType: 'SalesContractShipment',
          entityId: 44,
          action: 'UPDATE_SHIPMENT',
          errorMessage: 'Locked',
        }),
      ).resolves.toBeUndefined();
      expect(mockAudit.writeLog).not.toHaveBeenCalled();
    });
  });

  describe('ExportInvoicesService - Complete Mapping, Wagon Metadata & Rail Mode', () => {
    it('preserves full UUID enquiryId, logisticsId, freight ids, and complete wagon metadata while using RAIL mode', () => {
      const eiService = new ExportInvoicesService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      const fullEnquiryUuid = '123e4567-e89b-12d3-a456-426614174000';
      const shipments = [
        {
          id: 21,
          salesContractId: 50,
          logisticsId: 300,
          selectedFreightId: 400,
          freightQuotes: [{ id: 400, logisticsId: 300, wagonType: 'BOXN', isPreferred: true }],
          salesContract: {
            id: 50,
            enquiryId: fullEnquiryUuid,
            originTransportMode: 'rail',
            destinationTransportMode: 'sea',
            transportMode: 'sea', // stale default must be ignored in favor of originTransportMode
            enquiry: { id: fullEnquiryUuid, enquiryNo: 'ENQ-000123' },
          },
        },
      ];
      const stuffings = [
        {
          id: 12,
          shipmentId: 21,
          actualLoadingWeight: 66,
          trucks: [
            {
              truckNo: 'WGN-01',
              driver: 'Covered Wagon A',
              mobile: 'BOXN-1001',
              remark: 'Sealed',
              dispatch: 'Yes',
            },
          ],
          freightOverrides: {},
          autoPopulatedData: {},
        },
      ];

      const transport = (eiService as any).resolveStuffingTransport(
        stuffings,
        shipments[0].salesContract,
      );
      expect(transport.mode).toBe('RAIL');
      expect(transport.carriageBy).toBe('RAIL');

      const meta = eiService.buildLineageMetadata({
        contract: shipments[0].salesContract,
        shipments,
        stuffingRecords: stuffings,
        stuffingGroup: { id: 88 },
      });
      expect(meta).toMatchObject({
        enquiryId: fullEnquiryUuid,
        enquiryNo: 'ENQ-000123',
        salesContractId: 50,
        shipmentId: 21,
        logisticsId: 300,
        selectedFreightId: 400,
        freightQuoteId: 400,
        stuffingGroupId: 88,
      });
      expect(meta.wagonDetails).toEqual([
        expect.objectContaining({
          wagonNo: 'WGN-01',
          wagonName: 'Covered Wagon A',
          wagonNumber: 'BOXN-1001',
          wagonType: 'BOXN',
          driver: 'Covered Wagon A',
          mobile: 'BOXN-1001',
          dispatch: 'Yes',
          remarks: 'Sealed',
          allocatedWeight: 66,
          shipmentId: 21,
        }),
      ]);
    });
  });

  describe('PackingListsService - Invoice Lock & Cancelled Regeneration', () => {
    it('rejects update, remove, and regenerate when locked by an active Export Invoice', async () => {
      const lockError = new ForbiddenException(
        'Packing List cannot be modified after Invoice generation.',
      );
      const mockLockService: any = {
        assertUnlockedByInvoice: jest.fn().mockRejectedValue(lockError),
        getLockedShipmentMap: jest.fn().mockResolvedValue(new Map()),
      };
      const mockPlRecord: any = {
        id: 71,
        companyId: 1,
        salesContractId: 50,
        shipmentId: 21,
        status: 'Draft',
        metadata: { shipmentIds: [21] },
        get: () => mockPlRecord,
      };
      const plService = new PackingListsService(
        {
          findByPk: jest.fn().mockResolvedValue(mockPlRecord),
          findAll: jest.fn().mockResolvedValue([]),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        { shipmentIncludeTree: () => [] } as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        mockLockService,
      );

      await expect(
        plService.update(71, { remarks: 'Edit attempt' } as any, { companyId: 1 }),
      ).rejects.toThrow(
        'Packing List cannot be modified after Invoice generation.',
      );
      await expect(
        plService.remove(71, { companyId: 1 }),
      ).rejects.toThrow(
        'Packing List cannot be modified after Invoice generation.',
      );
      await expect(
        plService.regenerate({ id: 71 }, { companyId: 1 }),
      ).rejects.toThrow(
        'Packing List cannot be modified after Invoice generation.',
      );
    });
  });

  describe('LogisticsService & ShipmentService Locks + Rail Validations', () => {
    it('blocks Logistics setPreferredQuote when locked by an active Commercial Invoice', async () => {
      const mockLockService: any = {
        assertUnlockedByInvoice: jest
          .fn()
          .mockRejectedValue(
            new ForbiddenException(
              'Freight cannot be changed after Invoice generation.',
            ),
          ),
      };
      const logService = new LogisticsService(
        { findByPk: jest.fn().mockResolvedValue({ id: 10, status: 'Quotes Received' }) } as any,
        { findOne: jest.fn().mockResolvedValue({ id: 55, logisticsId: 10, shipmentId: 21 }) } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { writeLog: jest.fn() } as any,
        {} as any,
        {} as any,
        { evaluate: jest.fn().mockResolvedValue({ freightRequired: true }) } as any,
        undefined,
        undefined,
        mockLockService,
      );

      await expect(
        logService.setPreferredQuote(10, 55, { userId: 7 }, 1, 21),
      ).rejects.toThrow('Freight cannot be changed after Invoice generation.');
    });

    it('rejects Rail stuffing completion when Wagon Number is blank or Freight/Logistics is missing, and allows shared Wagon Numbers', async () => {
      const tx = { LOCK: { UPDATE: 'UPDATE' } };
      const shipmentRecord: any = {
        id: 21,
        companyId: 1,
        salesContractId: 50,
        cargoReadyConfirmed: true,
        freightRequired: true,
        logisticsId: null,
        selectedFreightId: null,
        quantity: 66,
      };
      const shipService = new ShipmentService(
        {
          findByPk: jest.fn().mockResolvedValue(shipmentRecord),
        } as any,
        {
          findByPk: jest.fn().mockResolvedValue({
            id: 50,
            originTransportMode: 'rail',
            destinationTransportMode: 'sea',
            transportMode: 'sea',
          }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { evaluate: jest.fn().mockResolvedValue({ freightRequired: true }) } as any,
        { writeLog: jest.fn() } as any,
        {
          findOne: jest.fn().mockResolvedValue(null),
          findAll: jest.fn().mockResolvedValue([]),
        } as any,
        {} as any,
        {} as any,
        { findOne: jest.fn().mockResolvedValue(null) } as any,
        {
          transaction: jest.fn((cb: any) => cb(tx)),
          query: jest.fn().mockResolvedValue([[]]),
        } as any,
      );

      const completePayload = {
        action: 'complete',
        loadingDate: '2026-12-12',
        loadingStartTime: '09:00',
        loadingEndTime: '15:00',
        actualLoadingWeight: 44,
        grossWeight: 45,
        netWeight: 44,
        dispatchMode: 'truck',
        trucks: [
          { truckNo: 'WGN-01', driver: 'Wagon A', mobile: '', dispatch: 'Yes' },
        ],
      };

      // 1. Missing Logistics mapping
      await expect(
        shipService.saveStuffingExecution(21, completePayload, { id: 1, companyId: 1 }),
      ).rejects.toThrow(
        new BadRequestException(
          'Logistics mapping is missing for shipment #21. Allocate Logistics and Preferred Freight before completing stuffing.',
        ),
      );

      // 2. Missing Preferred Freight
      shipmentRecord.logisticsId = 300;
      await expect(
        shipService.saveStuffingExecution(21, completePayload, { id: 1, companyId: 1 }),
      ).rejects.toThrow(
        'Preferred Freight quotation is missing for shipment #21.',
      );

      // 3. Blank Wagon Number
      shipmentRecord.selectedFreightId = 400;
      await expect(
        shipService.saveStuffingExecution(21, completePayload, { id: 1, companyId: 1 }),
      ).rejects.toThrow('Wagon Number cannot be blank (row 1).');

      // 4. Shared / same Wagon Number across rows and shipments is allowed
      const sharedRecord = {
        id: 701,
        shipmentId: 21,
        stuffingStatus: 'Completed',
        update: jest.fn().mockResolvedValue(true),
      };
      const sharedFindOrCreate = jest.fn().mockResolvedValue([sharedRecord, true]);
      (shipService as any).stuffingModel.findOrCreate = sharedFindOrCreate;
      (shipService as any).stuffingModel.findAll = jest.fn().mockResolvedValue([
        {
          id: 700,
          shipmentId: 20,
          trucks: [{ truckNo: 'WGN-00', wagonNumber: '28071819', mobile: '28071819' }],
        },
      ]);
      (shipService as any).purchaseContractService = {
        ensureExists: jest.fn().mockResolvedValue(true),
      };
      shipmentRecord.save = jest.fn().mockResolvedValue(true);
      completePayload.trucks = [
        { truckNo: 'WGN-01', driver: 'Wagon A', mobile: '28071819', dispatch: 'Yes' },
        { truckNo: 'WGN-02', driver: 'Wagon B', mobile: '28071819', dispatch: 'Yes' },
      ];
      await expect(
        shipService.saveStuffingExecution(21, completePayload, { id: 1, companyId: 1 }),
      ).resolves.toBeDefined();
      expect(sharedFindOrCreate).toHaveBeenCalledTimes(1);
      expect(sharedRecord.update).toHaveBeenCalledTimes(1);
    });
  });
});
