import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op, Transaction } from 'sequelize';
import { ExportInvoice } from '../models/export-invoice.model';
import { ExportInvoiceStuffingGroup } from '../models/export-invoice-stuffing-group.model';
import { StuffingExecutionGroupItem } from '../../sales-contracts/models/stuffing-execution-group-item.model';
import { AuditService } from '../../audit/services/audit.service';

export interface InvoiceLockInfo {
  isLockedByInvoice: boolean;
  lockedByInvoiceId: number;
  lockedByInvoiceNumber: string;
  lockedByInvoiceStatus: string;
}

export interface AssertInvoiceUnlockParams {
  shipmentIds?: number[];
  stuffingIds?: number[];
  stuffingGroupIds?: number[];
  module: string;
  entityType: string;
  entityId: number | null;
  action: string;
  errorMessage: string;
  user?: any;
  transaction?: Transaction;
}

/**
 * Shared guard service that enforces Commercial/Export Invoice locking cascade
 * across Shipments, Stuffing Execution, Logistics/Freight Quotes, and Packing Lists.
 */
@Injectable()
export class InvoiceLockService {
  private readonly logger = new Logger(InvoiceLockService.name);

  constructor(
    @InjectModel(ExportInvoice)
    private readonly invoiceModel: typeof ExportInvoice,
    @Optional()
    @InjectModel(ExportInvoiceStuffingGroup)
    private readonly invoiceStuffingGroupModel?: typeof ExportInvoiceStuffingGroup,
    @Optional()
    @InjectModel(StuffingExecutionGroupItem)
    private readonly stuffingGroupItemModel?: typeof StuffingExecutionGroupItem,
    @Optional()
    private readonly auditService?: AuditService,
  ) {}

  public isActiveInvoiceRecord(inv: any): boolean {
    if (!inv?.id) return false;
    const status = String(inv?.status ?? '')
      .trim()
      .toUpperCase();
    return status !== 'CANCELLED';
  }

  private normalizeRow(row: any): ExportInvoice {
    if (!row || typeof row !== 'object') return row;
    return {
      ...row,
      id: Number(row.id),
      companyId: row.company_id ?? row.companyId ?? null,
      invoiceNumber: row.invoice_number ?? row.invoiceNumber ?? null,
      shipmentId: row.shipment_id ?? row.shipmentId ?? null,
      salesContractId: row.sales_contract_id ?? row.salesContractId ?? null,
      status: row.status ?? 'Draft',
      metadata: row.metadata ?? {},
    } as any;
  }

  private normalizeIds(raw?: number[]): number[] {
    return Array.from(
      new Set(
        (raw || [])
          .map((value) => Number(value))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );
  }

  async findBlockingInvoicesForTargets(params: {
    shipmentIds?: number[];
    stuffingIds?: number[];
    stuffingGroupIds?: number[];
    transaction?: Transaction;
  }): Promise<ExportInvoice[]> {
    const shipmentIds = this.normalizeIds(params.shipmentIds);
    const stuffingIds = this.normalizeIds(params.stuffingIds);
    const stuffingGroupIds = this.normalizeIds(params.stuffingGroupIds);
    if (
      shipmentIds.length === 0 &&
      stuffingIds.length === 0 &&
      stuffingGroupIds.length === 0
    ) {
      return [];
    }

    const txOpt = params.transaction ? { transaction: params.transaction } : {};
    const foundById = new Map<number, ExportInvoice>();
    const collectInvoice = (raw: any) => {
      const inv = this.normalizeRow(raw);
      if (this.isActiveInvoiceRecord(inv) && !foundById.has(Number(inv.id))) {
        foundById.set(Number(inv.id), inv);
      }
    };

    const seq = (this.invoiceModel as any)?.sequelize;
    if (seq && typeof seq.query === 'function') {
      const eiCols =
        'ei.id, ei.company_id, ei.invoice_number, ei.shipment_id, ei.sales_contract_id, ei.status, ei.metadata';
      const plainCols =
        'id, company_id, invoice_number, shipment_id, sales_contract_id, status, metadata';

      const queries: Array<Promise<any>> = [];

      if (shipmentIds.length > 0) {
        queries.push(
          seq.query(
            `SELECT ${plainCols}
             FROM export_invoices
             WHERE shipment_id IN (:shipmentIds)
               AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
             ORDER BY id ASC`,
            { replacements: { shipmentIds }, ...txOpt },
          ),
          seq.query(
            `SELECT ${eiCols}
             FROM export_invoice_stuffing_groups eisg
             INNER JOIN export_invoices ei ON ei.id = eisg.export_invoice_id
             WHERE UPPER(COALESCE(ei.status, '')) <> 'CANCELLED'
               AND (
                 (
                   jsonb_typeof(eisg.shipment_ids) = 'array'
                   AND EXISTS (
                     SELECT 1
                     FROM jsonb_array_elements_text(eisg.shipment_ids) AS elem(val)
                     WHERE elem.val ~ '^[0-9]+$' AND elem.val::int IN (:shipmentIds)
                   )
                 )
                 OR eisg.stuffing_group_id IN (
                   SELECT sgi.stuffing_group_id
                   FROM stuffing_execution_group_items sgi
                   WHERE sgi.shipment_id IN (:shipmentIds)
                 )
               )
             ORDER BY ei.id ASC`,
            { replacements: { shipmentIds }, ...txOpt },
          ),
          seq.query(
            `SELECT ${plainCols}
             FROM export_invoices
             WHERE UPPER(COALESCE(status, '')) <> 'CANCELLED'
               AND jsonb_typeof(metadata->'shipmentIds') = 'array'
               AND EXISTS (
                 SELECT 1
                 FROM jsonb_array_elements_text(metadata->'shipmentIds') AS elem(val)
                 WHERE elem.val ~ '^[0-9]+$' AND elem.val::int IN (:shipmentIds)
               )
             ORDER BY id ASC`,
            { replacements: { shipmentIds }, ...txOpt },
          ),
        );
      }

      if (stuffingGroupIds.length > 0) {
        queries.push(
          seq.query(
            `SELECT ${eiCols}
             FROM export_invoice_stuffing_groups eisg
             INNER JOIN export_invoices ei ON ei.id = eisg.export_invoice_id
             WHERE eisg.stuffing_group_id IN (:stuffingGroupIds)
               AND UPPER(COALESCE(ei.status, '')) <> 'CANCELLED'
             ORDER BY ei.id ASC`,
            { replacements: { stuffingGroupIds }, ...txOpt },
          ),
        );
      }

      if (stuffingIds.length > 0) {
        queries.push(
          seq.query(
            `SELECT ${plainCols}
             FROM export_invoices
             WHERE UPPER(COALESCE(status, '')) <> 'CANCELLED'
               AND jsonb_typeof(metadata->'stuffingIds') = 'array'
               AND EXISTS (
                 SELECT 1
                 FROM jsonb_array_elements_text(metadata->'stuffingIds') AS elem(val)
                 WHERE elem.val ~ '^[0-9]+$' AND elem.val::int IN (:stuffingIds)
               )
             ORDER BY id ASC`,
            { replacements: { stuffingIds }, ...txOpt },
          ),
        );
      }

      const queryResults = await Promise.all(queries);
      for (const [rows] of queryResults) {
        for (const r of Array.isArray(rows) ? rows : []) {
          collectInvoice(r);
        }
      }

      return Array.from(foundById.values());
    }

    // Fallback for mocked Sequelize models in unit tests
    if (
      shipmentIds.length > 0 &&
      typeof this.invoiceModel?.findAll === 'function'
    ) {
      const directInvs = await this.invoiceModel.findAll({
        where: {
          shipmentId: { [Op.in]: shipmentIds },
          status: { [Op.ne]: 'Cancelled' },
        },
        ...txOpt,
      });
      for (const inv of directInvs || []) {
        collectInvoice(inv);
      }
    }

    if (
      this.invoiceStuffingGroupModel &&
      typeof this.invoiceStuffingGroupModel.findAll === 'function'
    ) {
      const links = await this.invoiceStuffingGroupModel.findAll(txOpt);
      for (const link of links || []) {
        const linkShipments = this.normalizeIds((link as any).shipmentIds);
        const overlapsShipment = linkShipments.some((id) =>
          shipmentIds.includes(id),
        );
        const matchesGroup = stuffingGroupIds.includes(
          Number((link as any).stuffingGroupId),
        );
        if (!overlapsShipment && !matchesGroup) continue;
        const inv =
          (link as any).exportInvoice ||
          (typeof this.invoiceModel?.findByPk === 'function'
            ? await this.invoiceModel.findByPk(
                Number((link as any).exportInvoiceId),
                txOpt,
              )
            : null);
        if (inv) collectInvoice(inv);
      }
    }

    return Array.from(foundById.values());
  }

  async getLockedShipmentMap(
    shipmentIds: number[],
    transaction?: Transaction,
  ): Promise<Map<number, InvoiceLockInfo>> {
    const cleanIds = this.normalizeIds(shipmentIds);
    const result = new Map<number, InvoiceLockInfo>();
    if (cleanIds.length === 0) return result;

    const invoices = await this.findBlockingInvoicesForTargets({
      shipmentIds: cleanIds,
      transaction,
    });
    if (invoices.length === 0) return result;

    const groupIdSet = new Set<number>();
    for (const inv of invoices) {
      const metaGroupId = Number((inv as any)?.metadata?.stuffingGroupId || 0);
      if (metaGroupId > 0) groupIdSet.add(metaGroupId);
    }

    const shipmentSetByGroupId = new Map<number, number[]>();
    const shipmentSetByInvoiceId = new Map<number, number[]>();

    if (
      this.invoiceStuffingGroupModel &&
      typeof this.invoiceStuffingGroupModel.findAll === 'function'
    ) {
      const invIds = invoices.map((inv) => Number(inv.id)).filter((id) => id > 0);
      const links = await this.invoiceStuffingGroupModel.findAll({
        where: { exportInvoiceId: { [Op.in]: invIds } },
        attributes: ['exportInvoiceId', 'stuffingGroupId', 'shipmentIds'],
        ...(transaction ? { transaction } : {}),
      });
      for (const link of links || []) {
        const invId = Number((link as any).exportInvoiceId);
        const gId = Number((link as any).stuffingGroupId || 0);
        const sIds = this.normalizeIds((link as any).shipmentIds);
        if (invId > 0 && sIds.length > 0) {
          shipmentSetByInvoiceId.set(invId, sIds);
        }
        if (gId > 0) {
          groupIdSet.add(gId);
          if (sIds.length > 0) {
            shipmentSetByGroupId.set(gId, sIds);
          }
        }
      }
    }

    if (
      groupIdSet.size > 0 &&
      this.stuffingGroupItemModel &&
      typeof this.stuffingGroupItemModel.findAll === 'function'
    ) {
      const groupItems = await this.stuffingGroupItemModel.findAll({
        where: { stuffingGroupId: { [Op.in]: Array.from(groupIdSet) } },
        attributes: ['stuffingGroupId', 'shipmentId'],
        ...(transaction ? { transaction } : {}),
      });
      for (const gi of groupItems || []) {
        const gId = Number((gi as any).stuffingGroupId);
        const sId = Number((gi as any).shipmentId);
        if (gId > 0 && sId > 0) {
          const existing = shipmentSetByGroupId.get(gId) || [];
          if (!existing.includes(sId)) existing.push(sId);
          shipmentSetByGroupId.set(gId, existing);
        }
      }
    }

    const requestedSet = new Set(cleanIds);
    for (const inv of invoices) {
      const covered = new Set<number>();
      if (inv.shipmentId && requestedSet.has(Number(inv.shipmentId))) {
        covered.add(Number(inv.shipmentId));
      }
      for (const sId of this.normalizeIds((inv as any)?.metadata?.shipmentIds)) {
        if (requestedSet.has(sId)) covered.add(sId);
      }
      for (const sId of shipmentSetByInvoiceId.get(Number(inv.id)) || []) {
        if (requestedSet.has(sId)) covered.add(sId);
      }
      const gId = Number((inv as any)?.metadata?.stuffingGroupId || 0);
      if (gId > 0) {
        for (const sId of shipmentSetByGroupId.get(gId) || []) {
          if (requestedSet.has(sId)) covered.add(sId);
        }
      }

      const info: InvoiceLockInfo = {
        isLockedByInvoice: true,
        lockedByInvoiceId: Number(inv.id),
        lockedByInvoiceNumber: String(inv.invoiceNumber || ''),
        lockedByInvoiceStatus: String(inv.status || 'Draft'),
      };
      for (const sId of covered) {
        if (!result.has(sId)) {
          result.set(sId, info);
        }
      }
    }

    return result;
  }

  async logLockViolation(params: {
    module: string;
    entityType: string;
    entityId: number | null;
    action: string;
    user?: any;
    blockingInvoice?: any;
    reason?: string;
  }): Promise<void> {
    if (!this.auditService || typeof this.auditService.writeLog !== 'function') {
      return;
    }
    const { module, entityType, entityId, action, user, blockingInvoice } = params;
    try {
      await this.auditService.writeLog({
        clientId: user?.clientId ?? null,
        companyId:
          user?.companyId ??
          blockingInvoice?.companyId ??
          blockingInvoice?.company_id ??
          null,
        userId: user?.userId ?? user?.id ?? null,
        entityType,
        entityId,
        action: 'INVOICE_LOCK_VIOLATION',
        oldValue: null,
        newValue: {
          userId: user?.userId ?? user?.id ?? null,
          userName: user?.name || user?.email || null,
          module,
          entity: entityType,
          entityId,
          timestamp: new Date().toISOString(),
          attemptedAction: action,
          reason: params.reason || 'Invoice Locked',
          blockingInvoiceId: blockingInvoice?.id
            ? Number(blockingInvoice.id)
            : null,
          blockingInvoiceNumber:
            blockingInvoice?.invoiceNumber ??
            blockingInvoice?.invoice_number ??
            null,
          blockingInvoiceStatus: blockingInvoice?.status ?? null,
        },
      });
    } catch (err: any) {
      this.logger.warn(
        `Failed to persist INVOICE_LOCK_VIOLATION audit log: ${err?.message || err}`,
      );
    }
  }

  async assertUnlockedByInvoice(
    params: AssertInvoiceUnlockParams,
  ): Promise<void> {
    const blocking = await this.findBlockingInvoicesForTargets({
      shipmentIds: params.shipmentIds,
      stuffingIds: params.stuffingIds,
      stuffingGroupIds: params.stuffingGroupIds,
      transaction: params.transaction,
    });
    if (blocking.length === 0) return;

    const primaryBlocking = blocking[0];
    await this.logLockViolation({
      module: params.module,
      entityType: params.entityType,
      entityId: params.entityId,
      action: params.action,
      user: params.user,
      blockingInvoice: primaryBlocking,
      reason: 'Invoice Locked',
    });

    throw new ForbiddenException(params.errorMessage);
  }
}
