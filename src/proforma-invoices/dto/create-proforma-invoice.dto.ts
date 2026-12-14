import {
  IsOptional,
  IsInt,
  IsString,
  IsNumber,
  IsArray,
  IsObject,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateProformaInvoiceDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  salesContractId?: number;

  @IsOptional()
  @IsString()
  piDate?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  exporterRef?: string;

  @IsOptional()
  @IsString()
  iecNumber?: string;

  @IsOptional()
  @IsString()
  gstNumber?: string;

  @IsOptional()
  @IsObject()
  sellerDetails?: Record<string, any>;

  @IsOptional()
  @IsObject()
  buyerDetails?: Record<string, any>;

  @IsOptional()
  @IsObject()
  brokerDetails?: Record<string, any>;

  @IsOptional()
  @IsString()
  paymentTerms?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  advancePercentage?: number;

  @IsOptional()
  @IsArray()
  goodsItems?: any[];

  @IsOptional()
  @IsObject()
  bankDetails?: Record<string, any>;

  @IsOptional()
  @IsString()
  declaration?: string;

  @IsOptional()
  @IsString()
  remarks?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;
}
