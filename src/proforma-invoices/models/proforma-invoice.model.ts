import {
  Table,
  Column,
  Model,
  DataType,
  PrimaryKey,
  AutoIncrement,
  AllowNull,
  Default,
  CreatedAt,
  UpdatedAt,
  ForeignKey,
  BelongsTo,
} from 'sequelize-typescript';
import { Company } from '../../companies/models/company.model';
import { SalesContract } from '../../sales-contracts/models/sales-contract.model';
import { User } from '../../users/models/user.model';

export interface ProformaGoodsItem {
  id?: string | number;
  productName: string;
  origin?: string;
  packingType?: string;
  bagType?: string;
  quality?: string;
  marking?: string;
  descriptionOfGoods: string;
  noAndKindOfPackages?: string;
  quantity: number;
  quantityUnit?: string;
  rate: number;
  amount: number;
}

@Table({
  tableName: 'proforma_invoices',
  timestamps: true,
  indexes: [
    { fields: ['pi_number'], unique: true },
    { fields: ['sales_contract_id'] },
    { fields: ['company_id'] },
    { fields: ['status'] },
    { fields: ['pi_date'] },
  ],
})
export class ProformaInvoice extends Model<ProformaInvoice> {
  @PrimaryKey
  @AutoIncrement
  @Column({ type: DataType.INTEGER })
  declare id: number;

  @ForeignKey(() => Company)
  @AllowNull(true)
  @Column({ field: 'company_id', type: DataType.INTEGER })
  declare companyId: number | null;

  @BelongsTo(() => Company)
  declare company: Company;

  @ForeignKey(() => SalesContract)
  @AllowNull(true)
  @Column({ field: 'sales_contract_id', type: DataType.INTEGER })
  declare salesContractId: number | null;

  @BelongsTo(() => SalesContract)
  declare salesContract: SalesContract;

  @AllowNull(false)
  @Column({ field: 'pi_number', type: DataType.STRING(100), unique: true })
  declare piNumber: string;

  @Default(1)
  @AllowNull(false)
  @Column({ field: 'sequence_number', type: DataType.INTEGER })
  declare sequenceNumber: number;

  @AllowNull(false)
  @Default(DataType.NOW)
  @Column({ field: 'pi_date', type: DataType.DATEONLY })
  declare piDate: Date;

  @Default('Draft')
  @AllowNull(false)
  @Column({ type: DataType.STRING(50) })
  declare status: string;

  @AllowNull(true)
  @Column({ field: 'contract_number', type: DataType.STRING(100) })
  declare contractNumber: string | null;

  @AllowNull(true)
  @Column({ field: 'business_ref', type: DataType.STRING(150) })
  declare businessRef: string | null;

  @AllowNull(true)
  @Column({ field: 'contract_date', type: DataType.DATEONLY })
  declare contractDate: Date | null;

  @AllowNull(true)
  @Column({ field: 'exporter_ref', type: DataType.STRING(100) })
  declare exporterRef: string | null;

  @AllowNull(true)
  @Column({ field: 'iec_number', type: DataType.STRING(100) })
  declare iecNumber: string | null;

  @AllowNull(true)
  @Column({ field: 'gst_number', type: DataType.STRING(100) })
  declare gstNumber: string | null;

  @AllowNull(true)
  @Column({ field: 'seller_details', type: DataType.JSONB })
  declare sellerDetails: Record<string, any> | null;

  @AllowNull(true)
  @Column({ field: 'buyer_details', type: DataType.JSONB })
  declare buyerDetails: Record<string, any> | null;

  @AllowNull(true)
  @Column({ field: 'broker_details', type: DataType.JSONB })
  declare brokerDetails: Record<string, any> | null;

  @AllowNull(true)
  @Column({ field: 'product_name', type: DataType.STRING(255) })
  declare productName: string | null;

  @AllowNull(true)
  @Column({ type: DataType.STRING(150) })
  declare origin: string | null;

  @AllowNull(true)
  @Column({ field: 'packing_type', type: DataType.STRING(150) })
  declare packingType: string | null;

  @AllowNull(true)
  @Column({ field: 'bag_type', type: DataType.STRING(150) })
  declare bagType: string | null;

  @AllowNull(true)
  @Column({ type: DataType.STRING(255) })
  declare quality: string | null;

  @AllowNull(true)
  @Column({ type: DataType.STRING(255) })
  declare marking: string | null;

  @Default(0)
  @AllowNull(false)
  @Column({ type: DataType.DECIMAL(14, 3) })
  declare quantity: number;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'unit_price', type: DataType.DECIMAL(14, 4) })
  declare unitPrice: number;

  @Default('USD')
  @AllowNull(false)
  @Column({ type: DataType.STRING(10) })
  declare currency: string;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'total_amount', type: DataType.DECIMAL(14, 2) })
  declare totalAmount: number;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'contract_value', type: DataType.DECIMAL(14, 2) })
  declare contractValue: number;

  @AllowNull(true)
  @Column({ field: 'origin_country', type: DataType.STRING(150) })
  declare originCountry: string | null;

  @AllowNull(true)
  @Column({ type: DataType.STRING(255) })
  declare destination: string | null;

  @AllowNull(true)
  @Column({ type: DataType.STRING(100) })
  declare incoterm: string | null;

  @AllowNull(true)
  @Column({ field: 'transport_mode', type: DataType.STRING(100) })
  declare transportMode: string | null;

  @AllowNull(true)
  @Column({ field: 'payment_terms', type: DataType.TEXT })
  declare paymentTerms: string | null;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'advance_percentage', type: DataType.DECIMAL(6, 2) })
  declare advancePercentage: number;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'advance_amount', type: DataType.DECIMAL(14, 2) })
  declare advanceAmount: number;

  @Default(100)
  @AllowNull(false)
  @Column({ field: 'balance_percentage', type: DataType.DECIMAL(6, 2) })
  declare balancePercentage: number;

  @Default(0)
  @AllowNull(false)
  @Column({ field: 'balance_amount', type: DataType.DECIMAL(14, 2) })
  declare balanceAmount: number;

  @Default([])
  @Column({ field: 'goods_items', type: DataType.JSONB })
  declare goodsItems: ProformaGoodsItem[];

  @AllowNull(true)
  @Column({ field: 'bank_details', type: DataType.JSONB })
  declare bankDetails: Record<string, any> | null;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare declaration: string | null;

  @AllowNull(true)
  @Column({ field: 'signature_url', type: DataType.TEXT })
  declare signatureUrl: string | null;

  @AllowNull(true)
  @Column({ field: 'stamp_url', type: DataType.TEXT })
  declare stampUrl: string | null;

  @AllowNull(true)
  @Column({ field: 'signatory_name', type: DataType.STRING(255) })
  declare signatoryName: string | null;

  @AllowNull(true)
  @Column({ field: 'signatory_designation', type: DataType.STRING(255) })
  declare signatoryDesignation: string | null;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare remarks: string | null;

  @Default({})
  @Column({ type: DataType.JSONB })
  declare metadata: Record<string, any>;

  @ForeignKey(() => User)
  @AllowNull(true)
  @Column({ field: 'created_by', type: DataType.INTEGER })
  declare createdBy: number | null;

  @BelongsTo(() => User, 'createdBy')
  declare creator: User;

  @ForeignKey(() => User)
  @AllowNull(true)
  @Column({ field: 'updated_by', type: DataType.INTEGER })
  declare updatedBy: number | null;

  @BelongsTo(() => User, 'updatedBy')
  declare updater: User;

  @CreatedAt
  @Column({ field: 'created_at' })
  declare createdAt: Date;

  @UpdatedAt
  @Column({ field: 'updated_at' })
  declare updatedAt: Date;
}
