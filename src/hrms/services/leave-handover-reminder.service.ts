import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/sequelize';
import { Op } from 'sequelize';
import {
  LeaveRequest,
  LeaveRequestStatus,
} from '../models/leave-request.model';
import {
  LeaveRequestHandoverUser,
  HandoverApprovalStatus,
} from '../models/leave-request-handover-user.model';
import {
  LeaveApprovalLog,
  LeaveAction,
} from '../models/leave-approval-log.model';
import { Employee } from '../models/employee.model';
import { LeaveType } from '../models/leave-type.model';
import { User } from '../../users/models/user.model';
import {
  NotificationsService,
  NotificationType,
} from '../../notifications/services/notifications.service';

function toDateOnlyStr(value: Date | string | any): string {
  if (!value) return '';
  if (typeof value === 'string') return value.split('T')[0];
  return new Date(value).toISOString().split('T')[0];
}

@Injectable()
export class LeaveHandoverReminderService {
  private readonly logger = new Logger(LeaveHandoverReminderService.name);

  constructor(
    @InjectModel(LeaveRequestHandoverUser)
    private readonly handoverUserModel: typeof LeaveRequestHandoverUser,
    @InjectModel(LeaveApprovalLog)
    private readonly leaveApprovalLogModel: typeof LeaveApprovalLog,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Runs every hour to send reminders to work handover employees
   * who have not acted within 24 hours of assignment (and at most once per 24h).
   */
  @Cron('0 * * * *')
  async sendPendingHandoverReminders(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    let sentCount = 0;

    try {
      const pendingHandovers = await this.handoverUserModel.findAll({
        where: {
          status: HandoverApprovalStatus.PENDING,
          assignedAt: { [Op.lte]: cutoff },
          [Op.or]: [
            { lastReminderSentAt: null },
            { lastReminderSentAt: { [Op.lte]: cutoff } },
          ],
        },
        include: [
          {
            model: LeaveRequest,
            required: true,
            where: { status: LeaveRequestStatus.PENDING_HANDOVER },
            include: [
              {
                model: Employee,
                attributes: ['id', 'firstName', 'lastName'],
              },
              {
                model: LeaveType,
                attributes: ['id', 'name'],
              },
            ],
          },
          {
            model: User,
            as: 'user',
            attributes: ['id', 'name', 'isActive'],
            required: true,
            where: { isActive: true },
          },
          {
            model: Employee,
            as: 'employee',
            attributes: ['id', 'firstName', 'lastName'],
            required: false,
          },
        ],
      });

      for (const handover of pendingHandovers) {
        const leaveRequest = handover.leaveRequest;
        if (!leaveRequest) continue;

        const applicant = leaveRequest.employee;
        const applicantName = applicant
          ? `${applicant.firstName || ''} ${applicant.lastName || ''}`.trim()
          : 'An employee';
        const fromDateStr = toDateOnlyStr(leaveRequest.fromDate);
        const toDateStr = toDateOnlyStr(leaveRequest.toDate);
        const leaveTypeName = leaveRequest.leaveType?.name || 'Leave';

        const recipientName = handover.employee
          ? `${handover.employee.firstName || ''} ${handover.employee.lastName || ''}`.trim()
          : handover.user?.name || `User #${handover.userId}`;

        try {
          await this.notificationsService.createNotification({
            recipients: [handover.userId],
            type: NotificationType.HR,
            referenceType: 'leave_handover_reminder',
            referenceId: leaveRequest.id,
            title: '⏰ Reminder: Work Handover Approval Pending',
            payload: {
              message: `Reminder: ${applicantName}'s ${leaveTypeName} request (${fromDateStr} to ${toDateStr}) has been awaiting your work handover approval for over 24 hours.`,
              url: `/my-leaves?tab=HANDOVER&requestId=${leaveRequest.id}`,
              entityType: 'LEAVE_REQUEST',
            },
            category: 'LEAVE',
            companyId: leaveRequest.companyId,
            skipAdminCopy: true,
          });

          await handover.update({ lastReminderSentAt: new Date() });

          await this.leaveApprovalLogModel.create({
            leaveRequestId: leaveRequest.id,
            action: LeaveAction.HANDOVER_REMINDER_SENT,
            performedBy: null,
            remarks: `24-hour reminder sent to ${recipientName}`,
          });

          sentCount++;
        } catch (err) {
          this.logger.error(
            `Failed to send 24h handover reminder for handoverId=${handover.id}:`,
            err,
          );
        }
      }
    } catch (err) {
      this.logger.error('Error in sendPendingHandoverReminders:', err);
    }

    return sentCount;
  }
}
