import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/sequelize';
import {
  AttendanceRecord,
  AttendanceStatus,
  AttendanceState,
} from '../models/attendance-record.model';
import { Employee, EmployeeStatus } from '../../hrms/models/employee.model';
import { AttendanceGateway } from '../gateways/attendance.gateway';
import { Shift } from '../models/shift.model';
import { CompanyHrPolicy } from '../../companies/models/company-hr-policy.model';
import { Holiday } from '../../holidays/models/holiday.model';
import { HolidayCompany } from '../../holidays/models/holiday-company.model';
import { Branch } from '../../hrms/models/branch.model';
import { Op, QueryTypes } from 'sequelize';
import {
  LeaveRequest,
  LeaveRequestStatus,
} from '../../hrms/models/leave-request.model';
import { AttendancePolicyEngineService } from './attendance-policy-engine.service';

@Injectable()
export class AttendanceCronService {
  private readonly logger = new Logger(AttendanceCronService.name);

  constructor(
    @InjectModel(AttendanceRecord)
    private readonly recordModel: typeof AttendanceRecord,
    @InjectModel(Employee)
    private readonly employeeModel: typeof Employee,
    @InjectModel(Shift)
    private readonly shiftModel: typeof Shift,
    @InjectModel(CompanyHrPolicy)
    private readonly policyModel: typeof CompanyHrPolicy,
    @InjectModel(Holiday)
    private readonly holidayModel: typeof Holiday,
    @InjectModel(LeaveRequest)
    private readonly leaveRequestModel: typeof LeaveRequest,
    private readonly attendanceGateway: AttendanceGateway,
    private readonly policyEngineService: AttendancePolicyEngineService,
  ) {}

  /**
   * Returns the millisecond offset for a given IANA timezone at the current moment.
   * Used to construct timezone-aware Date objects from date+time strings without
   * relying on the server's local timezone.
   */
  private getTzOffsetMs(timezone: string): number {
    try {
      const now = new Date();
      // Get the local time in the target timezone
      const tzDate = new Date(
        now.toLocaleString('en-US', { timeZone: timezone }),
      );
      // Get the UTC time
      const utcDate = new Date(
        now.toLocaleString('en-US', { timeZone: 'UTC' }),
      );
      // Offset = TZ - UTC (positive for east of UTC like IST +05:30)
      return tzDate.getTime() - utcDate.getTime();
    } catch {
      // Fallback to IST (+05:30 = 19800000ms from UTC perspective)
      return 19800000;
    }
  }

  // Run at 2:00 AM daily
  @Cron('0 2 * * *')
  async markDailyAbsentees() {
    this.logger.log('Starting daily absent marking process...');
    const mutatedRecords: AttendanceRecord[] = [];

    try {
      // Batch prefetch entities concurrently to prevent N+1 query cascades
      const targetDateStrs: string[] = [];
      const targetDates: Date[] = [];
      for (let i = 1; i <= 3; i++) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        targetDates.push(d);
        targetDateStrs.push(
          d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        );
      }

      const sortedStrs = [...targetDateStrs].sort();
      const minDateStr = sortedStrs[0];
      const maxDateStr = sortedStrs[sortedStrs.length - 1];

      const [
        shifts,
        policies,
        holidays,
        leaves,
        existingRecords,
        activeEmployees,
      ] = await Promise.all([
        this.shiftModel.findAll(),
        this.policyModel.findAll(),
        this.holidayModel.findAll({
          where: {
            holidayDate: { [Op.in]: targetDateStrs },
            isActive: true,
          },
          include: [HolidayCompany],
        }),
        this.leaveRequestModel.findAll({
          where: {
            status: LeaveRequestStatus.APPROVED,
            fromDate: { [Op.lte]: maxDateStr },
            toDate: { [Op.gte]: minDateStr },
          },
        }),
        this.recordModel.findAll({
          where: {
            date: { [Op.in]: targetDateStrs },
          },
        }),
        this.employeeModel.findAll({
          where: {
            status: {
              [Op.in]: [
                EmployeeStatus.ACTIVE,
                EmployeeStatus.CONFIRMED,
                EmployeeStatus.PROBATION,
                EmployeeStatus.NOTICE_PERIOD,
                EmployeeStatus.ONBOARDING,
              ],
            },
          },
          include: [Branch],
        }),
      ]);

      const shiftsMap = new Map(shifts.map((s) => [s.id, s]));
      const policiesMap = new Map(policies.map((p) => [p.companyId, p]));

      const holidaySet = new Set<string>();
      for (const h of holidays) {
        const holidayCompanies = (h as any).holidayCompanies || [];
        for (const hc of holidayCompanies) {
          holidaySet.add(`${h.holidayDate}_${hc.companyId}`);
        }
      }

      const toDateOnlyStr = (val: any): string => {
        if (!val) return '';
        if (typeof val === 'string') return val.split('T')[0];
        return new Date(val).toISOString().split('T')[0];
      };

      const findApprovedLeave = (employeeId: number, dateStr: string) => {
        return leaves.find(
          (l) =>
            l.employeeId === employeeId &&
            toDateOnlyStr(l.fromDate) <= dateStr &&
            toDateOnlyStr(l.toDate) >= dateStr,
        );
      };

      const recordMap = new Map<string, AttendanceRecord>();
      for (const r of existingRecords) {
        recordMap.set(`${r.employeeId}_${r.date}`, r);
      }

      for (const targetDate of targetDates) {
        const targetDateStr = targetDate.toLocaleDateString('en-CA', {
          timeZone: 'Asia/Kolkata',
        });

        this.logger.log(
          `Processing absentee records for date: ${targetDateStr}`,
        );

        for (const employee of activeEmployees) {
          const timezone = employee.branch?.timezone || 'Asia/Kolkata';

          // Get day of week for target date in employee's timezone
          const dayOfWeekStr = targetDate.toLocaleDateString('en-US', {
            weekday: 'long',
            timeZone: timezone,
          });
          const weekdayNames = [
            'Sunday',
            'Monday',
            'Tuesday',
            'Wednesday',
            'Thursday',
            'Friday',
            'Saturday',
          ];
          const jsDay = weekdayNames.indexOf(dayOfWeekStr);

          const recordKey = `${employee.id}_${targetDateStr}`;
          const record = recordMap.get(recordKey);

          if (record) {
            // If check-in exists but no check-out, perform auto checkout
            if (record.checkInTime && !record.checkOutTime) {
              // Night Shift crossover safety: if the check-in is less than 14 hours old, skip it
              const checkInAgeMs =
                new Date().getTime() - new Date(record.checkInTime).getTime();
              const MIN_AGE_TO_AUTO_CHECKOUT = 14 * 60 * 60 * 1000; // 14 hours
              if (checkInAgeMs < MIN_AGE_TO_AUTO_CHECKOUT) {
                this.logger.log(
                  `Employee ID ${employee.id}: Check-in at ${record.checkInTime.toISOString()} is too recent (${Math.round(checkInAgeMs / 3600000)}h ago). Skipping auto-checkout for midnight crossover safety.`,
                );
                continue;
              }

              let shiftEndTime: string | null = null;
              const shift = record.shiftId
                ? shiftsMap.get(record.shiftId)
                : null;
              if (shift) {
                shiftEndTime = shift.endTime;
              } else {
                const policy = policiesMap.get(employee.companyId);
                if (policy) {
                  shiftEndTime = policy.defaultShiftEndTime;
                }
              }

              // CRITICAL: Skip auto-checkout if payroll is locked
              if (record.isPayrollLocked) {
                this.logger.log(
                  `Employee ID ${employee.id}: Payroll locked. Skipping auto-checkout.`,
                );
                continue;
              }

              const checkInTime = new Date(record.checkInTime);
              const tzOffsetMs = this.getTzOffsetMs(timezone);
              const checkOutTimeVal = new Date(
                new Date(`${targetDateStr}T${shiftEndTime}:00Z`).getTime() -
                  tzOffsetMs,
              );

              // Adjust if checkout time crosses date boundary (night shift)
              if (checkOutTimeVal.getTime() < checkInTime.getTime()) {
                checkOutTimeVal.setTime(
                  checkOutTimeVal.getTime() + 24 * 60 * 60 * 1000,
                );
              }

              // Load breaks to subtract duration
              const logs = await this.recordModel.sequelize.query<{
                timestamp: string | Date;
                actionType: string;
              }>(
                `SELECT timestamp, "actionType" FROM "attendance_logs" 
                 WHERE "attendanceRecordId" = :recordId 
                 AND "actionType" IN ('BREAK_START', 'BREAK_END')
                 ORDER BY timestamp ASC;`,
                {
                  replacements: { recordId: record.id },
                  type: QueryTypes.SELECT,
                },
              );

              let breakDurationMs = 0;
              let currentBreakStart: Date | null = null;
              for (const log of logs) {
                if (log.actionType === 'BREAK_START') {
                  currentBreakStart = new Date(log.timestamp);
                } else if (
                  log.actionType === 'BREAK_END' &&
                  currentBreakStart
                ) {
                  breakDurationMs +=
                    new Date(log.timestamp).getTime() -
                    currentBreakStart.getTime();
                  currentBreakStart = null;
                }
              }
              if (currentBreakStart) {
                // If break was left open, close it at checkOutTimeVal
                breakDurationMs +=
                  checkOutTimeVal.getTime() - currentBreakStart.getTime();
              }

              const policy = policiesMap.get(employee.companyId) || null;

              const evalResult =
                await this.policyEngineService.evaluateAttendanceStatus(
                  employee.id,
                  employee.companyId,
                  targetDateStr,
                  record.checkInTime,
                  checkOutTimeVal,
                  shift,
                  policy,
                  [],
                  timezone,
                );

              let status = evalResult.attendanceStatus;
              const totalHours = evalResult.netWorkingHours;

              // Check if employee is on approved leave to prevent ABSENT override
              const leave = findApprovedLeave(employee.id, targetDateStr);

              if (leave) {
                if (!leave.isHalfDay) {
                  status = AttendanceStatus.ON_LEAVE;
                } else if (status === AttendanceStatus.ABSENT) {
                  status = AttendanceStatus.HALF_DAY;
                }
              }

              await record.update({
                checkOutTime: checkOutTimeVal,
                totalHours,
                attendanceStatus: status,
                attendanceState: AttendanceState.CHECKED_OUT,
              });
              mutatedRecords.push(record);
              this.logger.log(
                `Employee ID ${employee.id}: Checked in but missed checkout. Auto checked-out at ${checkOutTimeVal.toISOString()} with status ${status}.`,
              );
            }
            continue;
          }

          // Check if target date was a company holiday
          const isHoliday = holidaySet.has(
            `${targetDateStr}_${employee.companyId}`,
          );

          if (isHoliday) {
            // Skip marking absent on public/company holidays
            continue;
          }

          // Check if employee is on approved leave
          const leave = findApprovedLeave(employee.id, targetDateStr);

          try {
            if (leave) {
              const status = leave.isHalfDay
                ? AttendanceStatus.HALF_DAY
                : AttendanceStatus.ON_LEAVE;
              const rec = await this.recordModel.create({
                employeeId: employee.id,
                companyId: employee.companyId,
                date: targetDateStr,
                attendanceStatus: status,
                totalHours: 0,
                overtimeHours: 0,
                lateMinutes: 0,
                shiftId: employee.shiftId || null,
              });
              mutatedRecords.push(rec);
              this.logger.log(
                `Employee ID ${employee.id} is on approved ${leave.isHalfDay ? 'half-day' : 'full-day'} leave. Marked as ${status}.`,
              );
              continue;
            }

            // Get weekly off days configuration
            let weeklyOffDays = [0, 6];
            const shift = employee.shiftId
              ? shiftsMap.get(employee.shiftId)
              : null;
            if (shift) {
              weeklyOffDays = shift.weeklyOffDays;
            } else {
              const policy = policiesMap.get(employee.companyId);
              if (policy) {
                weeklyOffDays = policy.weeklyOffDays;
              }
            }

            const isWeeklyOff = weeklyOffDays.includes(jsDay);

            if (isWeeklyOff) {
              // Create a WEEK_OFF record
              const rec = await this.recordModel.create({
                employeeId: employee.id,
                companyId: employee.companyId,
                date: targetDateStr,
                attendanceStatus: AttendanceStatus.WEEK_OFF,
                totalHours: 0,
                overtimeHours: 0,
                lateMinutes: 0,
                shiftId: employee.shiftId || null,
              });
              mutatedRecords.push(rec);
            } else {
              // Create an ABSENT record
              const rec = await this.recordModel.create({
                employeeId: employee.id,
                companyId: employee.companyId,
                date: targetDateStr,
                attendanceStatus: AttendanceStatus.ABSENT,
                totalHours: 0,
                overtimeHours: 0,
                lateMinutes: 0,
                shiftId: employee.shiftId || null,
              });
              mutatedRecords.push(rec);
            }
          } catch (error: any) {
            if (error.name !== 'SequelizeUniqueConstraintError') {
              this.logger.error(
                `Error creating attendance record for employee ${employee.id} on date ${targetDateStr}`,
                error,
              );
            }
          }
        }
      }

      // Emit socket updates, batching if more than 5 records per company
      const companyRecordsMap = new Map<number, AttendanceRecord[]>();
      for (const rec of mutatedRecords) {
        if (!companyRecordsMap.has(rec.companyId)) {
          companyRecordsMap.set(rec.companyId, []);
        }
        companyRecordsMap.get(rec.companyId).push(rec);
      }

      for (const [companyId, records] of companyRecordsMap.entries()) {
        if (records.length > 5) {
          try {
            this.attendanceGateway.emitBatchUpdate(records, companyId);
          } catch (err) {
            this.logger.error(
              `Failed to emit batch socket update for Company ${companyId}`,
              err,
            );
          }
        } else {
          for (const record of records) {
            try {
              this.attendanceGateway.emitAttendanceUpdate(
                'cron_update',
                record,
              );
            } catch (err) {
              this.logger.error(
                `Failed to emit individual socket update for Employee ${record.employeeId}`,
                err,
              );
            }
          }
        }
      }

      this.logger.log('Absent marking process completed successfully.');
    } catch (error) {
      this.logger.error('Failed to execute absent marking cron job', error);
    }
  }

  /**
   * Periodic cron job running every 5 minutes to automatically check out employees
   * 1 hour after their Office End Time if they forgot to check out.
   */
  @Cron('*/5 * * * *')
  async processAutoCheckout() {
    try {
      // Find active records with open check-ins
      const openRecords = await this.recordModel.findAll({
        where: {
          checkInTime: { [Op.ne]: null },
          checkOutTime: null,
          attendanceState: {
            [Op.in]: [AttendanceState.WORKING, AttendanceState.ON_BREAK],
          },
          isPayrollLocked: false,
        },
      });

      if (openRecords.length === 0) {
        return;
      }

      // Batch prefetch shifts and policies
      const shifts = await this.shiftModel.findAll();
      const shiftsMap = new Map(shifts.map((s) => [s.id, s]));

      const policies = await this.policyModel.findAll();
      const policiesMap = new Map(policies.map((p) => [p.companyId, p]));

      const employeeIds = [...new Set(openRecords.map((r) => r.employeeId))];
      const employees = await this.employeeModel.findAll({
        where: { id: { [Op.in]: employeeIds } },
        include: [Branch],
      });
      const employeesMap = new Map(employees.map((e) => [e.id, e]));

      const mutatedRecords: AttendanceRecord[] = [];
      const now = new Date();

      for (const record of openRecords) {
        const employee = employeesMap.get(record.employeeId);
        if (!employee) continue;

        const timezone = employee.branch?.timezone || 'Asia/Kolkata';

        // Current time in employee timezone
        const todayDateStr = now.toLocaleDateString('en-CA', {
          timeZone: timezone,
        });
        const currentTimeStr = now.toLocaleTimeString('en-US', {
          hour12: false,
          timeZone: timezone,
        });
        const [currH, currM] = currentTimeStr.split(':').map(Number);
        const currentMins = currH * 60 + currM;

        // Determine shift end time
        const shift = record.shiftId ? shiftsMap.get(record.shiftId) : null;
        const policy = policiesMap.get(employee.companyId);

        let shiftEndTimeStr = '18:00';
        if (shift?.endTime) {
          shiftEndTimeStr = shift.endTime;
        } else if (policy?.defaultShiftEndTime) {
          shiftEndTimeStr = policy.defaultShiftEndTime;
        }

        // Calculate 1 hour post Office End Time threshold
        const shiftEndMins = this.policyEngineService.timeStrToMinutes(
          shiftEndTimeStr,
          '18:00',
        );
        let autoCheckoutThresholdMins = shiftEndMins + 60; // 1 hour post shift end

        if (policy?.autoCheckoutTime && policy.autoCheckoutTime !== '23:59') {
          const customAutoMins = this.policyEngineService.timeStrToMinutes(
            policy.autoCheckoutTime,
            '23:59',
          );
          autoCheckoutThresholdMins = Math.min(
            autoCheckoutThresholdMins,
            customAutoMins,
          );
        }

        const isPastDate = record.date < todayDateStr;
        const isPastThresholdToday =
          record.date === todayDateStr &&
          currentMins >= autoCheckoutThresholdMins;

        if (isPastDate || isPastThresholdToday) {
          // Night shift safety: if check-in is less than 2 hours old, skip
          const checkInAgeMs =
            now.getTime() - new Date(record.checkInTime).getTime();
          if (checkInAgeMs < 2 * 60 * 60 * 1000) {
            continue;
          }

          const tzOffsetMs = this.getTzOffsetMs(timezone);
          const checkOutTimeVal = new Date(
            new Date(`${record.date}T${shiftEndTimeStr}:00Z`).getTime() -
              tzOffsetMs,
          );

          // Make sure checkOutTimeVal is not before checkInTime
          const checkInTime = new Date(record.checkInTime);
          if (checkOutTimeVal.getTime() <= checkInTime.getTime()) {
            checkOutTimeVal.setTime(checkInTime.getTime() + 60 * 1000);
          }

          // If employee was ON_BREAK, close open break log at checkOutTimeVal
          if (record.attendanceState === AttendanceState.ON_BREAK) {
            try {
              await this.recordModel.sequelize.query(
                `INSERT INTO "attendance_logs" ("employeeId", "attendanceRecordId", "actionType", "timestamp", "metadata", "createdAt")
                 VALUES (:employeeId, :recordId, 'BREAK_END', :timestamp, :metadata, NOW());`,
                {
                  replacements: {
                    employeeId: employee.id,
                    recordId: record.id,
                    timestamp: checkOutTimeVal,
                    metadata: JSON.stringify({
                      autoClosed: true,
                      reason: 'Closed open break at auto checkout',
                    }),
                  },
                  type: QueryTypes.INSERT,
                },
              );
            } catch (breakLogErr) {
              this.logger.error(
                `Failed to close open break for employee ${employee.id}`,
                breakLogErr,
              );
            }
          }

          // Evaluate policy status
          const evalResult =
            await this.policyEngineService.evaluateAttendanceStatus(
              employee.id,
              employee.companyId,
              record.date,
              record.checkInTime,
              checkOutTimeVal,
              shift,
              policy || null,
              [],
              timezone,
            );

          // Update record: force overtimeHours = 0 for auto-checkout
          await record.update({
            checkOutTime: checkOutTimeVal,
            totalHours: evalResult.netWorkingHours,
            overtimeHours: 0,
            attendanceStatus: evalResult.attendanceStatus,
            attendanceState: AttendanceState.CHECKED_OUT,
          });

          // Log auto checkout audit event
          const triggerLocalTimeStr = now.toLocaleTimeString('en-US', {
            hour12: true,
            timeZone: timezone,
          });
          const recordedCheckoutTimeStr = checkOutTimeVal.toLocaleTimeString(
            'en-US',
            {
              hour12: true,
              timeZone: timezone,
            },
          );

          try {
            await this.recordModel.sequelize.query(
              `INSERT INTO "attendance_logs" ("employeeId", "attendanceRecordId", "actionType", "timestamp", "metadata", "createdAt")
               VALUES (:employeeId, :recordId, 'CHECK_OUT', :timestamp, :metadata, NOW());`,
              {
                replacements: {
                  employeeId: employee.id,
                  recordId: record.id,
                  timestamp: checkOutTimeVal,
                  metadata: JSON.stringify({
                    reason: 'System auto checkout due to missed checkout',
                    triggeredAt: triggerLocalTimeStr,
                    recordedCheckoutTime: recordedCheckoutTimeStr,
                  }),
                },
                type: QueryTypes.INSERT,
              },
            );
          } catch (logErr) {
            this.logger.error(
              `Failed to create auto checkout audit log for employee ${employee.id}`,
              logErr,
            );
          }

          mutatedRecords.push(record);
          this.logger.log(
            `Employee ID ${employee.id}: Auto checked-out (triggered at ${triggerLocalTimeStr}, recorded checkOutTime: ${checkOutTimeVal.toISOString()}).`,
          );
        }
      }

      // Emit WebSocket updates
      for (const record of mutatedRecords) {
        try {
          this.attendanceGateway.emitAttendanceUpdate('auto_checkout', record);
        } catch (err) {
          this.logger.error(
            `Failed to emit auto checkout socket update for employee ${record.employeeId}`,
            err,
          );
        }
      }
    } catch (error) {
      this.logger.error('Failed to execute auto checkout cron job', error);
    }
  }
}
