import { PartialType } from '@nestjs/mapped-types';
import { CreateProformaInvoiceDto } from './create-proforma-invoice.dto';
import { IsOptional, IsString, IsNumber, IsObject } from 'class-validator';
import { Type } from 'class-transformer';

export class UpdateProformaInvoiceDto extends PartialType(
  CreateProformaInvoiceDto,
) {
  @IsOptional()
  @IsString()
  contractNumber?: string;

  @IsOptional()
  @IsString()
  businessRef?: string;

  @IsOptional()
  @IsString()
  otherRef?: string;

  @IsOptional()
  @IsString()
  contractDate?: string;

  @IsOptional()
  @IsString()
  productName?: string;

  @IsOptional()
  @IsString()
  hsCode?: string;

  @IsOptional()
  @IsString()
  origin?: string;

  @IsOptional()
  @IsString()
  packingType?: string;

  @IsOptional()
  @IsString()
  bagType?: string;

  @IsOptional()
  @IsString()
  quality?: string;

  @IsOptional()
  @IsString()
  marking?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  quantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  unitPrice?: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  totalAmount?: number;

  @IsOptional()
  @IsString()
  originCountry?: string;

  @IsOptional()
  @IsString()
  destination?: string;

  @IsOptional()
  @IsString()
  countryOfFinalDestination?: string;

  @IsOptional()
  @IsString()
  incoterm?: string;

  @IsOptional()
  @IsString()
  deliveryText?: string;

  @IsOptional()
  @IsString()
  termsOfDeliveryPayment?: string;

  @IsOptional()
  @IsString()
  transportMode?: string;

  @IsOptional()
  @IsString()
  carriageBy?: string;

  @IsOptional()
  @IsString()
  truckNo?: string;

  @IsOptional()
  @IsString()
  vesselVoyageName?: string;

  @IsOptional()
  @IsString()
  placeOfReceiptByPreCarrier?: string;

  @IsOptional()
  @IsString()
  placeOfLoading?: string;

  @IsOptional()
  @IsString()
  placeOfUnloading?: string;

  @IsOptional()
  @IsObject()
  consigneeDetails?: Record<string, any>;

  @IsOptional()
  @IsObject()
  notifyPartyDetails?: Record<string, any>;

  @IsOptional()
  @IsObject()
  buyerOtherThanConsignee?: Record<string, any>;

  @IsOptional()
  @IsString()
  additionalNotes?: string;

  @IsOptional()
  @IsString()
  signatureUrl?: string | null;

  @IsOptional()
  @IsString()
  stampUrl?: string | null;

  @IsOptional()
  @IsString()
  signatoryName?: string;

  @IsOptional()
  @IsString()
  signatoryDesignation?: string;

  @IsOptional()
  @IsObject()
  manualOverrides?: Record<string, boolean>;
}
