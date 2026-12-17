import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { ExportInvoiceSequence } from '../models/export-invoice-sequence.model';
import { ExportInvoice } from '../models/export-invoice.model';
import { Op, Transaction } from 'sequelize';

export interface IInvoiceNumberGenerator {
  previewNextNumber(
    companyId: number | null,
    contractNumber: string,
    manualSequence?: number | string,
  ): Promise<{
    invoiceNumber: string;
    sequenceNumber: number;
    prefix: string;
    isManualFirstSequence: boolean;
  }>;

  consumeNextNumber(
    companyId: number | null,
    contractNumber: string,
    explicitSequence?: number | null,
    transaction?: Transaction,
  ): Promise<{ invoiceNumber: string; sequenceNumber: number }>;

  setInitialSequence(
    companyId: number | null,
    sequence: number,
    prefix?: string,
  ): Promise<ExportInvoiceSequence>;
}

@Injectable()
export class InvoiceNumberService implements IInvoiceNumberGenerator {
  private readonly logger = new Logger(InvoiceNumberService.name);
  private readonly DEFAULT_PREFIX = 'EXP';
  private readonly DEFAULT_PADDING = 3;

  constructor(
    @InjectModel(ExportInvoiceSequence)
    private readonly sequenceModel: typeof ExportInvoiceSequence,
    @InjectModel(ExportInvoice)
    private readonly invoiceModel: typeof ExportInvoice,
  ) {}

  /**
   * Resolves the invoice number prefix, separator, and format pattern from Seller's Order No.
   * e.g., "AGPL.1992627" -> { prefix: 'AGPL', separator: '/', formatPattern: '{PREFIX}/{SEQ}/{CONTRACT}' }
   *       "VA.2512627"   -> { prefix: 'EXP',  separator: '-', formatPattern: '{PREFIX}-{SEQ}-{CONTRACT}' }
   */
  public resolveInvoiceFormat(contractNumber?: string | null): {
    prefix: string;
    separator: string;
    formatPattern: string;
  } {
    const raw = String(contractNumber || '').trim().toUpperCase();
    if (/^AGPL(?:[.\-/\s]|$)/.test(raw)) {
      return {
        prefix: 'AGPL',
        separator: '/',
        formatPattern: '{PREFIX}/{SEQ}/{CONTRACT}',
      };
    }
    return {
      prefix: this.DEFAULT_PREFIX,
      separator: '-',
      formatPattern: '{PREFIX}-{SEQ}-{CONTRACT}',
    };
  }

  /**
   * Extracts the numeric portion of the Seller Order No. (Sales Contract Number).
   * e.g., "AGPL.1992627" -> "1992627", "VA.2512627" -> "2512627", "00125" -> "00125"
   */
  public extractNumericContractNumber(contractNumber?: string | null): string {
    const raw = String(contractNumber || '').trim();
    if (!raw) return 'SC000000';
    const digitsOnly = raw.replace(/\D+/g, '');
    if (digitsOnly) return digitsOnly;
    return raw.replace(/\s+/g, '');
  }

  /**
   * Cleans contract number for clean invoice code concatenation.
   * e.g., "VA.2512627" -> "2512627", "SC-250001" -> "250001"
   */
  private sanitizeContractNumber(contractNumber: string): string {
    return this.extractNumericContractNumber(contractNumber);
  }

  /**
   * Zero-pads a sequence number according to the padding specification (e.g., 30 -> "030").
   */
  private padSequence(sequence: number, paddingLength: number = this.DEFAULT_PADDING): string {
    const s = String(Math.max(1, sequence));
    return s.padStart(paddingLength, '0');
  }

  /**
   * Builds the formatted invoice string using the resolved prefix and separator:
   * e.g. AGPL/031/1992627 or EXP-031-2512627
   */
  public formatInvoiceNumber(
    prefix: string,
    sequence: number,
    contractNumber: string,
    paddingLength: number = this.DEFAULT_PADDING,
    separator?: string,
  ): string {
    const cleanPrefix = (prefix || this.DEFAULT_PREFIX).toUpperCase().trim();
    const resolvedSeparator =
      separator ?? (cleanPrefix === 'AGPL' ? '/' : '-');
    const paddedSeq = this.padSequence(sequence, paddingLength);
    const cleanContract = this.sanitizeContractNumber(contractNumber);
    return `${cleanPrefix}${resolvedSeparator}${paddedSeq}${resolvedSeparator}${cleanContract}`;
  }

  /**
   * Previews the next invoice number.
   * If manualSequence is provided by the user (first sequence entered manually), uses it.
   */
  async previewNextNumber(
    companyId: number | null,
    contractNumber: string,
    manualSequence?: number | string,
  ): Promise<{
    invoiceNumber: string;
    sequenceNumber: number;
    prefix: string;
    isManualFirstSequence: boolean;
  }> {
    const { prefix, separator } = this.resolveInvoiceFormat(contractNumber);
    const cleanContract = this.sanitizeContractNumber(contractNumber);

    if (manualSequence !== undefined && manualSequence !== null && manualSequence !== '') {
      const parsed = parseInt(String(manualSequence), 10);
      if (!isNaN(parsed) && parsed > 0) {
        return {
          invoiceNumber: this.formatInvoiceNumber(
            prefix,
            parsed,
            cleanContract,
            this.DEFAULT_PADDING,
            separator,
          ),
          sequenceNumber: parsed,
          prefix,
          isManualFirstSequence: true,
        };
      }
    }

    // Check DB sequence configuration
    const whereClause: any = { prefix };
    if (companyId) {
      whereClause.companyId = companyId;
    }

    const seqRecord = await this.sequenceModel.findOne({ where: whereClause });
    let nextSeq = 1;
    let isManualFirstSequence = false;

    if (seqRecord && seqRecord.currentSequence > 0) {
      nextSeq = seqRecord.currentSequence + 1;
    } else {
      // Find highest sequence from existing invoices
      const maxInv = await this.invoiceModel.findOne({
        where: companyId ? { companyId } : {},
        order: [['sequenceNumber', 'DESC']],
      });

      if (maxInv && maxInv.sequenceNumber > 0) {
        nextSeq = maxInv.sequenceNumber + 1;
      } else {
        // No sequence recorded yet - indicates user should set or confirm first sequence
        nextSeq = 30; // sensible default starter sequence e.g. 030 as in prompt
        isManualFirstSequence = true;
      }
    }

    return {
      invoiceNumber: this.formatInvoiceNumber(
        prefix,
        nextSeq,
        cleanContract,
        this.DEFAULT_PADDING,
        separator,
      ),
      sequenceNumber: nextSeq,
      prefix,
      isManualFirstSequence,
    };
  }

  /**
   * Consumes and increments the running sequence atomically when saving an invoice.
   */
  async consumeNextNumber(
    companyId: number | null,
    contractNumber: string,
    explicitSequence?: number | null,
    transaction?: Transaction,
  ): Promise<{ invoiceNumber: string; sequenceNumber: number }> {
    const { prefix, separator, formatPattern } =
      this.resolveInvoiceFormat(contractNumber);
    const cleanContract = this.sanitizeContractNumber(contractNumber);
    const txOpt = transaction ? { transaction } : {};
    const txLockOpt = transaction
      ? { transaction, lock: transaction.LOCK.UPDATE }
      : {};

    let chosenSeq: number;

    const whereClause: any = { prefix };
    if (companyId) {
      whereClause.companyId = companyId;
    } else {
      whereClause.companyId = null;
    }

    let seqRecord = await this.sequenceModel.findOne({
      where: whereClause,
      ...txLockOpt,
    });

    if (explicitSequence && explicitSequence > 0) {
      chosenSeq = explicitSequence;
      if (!seqRecord) {
        seqRecord = await this.sequenceModel.create(
          {
            companyId,
            prefix,
            currentSequence: chosenSeq,
            paddingLength: this.DEFAULT_PADDING,
            formatPattern,
          },
          txOpt,
        );
      } else if (chosenSeq >= seqRecord.currentSequence) {
        seqRecord.currentSequence = chosenSeq;
        await seqRecord.save(txOpt);
      }
    } else {
      if (!seqRecord) {
        // If not initialized, check existing invoices
        const maxInv = await this.invoiceModel.findOne({
          where: companyId ? { companyId } : {},
          order: [['sequenceNumber', 'DESC']],
          ...txOpt,
        });
        const startingSeq = maxInv && maxInv.sequenceNumber > 0 ? maxInv.sequenceNumber : 29;
        chosenSeq = startingSeq + 1;

        seqRecord = await this.sequenceModel.create(
          {
            companyId,
            prefix,
            currentSequence: chosenSeq,
            paddingLength: this.DEFAULT_PADDING,
            formatPattern,
          },
          txOpt,
        );
      } else {
        chosenSeq = seqRecord.currentSequence + 1;
        seqRecord.currentSequence = chosenSeq;
        await seqRecord.save(txOpt);
      }
    }

    const invoiceNumber = this.formatInvoiceNumber(
      prefix,
      chosenSeq,
      cleanContract,
      seqRecord.paddingLength || this.DEFAULT_PADDING,
      separator,
    );

    return {
      invoiceNumber,
      sequenceNumber: chosenSeq,
    };
  }

  /**
   * Allows setting the initial sequence manually (e.g. 30).
   */
  async setInitialSequence(
    companyId: number | null,
    sequence: number,
    prefix: string = this.DEFAULT_PREFIX,
  ): Promise<ExportInvoiceSequence> {
    const whereClause: any = { prefix };
    if (companyId) {
      whereClause.companyId = companyId;
    } else {
      whereClause.companyId = null;
    }

    let record = await this.sequenceModel.findOne({ where: whereClause });
    if (!record) {
      record = await this.sequenceModel.create({
        companyId,
        prefix,
        currentSequence: Math.max(0, sequence - 1),
        paddingLength: this.DEFAULT_PADDING,
      });
    } else {
      record.currentSequence = Math.max(0, sequence - 1);
      await record.save();
    }
    return record;
  }
}

