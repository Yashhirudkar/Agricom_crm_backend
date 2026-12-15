import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op, QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { PurchaseContract } from '../models/purchase-contract.model';
import { PurchaseContractItem } from '../models/purchase-contract-item.model';
import { PurchaseContractShipment } from '../models/purchase-contract-shipment.model';
import { PurchaseContractRequiredDocument } from '../models/purchase-contract-required-document.model';
import { PurchaseContractAttachment } from '../models/purchase-contract-attachment.model';
import { SalesContract } from '../../sales-contracts/models/sales-contract.model';
import { Enquiry } from '../../enquiries/models/enquiry.model';
import { SalesContractShipment } from '../../sales-contracts/models/sales-contract-shipment.model';
import { Partner } from '../../masters/partner/partner.model';
import { PaymentTerm } from '../../masters/payment-term/payment-term.model';
import { ShipmentType } from '../../masters/shipment-type/shipment-type.model';
import { SalesContractItem } from '../../sales-contracts/models/sales-contract-item.model';
import { Product } from '../../masters/product/product.model';
import { BagType } from '../../masters/bag-specs/models/bag-type.model';
import { PackingType } from '../../masters/bag-specs/models/packing-type.model';
import { BagSpecification } from '../../masters/bag-specs/models/bag-specification.model';
import { TradeDocument } from '../../masters/trade-document/trade-document.model';
import { Attachment } from '../../attachments/models/attachment.model';
import { BusinessTransaction } from '../../system/models/business-transaction.model';
import {
  isBusinessReferenceSearch,
  resolveBusinessTransactionId,
} from '../../system/utils/business-reference-query.util';
import { QueryPurchaseContractDto } from '../dto/query-purchase-contract.dto';
import {
  calculatePurchaseAllocation,
  AllocationSummaryResult,
} from '../utils/purchase-allocation.util';
import { formatQuantityThreeDecimals } from '../../sales-contracts/utils/shipment-distribution.util';

@Injectable()
export class PurchaseContractQueryService {
  constructor(
    @InjectModel(PurchaseContract)
    private readonly model: typeof PurchaseContract,
    @InjectModel(PurchaseContractShipment)
    private readonly shipmentLinkModel: typeof PurchaseContractShipment,
    @InjectModel(PurchaseContractRequiredDocument)
    private readonly docModel: typeof PurchaseContractRequiredDocument,
    @InjectModel(PurchaseContractAttachment)
    private readonly attachmentLinkModel: typeof PurchaseContractAttachment,
    @InjectModel(SalesContractShipment)
    private readonly salesShipmentModel: typeof SalesContractShipment,
    private readonly sequelize: Sequelize,
  ) {}

  // ─── LIST ─────────────────────────────────────────────────────────────────────
  async findAll(query: QueryPurchaseContractDto & { companyId?: number }) {
    const {
      search,
      businessReference,
      status,
      buyerId,
      financialYear,
      salesContractId,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'DESC',
    } = query;

    const offset = (Number(page) - 1) * Number(limit);
    const whereClause: any = {};
    const salesContractWhere: any = {};
    // Tenant isolation
    if (query.companyId) whereClause.companyId = query.companyId;

    if (status) whereClause.status = status;
    if (salesContractId) whereClause.salesContractId = salesContractId;
    if (buyerId) salesContractWhere.buyerId = buyerId;
    if (financialYear) salesContractWhere.financialYear = financialYear;
    if (businessReference) {
      whereClause.businessTransactionId =
        (await resolveBusinessTransactionId(
          businessReference,
          query.companyId,
        )) ?? -1;
    }
    if (search && !isBusinessReferenceSearch(search)) {
      salesContractWhere.contractNumber = { [Op.iLike]: `%${search}%` };
    }
    if (search && isBusinessReferenceSearch(search)) {
      whereClause.businessTransactionId =
        (await resolveBusinessTransactionId(search, query.companyId)) ?? -1;
    }

    const { rows, count } = await this.model.findAndCountAll({
      where: whereClause,
      include: [
        {
          model: BusinessTransaction,
          as: 'businessTransaction',
          attributes: ['id', 'businessReference'],
          required: false,
        },
        { model: Partner, as: 'buyer', attributes: ['id', 'entityName'] },
        { model: Partner, as: 'seller', attributes: ['id', 'entityName'] },
        { model: ShipmentType, as: 'shipmentType' },
        {
          model: SalesContract,
          as: 'salesContract',
          required: false,
          attributes: [
            'id',
            'contractNumber',
            'financialYear',
            'buyerId',
            'currencyCode',
          ],
          include: [
            { model: Partner, as: 'buyer', attributes: ['id', 'entityName'] },
            {
              model: SalesContractItem,
              as: 'items',
              separate: true,
              attributes: ['id', 'quantity'],
              include: [
                { model: Product, as: 'product', attributes: ['id', 'name'] },
                {
                  model: PackingType,
                  as: 'packingType',
                  attributes: ['id', 'name'],
                },
              ],
            },
          ],
        },
        {
          model: PurchaseContractItem,
          as: 'items',
          separate: true,
          attributes: ['id', 'quantity', 'productName', 'packing'],
          include: [
            { model: Product, as: 'product', attributes: ['id', 'name'] },
          ],
        },
      ],
      distinct: true,
      limit: Number(limit),
      offset,
      order:
        sortBy === 'businessReference'
          ? [
              [
                { model: BusinessTransaction, as: 'businessTransaction' },
                'businessReference',
                sortOrder,
              ],
            ]
          : [[sortBy, sortOrder]],
    });

    // Batch shipment counts, total containers, and purchase value in 1 SQL query
    const pcIds = rows.map((pc) => pc.id).filter((id) => Number(id) > 0);
    const aggMap = new Map<
      number,
      {
        shipmentCount: number;
        totalContainers: number;
        totalPurchaseValue: number;
      }
    >();

    if (pcIds.length > 0) {
      const aggRows: any[] = await this.sequelize.query(
        `SELECT
           pcs.purchase_contract_id,
           COUNT(pcs.id) AS shipment_count,
           COALESCE(SUM(scs.no_of_containers)
             FILTER (WHERE scs.status != 'Cancelled'), 0) AS total_containers,
           COALESCE(SUM(scs.quantity * scs.purchase_rate)
             FILTER (WHERE scs.status != 'Cancelled' AND scs.purchase_rate IS NOT NULL), 0) AS total_purchase_value
         FROM purchase_contract_shipments pcs
         LEFT JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
         WHERE pcs.purchase_contract_id IN (:pcIds)
         GROUP BY pcs.purchase_contract_id`,
        { replacements: { pcIds }, type: QueryTypes.SELECT },
      );
      for (const row of aggRows || []) {
        aggMap.set(Number(row.purchase_contract_id), {
          shipmentCount: Number(row.shipment_count || 0),
          totalContainers: Number(row.total_containers || 0),
          totalPurchaseValue: parseFloat(
            parseFloat(row.total_purchase_value || 0).toFixed(2),
          ),
        });
      }
    }

    const data = rows.map((pc) => {
      const json: any = pc.toJSON();
      json.businessReference =
        json.businessTransaction?.businessReference ?? null;
      json.contractNumber =
        pc.contractNumber ||
        (pc.salesContract
          ? `PC-${pc.salesContract.contractNumber}`
          : `PC-${pc.id}`);

      const agg = aggMap.get(pc.id);
      json.shipmentCount = agg ? agg.shipmentCount : 0;

      // Product names
      const scItems: any[] = json.salesContract?.items || json.items || [];
      const productNames = scItems
        .map((it: any) => it.product?.name || it.productName)
        .filter(Boolean);
      json.productNames = [...new Set(productNames)];

      // Packing
      const packings = scItems
        .map((it: any) => it.packingType?.name || it.packing)
        .filter(Boolean);
      json.packings = [...new Set(packings)];

      json.totalContainers = agg ? agg.totalContainers : 0;
      json.totalPurchaseValue = agg ? agg.totalPurchaseValue : 0;

      return json;
    });

    return {
      data,
      total: count,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.max(1, Math.ceil(count / Number(limit))),
    };
  }

  // ─── DETAIL ───────────────────────────────────────────────────────────────────
  async findOneWithDetail(id: number, companyId?: number) {
    const where: any = { id };
    if (companyId) where.companyId = companyId;
    const pc = await this.model.findOne({
      where,
      include: [
        {
          model: BusinessTransaction,
          as: 'businessTransaction',
          attributes: ['id', 'businessReference'],
          required: false,
        },
        { model: Partner, as: 'buyer' },
        { model: Partner, as: 'seller' },
        { model: Partner, as: 'broker' },
        { model: PaymentTerm, as: 'paymentTerm' },
        { model: ShipmentType, as: 'shipmentType' },
        {
          model: PurchaseContractItem,
          as: 'items',
          separate: true,
          include: [
            { model: Product, as: 'product', attributes: ['id', 'name'] },
          ],
        },
        {
          model: SalesContract,
          as: 'salesContract',
          required: false,
          include: [
            { model: Partner, as: 'buyer' },
            { model: Partner, as: 'seller' },
            { model: Partner, as: 'broker' },
            { model: ShipmentType, as: 'shipmentType' },
            { model: PaymentTerm, as: 'paymentTerm' },
            { model: SalesContractShipment, as: 'shipments', separate: true },
            {
              model: SalesContractItem,
              as: 'items',
              separate: true,
              include: [
                { model: Product, as: 'product', attributes: ['id', 'name'] },
                { model: BagType, as: 'bagType' },
                { model: PackingType, as: 'packingType' },
                { model: BagSpecification, as: 'bagSpecification' },
              ],
            },
          ],
        },
        {
          model: PurchaseContractRequiredDocument,
          as: 'requiredDocuments',
          separate: true,
          include: [
            {
              model: TradeDocument,
              as: 'tradeDocument',
              attributes: ['id', 'name', 'mandatoryByDefault'],
            },
            {
              model: Attachment,
              as: 'attachment',
              attributes: ['id', 'originalName', 'mimeType', 'fileSize'],
              required: false,
            },
          ],
        },
      ],
    });

    if (!pc) throw new NotFoundException('Purchase Contract not found');

    const json: any = pc.toJSON();
    json.businessReference =
      json.businessTransaction?.businessReference ?? null;
    json.contractNumber =
      pc.contractNumber ||
      (pc.salesContract
        ? `PC-${pc.salesContract.contractNumber}`
        : `PC-${pc.id}`);
    if (!json.terms || json.terms.length === 0) {
      json.terms = pc.salesContract?.terms || [];
    }
    const [health, allocationSummary, activePcs, attachmentLinks] =
      await Promise.all([
        this.computeHealthScore(id, pc.requiredDocuments || []),
        this.computeAllocationSummary(id),
        pc.salesContractId
          ? this.model.findAll({
              where: {
                salesContractId: pc.salesContractId,
                status: { [Op.notIn]: ['Cancelled', 'Rejected'] },
              },
              include: [
                {
                  model: PurchaseContractItem,
                  as: 'items',
                  separate: true,
                  attributes: ['id', 'purchaseContractId', 'quantity'],
                },
              ],
              attributes: ['id', 'contractNumber', 'quantity', 'status'],
              order: [['id', 'ASC']],
            })
          : Promise.resolve([]),
        this.attachmentLinkModel
          .findAll({
            where: { purchaseContractId: id },
            include: [
              {
                model: Attachment,
                as: 'attachment',
                attributes: ['id', 'originalName', 'mimeType', 'fileSize'],
              },
            ],
            order: [['createdAt', 'DESC']],
          })
          .catch(() => []),
      ]);

    json.health = health;
    json.allocationSummary = allocationSummary;
    const scItems = pc.salesContract?.items || [];
    const scShipments = pc.salesContract?.shipments || [];
    const rawQtyPerCount =
      Number(
        scItems.find((it: any) => Number(it.qtyPerCount) > 0)?.qtyPerCount,
      ) ||
      Number(scShipments.find((s: any) => Number(s.quantity) > 0)?.quantity) ||
      0;
    json.qtyPerCount =
      rawQtyPerCount > 0 ? formatQuantityThreeDecimals(rawQtyPerCount) : 0;

    if (json.salesContract?.shipments) {
      json.salesContract.shipments.sort(
        (a: any, b: any) =>
          (Number(a.shipmentSequence) || 0) -
            (Number(b.shipmentSequence) || 0) ||
          (Number(a.shipmentNo) || 0) - (Number(b.shipmentNo) || 0) ||
          a.id - b.id,
      );
    }

    if (pc.salesContractId) {
      json.activePurchaseContracts = activePcs.map((p) => {
        let pQty = 0;
        if (
          p.quantity !== undefined &&
          p.quantity !== null &&
          p.quantity !== ''
        ) {
          const q = Number(p.quantity);
          if (!isNaN(q) && q > 0) pQty = q;
        }
        if (pQty === 0 && p.items?.length) {
          pQty = p.items.reduce(
            (sum, item) => sum + (Number(item.quantity) || 0),
            0,
          );
        }
        return {
          id: p.id,
          contractNumber: p.contractNumber,
          quantity: pQty,
          status: p.status,
        };
      });
      if (json.salesContract) {
        json.salesContract.activePurchaseContracts =
          json.activePurchaseContracts;
      }
    }

    json.attachments = attachmentLinks.map((l) => ({
      id: l.id,
      attachmentId: l.attachmentId,
      category: l.category,
      originalName: l.attachment?.originalName || 'Attachment',
      mimeType: l.attachment?.mimeType,
      fileSize: l.attachment?.fileSize,
      downloadUrl: l.attachment
        ? `/attachments/${l.attachment.id}/download`
        : null,
      createdAt: l.createdAt,
    }));

    return json;
  }

  // ─── SUMMARY (aggregation via single SQL) ─────────────────────────────────────
  async getSummary(id: number, companyId?: number) {
    const where: any = { id };
    if (companyId) where.companyId = companyId;
    const pc = await this.model.findOne({
      where,
      include: [
        { model: Partner, as: 'broker', attributes: ['id', 'entityName'] },
        { model: ShipmentType, as: 'shipmentType' },
        {
          model: SalesContract,
          as: 'salesContract',
          attributes: [
            'id',
            'contractNumber',
            'currencyCode',
            'financialYear',
            'enquiryId',
          ],
          include: [
            { model: Partner, as: 'buyer', attributes: ['id', 'entityName'] },
            { model: Partner, as: 'seller', attributes: ['id', 'entityName'] },
            { model: ShipmentType, as: 'shipmentType' },
            {
              model: PaymentTerm,
              as: 'paymentTerm',
              attributes: ['id', 'name'],
            },
            {
              model: SalesContractItem,
              as: 'items',
              include: [
                { model: Product, as: 'product', attributes: ['id', 'name'] },
              ],
            },
          ],
        },
      ],
    });
    if (!pc) throw new NotFoundException('Purchase Contract not found');

    // Execute independent summary queries concurrently and reuse docs in health calculation
    const [[financials], docs, timeline, allocationSummary] = await Promise.all([
      this.sequelize.query(
        `
        SELECT
          COUNT(scs.id)                                           AS shipment_count,
          COALESCE(SUM(scs.quantity), 0)                         AS total_quantity,
          COALESCE(AVG(scs.purchase_rate) FILTER (WHERE scs.purchase_rate IS NOT NULL), 0) AS avg_purchase_rate,
          COALESCE(SUM(scs.freight) FILTER (WHERE scs.freight IS NOT NULL), 0)             AS total_freight,
          COALESCE(AVG(scs.freight) FILTER (WHERE scs.freight IS NOT NULL), 0)             AS avg_freight,
          COALESCE(SUM(scs.forex) FILTER (WHERE scs.forex IS NOT NULL), 0)                AS total_forex,
          COALESCE(AVG(scs.forex) FILTER (WHERE scs.forex IS NOT NULL), 0)                AS avg_forex,
          COALESCE(SUM(scs.quantity * scs.purchase_rate) FILTER (WHERE scs.purchase_rate IS NOT NULL), 0) AS contract_value,
          COALESCE(SUM(scs.no_of_containers), 0)                 AS container_count
        FROM purchase_contract_shipments pcs
        JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
        WHERE pcs.purchase_contract_id = :id
          AND scs.status != 'Cancelled'
        `,
        { replacements: { id }, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      this.docModel.findAll({
        where: { purchaseContractId: id },
        attributes: ['id', 'attachmentId'],
      }),
      this.getTimelineSummary(id, companyId),
      this.computeAllocationSummary(id),
    ]);

    const totalDocs = docs.length;
    const uploadedDocs = docs.filter((d) => !!d.attachmentId).length;
    const health = await this.computeHealthScore(id, docs);

    return {
      contractInfo: {
        id: pc.id,
        contractNumber: `PC-${pc.salesContract?.contractNumber}`,
        status: pc.status,
        financialYear: pc.salesContract?.financialYear,
        currency: pc.currencyCode || pc.salesContract?.currencyCode,
      },
      commercialInfo: {
        buyer: pc.salesContract?.buyer,
        seller: pc.salesContract?.seller,
        broker: pc.broker || null,
        paymentTerm: pc.salesContract?.paymentTerm,
      },
      productSummary:
        pc.salesContract?.items?.map((item: any) => ({
          product: item.product,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          amount: item.amount,
        })) ?? [],
      financialSummary: {
        shipmentCount: Number(financials.shipment_count),
        containerCount: Number(financials.container_count),
        totalQuantity: parseFloat(financials.total_quantity),
        avgPurchaseRate: parseFloat(
          parseFloat(financials.avg_purchase_rate).toFixed(4),
        ),
        totalFreight: parseFloat(financials.total_freight),
        avgFreight: parseFloat(parseFloat(financials.avg_freight).toFixed(4)),
        totalForex: parseFloat(financials.total_forex),
        avgForex: parseFloat(parseFloat(financials.avg_forex).toFixed(4)),
        contractValue: parseFloat(
          parseFloat(financials.contract_value).toFixed(2),
        ),
      },
      documentSummary: {
        total: totalDocs,
        uploaded: uploadedDocs,
        pending: totalDocs - uploadedDocs,
        completionPct:
          totalDocs > 0 ? Math.round((uploadedDocs / totalDocs) * 100) : 100,
      },
      timelineSummary: timeline,
      health,
      allocationSummary,
    };
  }

  // ─── ALLOCATION SUMMARY ───────────────────────────────────────────────────────
  async computeAllocationSummary(
    purchaseContractId: number,
  ): Promise<AllocationSummaryResult> {
    const pc = await this.model.findByPk(purchaseContractId, {
      attributes: ['id', 'salesContractId', 'quantity'],
      include: [
        {
          model: PurchaseContractItem,
          as: 'items',
          attributes: ['quantity'],
        },
        {
          model: SalesContract,
          as: 'salesContract',
          attributes: ['id', 'totalQuantity'],
          include: [
            {
              model: SalesContractItem,
              as: 'items',
              attributes: ['quantity'],
            },
          ],
        },
      ],
    });
    if (!pc) throw new NotFoundException('Purchase Contract not found');

    let salesContractQty = Number(pc.salesContract?.totalQuantity) || 0;
    if (salesContractQty === 0 && pc.salesContract?.items?.length) {
      salesContractQty = pc.salesContract.items.reduce(
        (sum, item) => sum + (Number(item.quantity) || 0),
        0,
      );
    }

    // Sum of quantities in OTHER active purchase contracts linked to the same Sales Contract
    const otherPcs = await this.model.findAll({
      where: {
        salesContractId: pc.salesContractId,
        id: { [Op.ne]: purchaseContractId },
        status: { [Op.notIn]: ['Cancelled', 'Rejected'] },
      },
      include: [
        { model: PurchaseContractItem, as: 'items', attributes: ['quantity'] },
      ],
    });

    let alreadyAllocatedQty = 0;
    for (const other of otherPcs) {
      let q = Number(other.quantity) || 0;
      if (q === 0 && other.items?.length) {
        q = other.items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
      }
      alreadyAllocatedQty += q;
    }
    alreadyAllocatedQty = Math.round(alreadyAllocatedQty * 100) / 100;

    let currentPurchaseQty = Number(pc.quantity) || 0;
    if (currentPurchaseQty === 0 && pc.items?.length) {
      currentPurchaseQty = pc.items.reduce(
        (s, it) => s + (Number(it.quantity) || 0),
        0,
      );
    }
    currentPurchaseQty = Math.round(currentPurchaseQty * 100) / 100;

    return calculatePurchaseAllocation({
      salesContractQty,
      alreadyAllocatedQty,
      currentPurchaseQty,
    });
  }

  // ─── TIMELINE ─────────────────────────────────────────────────────────────────
  async getTimeline(id: number, companyId?: number) {
    const where: any = { id };
    if (companyId) where.companyId = companyId;
    const pc = await this.model.findOne({ where });
    if (!pc) throw new NotFoundException('Purchase Contract not found');

    const links = await this.shipmentLinkModel.findAll({
      where: { purchaseContractId: id },
      include: [
        {
          model: SalesContractShipment,
          as: 'shipment',
          include: [
            {
              model: SalesContract,
              as: 'salesContract',
              attributes: ['contractNumber'],
            },
          ],
        },
      ],
      order: [
        [
          { model: SalesContractShipment, as: 'shipment' },
          'shipmentDate',
          'ASC',
        ],
      ],
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return links.map((link) => {
      const s = link.shipment;
      const target = new Date(s.shipmentDate);
      target.setHours(0, 0, 0, 0);
      const diffDays = Math.round(
        (target.getTime() - today.getTime()) / 86400000,
      );
      const isOverdue =
        diffDays < 0 && !['Delivered', 'Cancelled'].includes(s.status);

      return {
        shipmentId: s.id,
        shipmentNo: s.shipmentNo,
        shipmentReference: s.shipmentReference,
        shipmentDate: s.shipmentDate,
        quantity: s.quantity,
        noOfContainers: s.noOfContainers,
        status: s.status,
        daysRemaining: diffDays,
        isOverdue,
        isCompleted: s.status === 'Delivered',
        contractNumber: s.salesContract?.contractNumber,
        milestones: this.buildMilestones(s),
      };
    });
  }

  private buildMilestones(s: SalesContractShipment) {
    const statuses = [
      'Scheduled',
      'In Transit',
      'At Port',
      'Customs Clearance',
      'Delivered',
    ];
    const currentIndex = statuses.indexOf(s.status);
    return statuses.map((st, i) => ({
      label: st,
      status:
        i < currentIndex
          ? 'completed'
          : i === currentIndex
            ? 'active'
            : 'pending',
    }));
  }

  private async getTimelineSummary(id: number, companyId?: number) {
    const todayStr = new Date().toISOString().split('T')[0];

    const [summary]: any[] = await this.sequelize.query(
      `
      SELECT
        COUNT(*) FILTER (WHERE scs.shipment_date::text > :today AND scs.status != 'Delivered' AND scs.status != 'Cancelled') AS upcoming,
        COUNT(*) FILTER (WHERE scs.shipment_date::text < :today AND scs.status NOT IN ('Delivered','Cancelled'))              AS overdue,
        COUNT(*) FILTER (WHERE scs.status = 'Delivered')                                                                     AS completed,
        MIN(scs.shipment_date) FILTER (WHERE scs.shipment_date::text >= :today AND scs.status != 'Delivered')                AS next_shipment_date
      FROM purchase_contract_shipments pcs
      JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
      ${companyId ? 'JOIN purchase_contracts pc ON pc.id = pcs.purchase_contract_id AND pc.company_id = :companyId' : ''}
      WHERE pcs.purchase_contract_id = :id
      `,
      {
        replacements: { id, today: todayStr, companyId },
        type: QueryTypes.SELECT,
      },
    );

    return {
      upcoming: Number(summary.upcoming),
      overdue: Number(summary.overdue),
      completed: Number(summary.completed),
      nextShipmentDate: summary.next_shipment_date,
    };
  }

  // ─── DASHBOARD ────────────────────────────────────────────────────────────────
  async getDashboard(companyId?: number) {
    const replacements: any = {};
    const companyWhere = companyId ? 'WHERE company_id = :companyId' : '';
    if (companyId) replacements.companyId = companyId;

    const [[stats], [overdueStats], [financials], [docStats]] = await Promise.all([
      this.sequelize.query(
        `
        SELECT
          COUNT(*)                                                       AS total_contracts,
          COUNT(*) FILTER (WHERE status = 'In Progress')                AS active,
          COUNT(*) FILTER (WHERE status = 'Awaiting Documents')         AS awaiting_documents,
          COUNT(*) FILTER (WHERE status = 'Ready for Dispatch')         AS ready_for_dispatch,
          COUNT(*) FILTER (WHERE status = 'Completed')                  AS completed,
          COUNT(*) FILTER (WHERE status = 'Closed')                     AS closed,
          COUNT(*) FILTER (WHERE status = 'Cancelled')                  AS cancelled,
          COUNT(*) FILTER (WHERE status = 'Draft')                      AS draft
        FROM purchase_contracts
        ${companyWhere}
        `,
        { replacements, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      this.sequelize.query(
        `
        SELECT
          COUNT(*) FILTER (WHERE scs.shipment_date < NOW()::date AND scs.status NOT IN ('Delivered','Cancelled'))  AS overdue_shipments,
          COUNT(*) FILTER (WHERE scs.shipment_date >= NOW()::date AND scs.status != 'Delivered')                   AS upcoming_shipments
        FROM purchase_contract_shipments pcs
        JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
        JOIN purchase_contracts pc ON pc.id = pcs.purchase_contract_id
        WHERE pc.status NOT IN ('Cancelled','Closed')
        ${companyId ? 'AND pc.company_id = :companyId' : ''}
        `,
        { replacements, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      this.sequelize.query(
        `
        SELECT
          COALESCE(SUM(scs.quantity), 0)                                       AS total_quantity,
          COALESCE(SUM(scs.quantity * scs.purchase_rate)
            FILTER (WHERE scs.purchase_rate IS NOT NULL), 0)                   AS total_value,
          COUNT(DISTINCT pcs.purchase_contract_id)                             AS contracts_with_shipments
        FROM purchase_contract_shipments pcs
        JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
        JOIN purchase_contracts pc ON pc.id = pcs.purchase_contract_id
        WHERE pc.status NOT IN ('Cancelled','Closed')
          AND scs.status != 'Cancelled'
          ${companyId ? 'AND pc.company_id = :companyId' : ''}
        `,
        { replacements, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      this.sequelize.query(
        `
        SELECT COUNT(*) AS documents_pending
        FROM purchase_contract_required_documents pcrd
        JOIN purchase_contracts pc ON pc.id = pcrd.purchase_contract_id
        WHERE pcrd.attachment_id IS NULL
          AND pc.status NOT IN ('Cancelled','Closed','Completed')
          ${companyId ? 'AND pc.company_id = :companyId' : ''}
        `,
        { replacements, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
    ]);

    return {
      contracts: {
        total: Number(stats.total_contracts),
        draft: Number(stats.draft),
        active: Number(stats.active),
        awaitingDocuments: Number(stats.awaiting_documents),
        readyForDispatch: Number(stats.ready_for_dispatch),
        completed: Number(stats.completed),
        closed: Number(stats.closed),
        cancelled: Number(stats.cancelled),
      },
      shipments: {
        overdue: Number(overdueStats.overdue_shipments),
        upcoming: Number(overdueStats.upcoming_shipments),
      },
      financials: {
        totalQuantity: parseFloat(financials.total_quantity),
        totalValue: parseFloat(parseFloat(financials.total_value).toFixed(2)),
      },
      documentsPending: Number(docStats.documents_pending),
    };
  }

  // ─── CONTRACT HEALTH SCORE ────────────────────────────────────────────────────
  async computeHealthScore(id: number, preloadedDocs?: any[]) {
    const todayStr = new Date().toISOString().split('T')[0];

    const [[shipmentStats], docs] = await Promise.all([
      this.sequelize.query(
        `
        SELECT
          COUNT(*)                                                             AS total,
          COUNT(*) FILTER (WHERE scs.status = 'Delivered')                    AS delivered,
          COUNT(*) FILTER (WHERE scs.shipment_date::text < :today
            AND scs.status NOT IN ('Delivered','Cancelled'))                   AS overdue
        FROM purchase_contract_shipments pcs
        JOIN sales_contract_shipments scs ON scs.id = pcs.shipment_id
        WHERE pcs.purchase_contract_id = :id
        `,
        { replacements: { id, today: todayStr }, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      preloadedDocs !== undefined
        ? Promise.resolve(preloadedDocs)
        : this.docModel.findAll({
            where: { purchaseContractId: id },
            attributes: ['id', 'attachmentId'],
          }),
    ]);
    const totalDocs = docs.length;
    const uploadedDocs = docs.filter((d) => !!d.attachmentId).length;

    const total = Number(shipmentStats.total);
    const delivered = Number(shipmentStats.delivered);
    const overdue = Number(shipmentStats.overdue);

    const shipmentCompletion =
      total > 0 ? Math.round((delivered / total) * 100) : 100;
    const documentCompletion =
      totalDocs > 0 ? Math.round((uploadedDocs / totalDocs) * 100) : 100;
    const overdueCount = overdue;

    // Score formula: 50% shipment + 30% documents + 20% no overdue
    const overdueScore = overdue === 0 ? 100 : Math.max(0, 100 - overdue * 20);
    const healthScore = Math.round(
      shipmentCompletion * 0.5 + documentCompletion * 0.3 + overdueScore * 0.2,
    );

    let riskLevel: 'Low' | 'Medium' | 'High' | 'Critical';
    if (healthScore >= 80) riskLevel = 'Low';
    else if (healthScore >= 60) riskLevel = 'Medium';
    else if (healthScore >= 40) riskLevel = 'High';
    else riskLevel = 'Critical';

    return {
      healthScore,
      riskLevel,
      shipmentCompletion,
      documentCompletion,
      overdueCount,
      upcomingCount: total - delivered - overdue,
    };
  }
}
