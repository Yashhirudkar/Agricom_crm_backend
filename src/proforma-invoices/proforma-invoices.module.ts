import { Module } from '@nestjs/common';
import { SequelizeModule } from '@nestjs/sequelize';
import { ProformaInvoice } from './models/proforma-invoice.model';
import { ProformaInvoiceSequence } from './models/proforma-invoice-sequence.model';
import { ProformaInvoicesService } from './services/proforma-invoices.service';
import { ProformaInvoicesController } from './proforma-invoices.controller';
import { SalesContract } from '../sales-contracts/models/sales-contract.model';
import { SalesContractItem } from '../sales-contracts/models/sales-contract-item.model';
import { Partner } from '../masters/partner/partner.model';
import { Company } from '../companies/models/company.model';
import { DomesticBank } from '../banks/models/domestic-bank.model';
import { PaymentTerm } from '../masters/payment-term/payment-term.model';
import { ShipmentType } from '../masters/shipment-type/shipment-type.model';
import { Product } from '../masters/product/product.model';
import { BagType } from '../masters/bag-specs/models/bag-type.model';
import { PackingType } from '../masters/bag-specs/models/packing-type.model';
import { BagSpecification } from '../masters/bag-specs/models/bag-specification.model';
import { Enquiry } from '../enquiries/models/enquiry.model';
import { BusinessTransaction } from '../system/models/business-transaction.model';
import { RbacModule } from '../rbac/modules/rbac.module';

@Module({
  imports: [
    SequelizeModule.forFeature([
      ProformaInvoice,
      ProformaInvoiceSequence,
      SalesContract,
      SalesContractItem,
      Partner,
      Company,
      DomesticBank,
      PaymentTerm,
      ShipmentType,
      Product,
      BagType,
      PackingType,
      BagSpecification,
      Enquiry,
      BusinessTransaction,
    ]),
    RbacModule,
  ],
  controllers: [ProformaInvoicesController],
  providers: [ProformaInvoicesService],
  exports: [ProformaInvoicesService],
})
export class ProformaInvoicesModule {}
