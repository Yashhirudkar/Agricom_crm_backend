import {
  Injectable,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { QueryTypes } from 'sequelize';
import { MonthlyTarget } from './models/monthly-target.model';
import { SalesContract } from '../sales-contracts/models/sales-contract.model';
import { CreateMonthlyTargetDto } from './dto/create-monthly-target.dto';
import { NotificationsGateway } from '../notifications/gateways/notifications.gateway';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

@Injectable()
export class MonthlyTargetsService {
  private readonly logger = new Logger(MonthlyTargetsService.name);

  constructor(
    @InjectModel(MonthlyTarget)
    private readonly monthlyTargetModel: typeof MonthlyTarget,
    @InjectModel(SalesContract)
    private readonly salesContractModel: typeof SalesContract,
    private readonly notificationsGateway: NotificationsGateway,
  ) {}

  /**
   * Dynamically calculate Completed MT for a user in a specific month and year.
   * Completed MT = SUM of Total Qty (MT) of all non-Cancelled Sales Contracts
   * belonging to that user (via the linked Enquiry's creator when converted from
   * an Enquiry, or the Sales Contract's creator for direct contracts) within
   * that month and year.
   */
  async calculateCompletedMT(
    userId: number,
    month: number,
    year: number,
  ): Promise<number> {
    const result: any[] = await this.salesContractModel.sequelize.query(
      `
      SELECT COALESCE(SUM(sc.total_quantity), 0) AS "completedMT"
      FROM sales_contracts sc
      LEFT JOIN enquiries e ON e.id::text = sc.enquiry_id::text
      WHERE COALESCE(e.created_by, sc.created_by) = :userId
        AND COALESCE(sc.status, '') != 'Cancelled'
        AND EXTRACT(MONTH FROM COALESCE(sc.contract_date, (sc.created_at AT TIME ZONE 'Asia/Kolkata')::date)) = :month
        AND EXTRACT(YEAR FROM COALESCE(sc.contract_date, (sc.created_at AT TIME ZONE 'Asia/Kolkata')::date)) = :year
      `,
      {
        replacements: { userId, month, year },
        type: 'SELECT',
      },
    );

    const val = result?.[0]?.completedMT;
    return val ? parseFloat(val) : 0;
  }

  /**
   * Resolve the current month (1-12) and year in IST ('Asia/Kolkata')
   * so monthly resets trigger promptly at midnight on the 1st of every month.
   */
  private getCurrentISTMonthYear(): { month: number; year: number } {
    const todayStr = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    }); // YYYY-MM-DD
    const [yearStr, monthStr] = todayStr.split('-');
    return {
      year: parseInt(yearStr, 10),
      month: parseInt(monthStr, 10),
    };
  }

  /**
   * Get current or specific month target and stats for the logged-in sales user.
   */
  async getTargetWithStats(
    userId: number,
    month?: number,
    year?: number,
  ) {
    const istNow = this.getCurrentISTMonthYear();
    const resolvedMonth = month || istNow.month;
    const resolvedYear = year || istNow.year;

    const [target, completedMT] = await Promise.all([
      this.monthlyTargetModel.findOne({
        where: {
          userId,
          month: resolvedMonth,
          year: resolvedYear,
        },
      }),
      this.calculateCompletedMT(userId, resolvedMonth, resolvedYear),
    ]);

    return this.formatTargetWithStats(
      target,
      completedMT,
      resolvedMonth,
      resolvedYear,
    );
  }

  private formatTargetWithStats(
    target: MonthlyTarget | null,
    completedMT: number,
    resolvedMonth: number,
    resolvedYear: number,
  ) {
    const targetMT = target ? parseFloat(target.targetMT as any) : 0;
    const isValidLockedTarget = Boolean(
      target && Number.isFinite(targetMT) && targetMT > 0 && target.isLocked,
    );
    // Over-achievement rule: Remaining MT must never become negative
    const remainingMT = targetMT > 0 ? Math.max(0, targetMT - completedMT) : 0;
    const progressPercentage =
      targetMT > 0 ? Math.round((completedMT / targetMT) * 100) : 0;

    const monthName = MONTH_NAMES[resolvedMonth - 1] || `Month ${resolvedMonth}`;

    return {
      hasTarget: isValidLockedTarget,
      target: isValidLockedTarget
        ? {
            id: target!.id,
            userId: target!.userId,
            month: target!.month,
            year: target!.year,
            targetMT: targetMT,
            isLocked: target!.isLocked,
            createdAt: target!.createdAt,
            updatedAt: target!.updatedAt,
          }
        : null,
      stats: {
        targetMT: targetMT,
        completedMT: Number(completedMT.toFixed(2)),
        remainingMT: Number(remainingMT.toFixed(2)),
        progressPercentage,
        isOverAchieved: targetMT > 0 && completedMT > targetMT,
        month: resolvedMonth,
        year: resolvedYear,
        monthName,
      },
    };
  }

  /**
   * Set monthly target. Can only be set once per month per sales user.
   * Once confirmed/saved, permanently locked and cannot be edited.
   */
  async createTarget(userId: number, dto: CreateMonthlyTargetDto) {
    const istNow = this.getCurrentISTMonthYear();
    const month = dto.month || istNow.month;
    const year = dto.year || istNow.year;

    // Check if target already exists for this month/year
    const existing = await this.monthlyTargetModel.findOne({
      where: { userId, month, year },
      attributes: ['id'],
      raw: true,
    });

    if (existing) {
      const monthName = MONTH_NAMES[month - 1] || `Month ${month}`;
      throw new BadRequestException(
        `Monthly target for ${monthName} ${year} has already been set and cannot be modified.`,
      );
    }

    const [created, completedMT] = await Promise.all([
      this.monthlyTargetModel.create({
        userId,
        month,
        year,
        targetMT: dto.targetMT,
        isLocked: true,
      }),
      this.calculateCompletedMT(userId, month, year),
    ]);

    this.logger.log(
      `[MonthlyTargetsService] User ${userId} set target ${dto.targetMT} MT for ${month}/${year}`,
    );

    // Notify user's clients in real-time
    try {
      this.notificationsGateway.emitToUser(userId, 'sales-target:updated', {
        month,
        year,
        action: 'target_created',
      });
    } catch (err) {
      this.logger.warn(`Failed to emit sales-target:updated: ${err.message}`);
    }

    return this.formatTargetWithStats(created, completedMT, month, year);
  }

  /**
   * Get all historical monthly targets for the sales user.
   */
  async getHistory(userId: number) {
    const [targets, monthlyRows] = await Promise.all([
      this.monthlyTargetModel.findAll({
        where: { userId },
        order: [
          ['year', 'DESC'],
          ['month', 'DESC'],
        ],
      }),
      this.salesContractModel.sequelize.query<{
        month: string | number;
        year: string | number;
        completedMT: string;
      }>(
        `
        SELECT
          EXTRACT(MONTH FROM COALESCE(sc.contract_date, (sc.created_at AT TIME ZONE 'Asia/Kolkata')::date))::int AS month,
          EXTRACT(YEAR FROM COALESCE(sc.contract_date, (sc.created_at AT TIME ZONE 'Asia/Kolkata')::date))::int AS year,
          COALESCE(SUM(sc.total_quantity), 0) AS "completedMT"
        FROM sales_contracts sc
        LEFT JOIN enquiries e ON e.id = sc.enquiry_id
        WHERE COALESCE(e.created_by, sc.created_by) = :userId
          AND COALESCE(sc.status, '') != 'Cancelled'
        GROUP BY 1, 2
        `,
        {
          replacements: { userId },
          type: QueryTypes.SELECT,
        },
      ) as Promise<Array<{ month: number; year: number; completedMT: string | number }>>,
    ]);

    const completedByMonthYear = new Map<string, number>();
    for (const row of monthlyRows || []) {
      const m = Number(row.month);
      const y = Number(row.year);
      completedByMonthYear.set(
        `${y}-${m}`,
        row.completedMT ? parseFloat(String(row.completedMT)) : 0,
      );
    }

    return targets.map((t) => {
      const completedMT =
        completedByMonthYear.get(`${t.year}-${t.month}`) ?? 0;
      const targetMT = parseFloat(t.targetMT as any);
      const remainingMT = Math.max(0, targetMT - completedMT);
      const progressPercentage =
        targetMT > 0 ? Math.round((completedMT / targetMT) * 100) : 0;
      const monthName = MONTH_NAMES[t.month - 1] || `Month ${t.month}`;

      return {
        id: t.id,
        month: t.month,
        year: t.year,
        monthName,
        targetMT,
        completedMT: Number(completedMT.toFixed(2)),
        remainingMT: Number(remainingMT.toFixed(2)),
        progressPercentage,
        isOverAchieved: completedMT > targetMT,
        isLocked: t.isLocked,
        createdAt: t.createdAt,
      };
    });
  }
}

