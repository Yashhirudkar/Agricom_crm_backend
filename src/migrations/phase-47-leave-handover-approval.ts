import { QueryInterface } from 'sequelize';

export const phase = '124';
export const name = 'Multi-level work handover approval workflow';

async function getEnumTypeName(
  queryInterface: QueryInterface,
  tableName: string,
  columnName: string,
  fallback: string,
): Promise<string> {
  const [rows] = (await queryInterface.sequelize.query(
    `SELECT udt_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = :tableName AND column_name = :columnName
     LIMIT 1;`,
    { replacements: { tableName, columnName } },
  )) as [Array<{ udt_name: string }>, unknown];
  return rows?.[0]?.udt_name || fallback;
}

export async function up(queryInterface: QueryInterface): Promise<void> {
  const seq = queryInterface.sequelize;

  // Enum alterations must commit outside the transaction that references new enum values (e.g. partial indexes)
  const leaveStatusEnum = await getEnumTypeName(
    queryInterface,
    'leave_requests',
    'status',
    'enum_leave_requests_status',
  );
  for (const val of ['PENDING_HANDOVER', 'PENDING_HR_APPROVAL']) {
    await seq.query(
      `ALTER TYPE "${leaveStatusEnum}" ADD VALUE IF NOT EXISTS '${val}';`,
    );
  }

  const leaveActionEnum = await getEnumTypeName(
    queryInterface,
    'leave_approval_logs',
    'action',
    'enum_leave_approval_logs_action',
  );
  for (const val of [
    'HANDOVER_REQUESTED',
    'HANDOVER_APPROVED',
    'HANDOVER_REJECTED',
    'HANDOVER_REMINDER_SENT',
    'FORWARDED_TO_HR',
  ]) {
    await seq.query(
      `ALTER TYPE "${leaveActionEnum}" ADD VALUE IF NOT EXISTS '${val}';`,
    );
  }

  const transaction = await seq.transaction();
  try {
    await seq.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (
           SELECT 1 FROM pg_type WHERE typname = 'enum_leave_request_handover_users_status'
         ) THEN
           CREATE TYPE "enum_leave_request_handover_users_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
         END IF;
       END $$;`,
      { transaction },
    );

    await seq.query(
      `ALTER TABLE leave_request_handover_users
         ADD COLUMN IF NOT EXISTS "employeeId" INTEGER NULL REFERENCES employees(id) ON DELETE SET NULL,
         ADD COLUMN IF NOT EXISTS "status" "enum_leave_request_handover_users_status" NOT NULL DEFAULT 'PENDING',
         ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMPTZ NULL,
         ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMPTZ NULL,
         ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT NULL,
         ADD COLUMN IF NOT EXISTS "remarks" TEXT NULL,
         ADD COLUMN IF NOT EXISTS "lastReminderSentAt" TIMESTAMPTZ NULL;`,
      { transaction },
    );

    // Best-effort backfill of employeeId from employees matching userId & leaveRequest.companyId
    await seq.query(
      `UPDATE leave_request_handover_users h
       SET "employeeId" = e.id
       FROM leave_requests lr
       JOIN employees e ON e."companyId" = lr."companyId"
       WHERE h."leaveRequestId" = lr.id
         AND h."userId" = e."userId"
         AND h."employeeId" IS NULL;`,
      { transaction },
    );

    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_handover_user_status
       ON leave_request_handover_users ("userId", status);`,
      { transaction },
    );

    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_handover_req_status
       ON leave_request_handover_users ("leaveRequestId", status);`,
      { transaction },
    );

    // Update cursor partial indexes so HR Pending tab shows PENDING & PENDING_HR_APPROVAL,
    // and History tab excludes PENDING_HANDOVER & PENDING_HR_APPROVAL
    await seq.query(`DROP INDEX IF EXISTS idx_lr_company_pending_cursor;`, {
      transaction,
    });
    await seq.query(`DROP INDEX IF EXISTS idx_lr_company_history_cursor;`, {
      transaction,
    });

    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_company_pending_cursor
       ON leave_requests ("companyId", "createdAt" DESC, id DESC)
       WHERE status IN ('PENDING', 'PENDING_HR_APPROVAL');`,
      { transaction },
    );

    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_company_history_cursor
       ON leave_requests ("companyId", "createdAt" DESC, id DESC)
       WHERE status IN ('APPROVED', 'REJECTED', 'CANCELLED', 'CANCELLED_AFTER_APPROVAL');`,
      { transaction },
    );

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  const seq = queryInterface.sequelize;
  const transaction = await seq.transaction();
  try {
    await seq.query(`DROP INDEX IF EXISTS idx_lr_company_pending_cursor;`, {
      transaction,
    });
    await seq.query(`DROP INDEX IF EXISTS idx_lr_company_history_cursor;`, {
      transaction,
    });
    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_company_pending_cursor
       ON leave_requests ("companyId", "createdAt" DESC, id DESC)
       WHERE status = 'PENDING';`,
      { transaction },
    );
    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_lr_company_history_cursor
       ON leave_requests ("companyId", "createdAt" DESC, id DESC)
       WHERE status <> 'PENDING';`,
      { transaction },
    );

    await seq.query(`DROP INDEX IF EXISTS idx_lr_handover_user_status;`, {
      transaction,
    });
    await seq.query(`DROP INDEX IF EXISTS idx_lr_handover_req_status;`, {
      transaction,
    });

    await seq.query(
      `ALTER TABLE leave_request_handover_users
         DROP COLUMN IF EXISTS "lastReminderSentAt",
         DROP COLUMN IF EXISTS "remarks",
         DROP COLUMN IF EXISTS "rejectionReason",
         DROP COLUMN IF EXISTS "rejectedAt",
         DROP COLUMN IF EXISTS "approvedAt",
         DROP COLUMN IF EXISTS "status",
         DROP COLUMN IF EXISTS "employeeId";`,
      { transaction },
    );

    await seq.query(
      `DROP TYPE IF EXISTS "enum_leave_request_handover_users_status";`,
      { transaction },
    );

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}
