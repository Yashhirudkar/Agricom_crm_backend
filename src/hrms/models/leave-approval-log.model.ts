import {
  Index,
  Table,
  Column,
  Model,
  DataType,
  ForeignKey,
  BelongsTo,
  PrimaryKey,
  AutoIncrement,
  AllowNull,
  CreatedAt,
  UpdatedAt,
} from 'sequelize-typescript';
import { LeaveRequest } from './leave-request.model';
import { User } from '../../users/models/user.model';

export enum LeaveAction {
  CREATED = 'CREATED',
  HANDOVER_REQUESTED = 'HANDOVER_REQUESTED',
  HANDOVER_APPROVED = 'HANDOVER_APPROVED',
  HANDOVER_REJECTED = 'HANDOVER_REJECTED',
  HANDOVER_REMINDER_SENT = 'HANDOVER_REMINDER_SENT',
  FORWARDED_TO_HR = 'FORWARDED_TO_HR',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  ESCALATED = 'ESCALATED',
  RECALCULATED = 'RECALCULATED',
  CANCELLED_AFTER_APPROVAL = 'CANCELLED_AFTER_APPROVAL',
}

@Table({
  tableName: 'leave_approval_logs',
  timestamps: true,
})
export class LeaveApprovalLog extends Model<LeaveApprovalLog> {
  @PrimaryKey
  @AutoIncrement
  @Column({ type: DataType.INTEGER })
  declare id: number;

  @ForeignKey(() => LeaveRequest)
  @AllowNull(false)
  @Column({ type: DataType.INTEGER, onDelete: 'CASCADE' })
  declare leaveRequestId: number;

  @BelongsTo(() => LeaveRequest, { onDelete: 'CASCADE' })
  declare leaveRequest: LeaveRequest;

  @AllowNull(false)
  @Column({
    type: DataType.ENUM(
      'CREATED',
      'HANDOVER_REQUESTED',
      'HANDOVER_APPROVED',
      'HANDOVER_REJECTED',
      'HANDOVER_REMINDER_SENT',
      'FORWARDED_TO_HR',
      'APPROVED',
      'REJECTED',
      'CANCELLED',
      'ESCALATED',
      'RECALCULATED',
      'CANCELLED_AFTER_APPROVAL',
    ),
  })
  declare action: LeaveAction;

  @ForeignKey(() => User)
  @AllowNull(true)
  @Column({ type: DataType.INTEGER, onDelete: 'SET NULL' })
  declare performedBy: number;

  @BelongsTo(() => User, { foreignKey: 'performedBy', onDelete: 'SET NULL' })
  declare performer: User;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare remarks: string;

  @CreatedAt
  declare createdAt: Date;

  @UpdatedAt
  declare updatedAt: Date;
}
