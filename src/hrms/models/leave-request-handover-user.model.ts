import {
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
  Index,
  Default,
} from 'sequelize-typescript';
import { LeaveRequest } from './leave-request.model';
import { User } from '../../users/models/user.model';
import { Employee } from './employee.model';

export enum HandoverApprovalStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

@Table({
  tableName: 'leave_request_handover_users',
  timestamps: true,
  indexes: [
    { fields: ['leaveRequestId', 'userId'], unique: true },
    { fields: ['userId'] },
    { fields: ['userId', 'status'] },
    { fields: ['leaveRequestId', 'status'] },
  ],
})
export class LeaveRequestHandoverUser extends Model<LeaveRequestHandoverUser> {
  @PrimaryKey
  @AutoIncrement
  @Column({ type: DataType.INTEGER })
  declare id: number;

  @ForeignKey(() => LeaveRequest)
  @AllowNull(false)
  @Index
  @Column({ type: DataType.INTEGER, onDelete: 'CASCADE' })
  declare leaveRequestId: number;

  @BelongsTo(() => LeaveRequest, { onDelete: 'CASCADE' })
  declare leaveRequest: LeaveRequest;

  @ForeignKey(() => User)
  @AllowNull(false)
  @Index
  @Column({ type: DataType.INTEGER, onDelete: 'CASCADE' })
  declare userId: number;

  @BelongsTo(() => User, {
    foreignKey: 'userId',
    as: 'user',
    onDelete: 'CASCADE',
  })
  declare user: User;

  @ForeignKey(() => Employee)
  @AllowNull(true)
  @Column({ type: DataType.INTEGER, onDelete: 'SET NULL' })
  declare employeeId: number | null;

  @BelongsTo(() => Employee, {
    foreignKey: 'employeeId',
    as: 'employee',
    onDelete: 'SET NULL',
  })
  declare employee?: Employee;

  @Default(HandoverApprovalStatus.PENDING)
  @AllowNull(false)
  @Column({
    type: DataType.ENUM('PENDING', 'APPROVED', 'REJECTED'),
  })
  declare status: HandoverApprovalStatus;

  @AllowNull(true)
  @Column({ type: DataType.DATE })
  declare approvedAt: Date | null;

  @AllowNull(true)
  @Column({ type: DataType.DATE })
  declare rejectedAt: Date | null;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare rejectionReason: string | null;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare remarks: string | null;

  @AllowNull(true)
  @Column({ type: DataType.DATE })
  declare lastReminderSentAt: Date | null;

  @ForeignKey(() => User)
  @AllowNull(true)
  @Column({ type: DataType.INTEGER, onDelete: 'SET NULL' })
  declare assignedBy: number | null;

  @BelongsTo(() => User, {
    foreignKey: 'assignedBy',
    as: 'assignedByUser',
    onDelete: 'SET NULL',
  })
  declare assignedByUser?: User;

  @AllowNull(false)
  @Column({ type: DataType.DATE, defaultValue: DataType.NOW })
  declare assignedAt: Date;

  @CreatedAt
  declare createdAt: Date;

  @UpdatedAt
  declare updatedAt: Date;
}
