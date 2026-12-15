import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsEnum,
  IsDateString,
  IsArray,
  ArrayMinSize,
  ArrayUnique,
  IsInt,
  ValidateNested,
} from 'class-validator';
import { Type, Transform, plainToInstance } from 'class-transformer';

export class HandoverEmployeeDto {
  @IsOptional()
  @Transform(({ value }) =>
    value !== undefined && value !== null && value !== ''
      ? Number(value)
      : undefined,
  )
  @IsInt()
  employeeId?: number;

  @IsOptional()
  @IsString()
  employeeCode?: string;

  @IsString()
  @IsNotEmpty({ message: 'Work handover Employee Name is required' })
  employeeName: string;

  @IsOptional()
  @Transform(({ value }) =>
    value !== undefined && value !== null && value !== ''
      ? Number(value)
      : undefined,
  )
  @IsInt()
  userId?: number;
}

export class ApplyLeaveDto {
  @Transform(({ value }) => Number(value))
  @IsNumber()
  @IsNotEmpty()
  leaveTypeId: number;

  @IsDateString()
  @IsNotEmpty()
  fromDate: string;

  @IsDateString()
  @IsNotEmpty()
  toDate: string;

  @Transform(
    ({ value }) =>
      value === 'true' || value === true || value === 1 || value === '1',
  )
  @IsBoolean()
  @IsOptional()
  isHalfDay?: boolean;

  @IsEnum(['FIRST_HALF', 'SECOND_HALF'])
  @IsOptional()
  halfDayType?: string;

  @IsString()
  @IsOptional()
  reason?: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (!value) return [];
    if (Array.isArray(value)) return value.map(Number).filter((n) => !isNaN(n));
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
          return parsed.map(Number).filter((n) => !isNaN(n));
        }
      } catch {
        return value
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => !isNaN(n));
      }
    }
    const num = Number(value);
    return isNaN(num) ? [] : [num];
  })
  @IsArray()
  @ArrayUnique({
    message: 'Duplicate work handover employees are not allowed',
  })
  @IsInt({ each: true })
  handoverUserIds?: number[];

  @IsOptional()
  @Transform(({ value }) => {
    if (!value) return undefined;
    let rawArray = value;
    if (typeof value === 'string') {
      try {
        rawArray = JSON.parse(value);
      } catch {
        return undefined;
      }
    }
    if (!Array.isArray(rawArray)) return undefined;
    return plainToInstance(HandoverEmployeeDto, rawArray);
  })
  @IsArray()
  @ArrayMinSize(1, {
    message: 'Minimum 1 employee is required for work handover',
  })
  @ValidateNested({ each: true })
  @Type(() => HandoverEmployeeDto)
  handoverEmployees?: HandoverEmployeeDto[];
}

export class HandoverApproveDto {
  @IsString()
  @IsOptional()
  remarks?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  employeeId?: number;

  @IsOptional()
  @IsString()
  employeeCode?: string;

  @IsOptional()
  @IsString()
  employeeName?: string;
}

export class HandoverRejectDto {
  @IsString()
  @IsNotEmpty({ message: 'Rejection reason is mandatory' })
  reason: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  employeeId?: number;

  @IsOptional()
  @IsString()
  employeeCode?: string;

  @IsOptional()
  @IsString()
  employeeName?: string;
}

export class GetHandoverRequestsFilterDto {
  @IsEnum(['PENDING', 'HISTORY', 'ALL'])
  @IsOptional()
  tab?: 'PENDING' | 'HISTORY' | 'ALL';

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;
}

export class ApproveLeaveDto {
  @IsString()
  @IsOptional()
  remarks?: string;
}

export class RejectLeaveDto {
  @IsString()
  @IsNotEmpty()
  reason: string;
}

export class CancelApprovedLeaveDto {
  @IsString()
  @IsNotEmpty({ message: 'Cancellation reason is mandatory' })
  reason: string;
}

export class CancelLeaveDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class GetLeaveRequestsFilterDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;

  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  employeeId?: number;

  @IsEnum([
    'PENDING',
    'PENDING_HANDOVER',
    'PENDING_HR_APPROVAL',
    'APPROVED',
    'REJECTED',
    'CANCELLED',
    'CANCELLED_AFTER_APPROVAL',
  ])
  @IsOptional()
  status?: string;

  @IsDateString()
  @IsOptional()
  startDate?: string;

  @IsDateString()
  @IsOptional()
  endDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  leaveTypeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  branchId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  departmentId?: number;

  @IsOptional()
  @IsString()
  month?: string;
}

export class GetPaginatedLeaveRequestsDto {
  /** Tab: PENDING or HISTORY (APPROVED | REJECTED | CANCELLED) */
  @IsEnum(['PENDING', 'HISTORY'])
  @IsOptional()
  tab?: 'PENDING' | 'HISTORY';

  /** Opaque base64url-encoded cursor from previous page */
  @IsOptional()
  @IsString()
  cursor?: string;

  /** Page size, server enforces max=50, default=30 */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;
}
