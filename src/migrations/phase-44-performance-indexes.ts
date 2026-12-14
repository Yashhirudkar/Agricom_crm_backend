import { QueryInterface } from 'sequelize';

export const phase = '121';
export const name = 'Backend performance indexes';

async function createIndexSafe(
  queryInterface: QueryInterface,
  sql: string,
): Promise<void> {
  try {
    await queryInterface.sequelize.query(sql);
  } catch (err: any) {
    // Log and continue so missing optional tables/columns in partial schemas do not block startup
    console.warn(
      `[phase-44-performance-indexes] Skipping index (${err?.message || err}): ${sql}`,
    );
  }
}

export async function up(queryInterface: QueryInterface): Promise<void> {
  const seq = queryInterface.sequelize;

  // Enable pg_trgm if privileges permit (used for fast ILIKE '%text%' GIN indexes)
  let hasTrgm = false;
  try {
    await seq.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm;`);
    hasTrgm = true;
  } catch {
    hasTrgm = false;
  }

  const indexes: string[] = [
    // Auth & RBAC
    `CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active ON user_sessions (user_id, is_revoked, expires_at);`,
    `CREATE INDEX IF NOT EXISTS idx_user_companies_user_company_status ON user_companies (user_id, company_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_audit_logs_entity_created ON audit_logs (entity_type, entity_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_attachments_entity ON attachments (entity_type, entity_id);`,

    // Enquiries & Quotations
    `CREATE INDEX IF NOT EXISTS idx_enquiries_company_created_active ON enquiries (company_id, created_at DESC) WHERE deleted_at IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_enquiries_company_status_active ON enquiries (company_id, status) WHERE deleted_at IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_enquiries_company_bt ON enquiries (company_id, business_transaction_id) WHERE deleted_at IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_enquiry_activity_logs_enquiry_created ON enquiry_activity_logs (enquiry_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_transport_details_enquiry_id ON transport_details (enquiry_id);`,
    `CREATE INDEX IF NOT EXISTS idx_quotations_company_created ON quotations (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_quotations_enquiry_id ON quotations (enquiry_id);`,
    `CREATE INDEX IF NOT EXISTS idx_quotation_items_quotation_id ON quotation_items (quotation_id);`,

    // Sales Contracts & Shipments
    `CREATE INDEX IF NOT EXISTS idx_sc_company_created ON sales_contracts (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_sc_enquiry_id ON sales_contracts (enquiry_id);`,
    `CREATE INDEX IF NOT EXISTS idx_sc_bt_id ON sales_contracts (business_transaction_id);`,
    `CREATE INDEX IF NOT EXISTS idx_scs_company_status_date ON sales_contract_shipments (company_id, status, shipment_date);`,
    `CREATE INDEX IF NOT EXISTS idx_scs_contract_seq ON sales_contract_shipments (sales_contract_id, shipment_sequence);`,
    `CREATE INDEX IF NOT EXISTS idx_scs_bt_id ON sales_contract_shipments (business_transaction_id);`,
    `CREATE INDEX IF NOT EXISTS idx_sci_contract_id ON sales_contract_items (sales_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_scd_contract_id ON sales_contract_documents (sales_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_shipment_stuffings_shipment_status ON shipment_stuffings (shipment_id, stuffing_status);`,

    // Purchase Contracts
    `CREATE INDEX IF NOT EXISTS idx_pc_company_created ON purchase_contracts (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_pc_sc_status ON purchase_contracts (sales_contract_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_pc_bt_id ON purchase_contracts (business_transaction_id);`,
    `CREATE INDEX IF NOT EXISTS idx_pci_contract_id ON purchase_contract_items (purchase_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_pcs_pc_shipment ON purchase_contract_shipments (purchase_contract_id, shipment_id);`,
    `CREATE INDEX IF NOT EXISTS idx_pcs_shipment_id ON purchase_contract_shipments (shipment_id);`,
    `CREATE INDEX IF NOT EXISTS idx_pcrd_pc_att ON purchase_contract_required_documents (purchase_contract_id, attachment_id);`,

    // Logistics & Freight Quotes
    `CREATE INDEX IF NOT EXISTS idx_logistics_enquiry_id ON logistics (enquiry_id);`,
    `CREATE INDEX IF NOT EXISTS idx_logistics_pc_id ON logistics (purchase_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_logistics_routes_logistics_id ON logistics_routes (logistics_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fq_company_created ON freight_quotes (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_fq_logistics_shipment ON freight_quotes (logistics_id, shipment_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fq_bt_id ON freight_quotes (business_transaction_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fqc_quote_id ON freight_quote_charges (freight_quote_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fqcr_quote_id ON freight_quote_container_rates (freight_quote_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fr_routes_quote_id ON freight_routes (freight_quote_id);`,
    `CREATE INDEX IF NOT EXISTS idx_fr_rates_route_id ON freight_rates (freight_route_id);`,

    // Export Invoices, Packing Lists & Proforma Invoices
    `CREATE INDEX IF NOT EXISTS idx_ei_company_created ON export_invoices (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_ei_shipment_status ON export_invoices (shipment_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_ei_sc_id ON export_invoices (sales_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_ei_metadata_gin ON export_invoices USING GIN (metadata jsonb_path_ops);`,
    `CREATE INDEX IF NOT EXISTS idx_eisg_invoice_id ON export_invoice_stuffing_groups (export_invoice_id);`,
    `CREATE INDEX IF NOT EXISTS idx_eisg_group_id ON export_invoice_stuffing_groups (stuffing_group_id);`,
    `CREATE INDEX IF NOT EXISTS idx_eisg_shipments_gin ON export_invoice_stuffing_groups USING GIN (shipment_ids jsonb_path_ops);`,

    `CREATE INDEX IF NOT EXISTS idx_pl_company_created ON packing_lists (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_pl_shipment_status ON packing_lists (shipment_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_pl_sc_id ON packing_lists (sales_contract_id);`,
    `CREATE INDEX IF NOT EXISTS idx_pl_metadata_gin ON packing_lists USING GIN (metadata jsonb_path_ops);`,
    `CREATE INDEX IF NOT EXISTS idx_plsg_pl_id ON packing_list_stuffing_groups (packing_list_id);`,
    `CREATE INDEX IF NOT EXISTS idx_plsg_group_id ON packing_list_stuffing_groups (stuffing_group_id);`,
    `CREATE INDEX IF NOT EXISTS idx_plsg_shipments_gin ON packing_list_stuffing_groups USING GIN (shipment_ids jsonb_path_ops);`,

    `CREATE INDEX IF NOT EXISTS idx_pi_company_created ON proforma_invoices (company_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_pi_sc_status ON proforma_invoices (sales_contract_id, status);`,

    // Banks, Partners, Masters & Exchange Rates
    `CREATE INDEX IF NOT EXISTS idx_domestic_banks_company_status ON domestic_banks (company_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_nostro_banks_domestic_currency ON nostro_banks (domestic_bank_id, currency, status);`,
    `CREATE INDEX IF NOT EXISTS idx_currency_accounts_company_bank ON currency_accounts (company_id, domestic_bank_id, status);`,
    `CREATE INDEX IF NOT EXISTS idx_partner_followups_partner_next ON partner_followups (partner_id, next_followup_date);`,
    `CREATE INDEX IF NOT EXISTS idx_partners_company_active ON partners (company_id, is_active);`,
    `CREATE INDEX IF NOT EXISTS idx_exchange_rates_date_currencies ON exchange_rates (rate_date DESC, base_currency, target_currency);`,
    `CREATE INDEX IF NOT EXISTS idx_equipment_options_company_active ON equipment_options (company_id, is_active);`,
    `CREATE INDEX IF NOT EXISTS idx_monthly_stock_company_period ON monthly_stock_summaries (company_id, year DESC, month DESC);`,

    // Tasks
    `CREATE INDEX IF NOT EXISTS idx_tasks_client_company_archived_created ON tasks ("clientId", company_id, "isArchived", "createdAt" DESC) WHERE "deletedAt" IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_parent_order ON tasks ("parentTaskId", "clientId", "displayOrder") WHERE "deletedAt" IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_task_assignees_user_client ON task_assignees ("userId", "clientId");`,
    `CREATE INDEX IF NOT EXISTS idx_task_assignees_task_id ON task_assignees ("taskId");`,
    `CREATE INDEX IF NOT EXISTS idx_task_comments_task_created ON task_comments ("taskId", "createdAt" DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_task_attachments_task_id ON task_attachments ("taskId");`,
    `CREATE INDEX IF NOT EXISTS idx_task_checklists_task_order ON task_checklists ("taskId", "clientId", "orderIndex");`,
    `CREATE INDEX IF NOT EXISTS idx_task_dependencies_client_task ON task_dependencies ("clientId", "taskId", "dependsOnTaskId");`,
    `CREATE INDEX IF NOT EXISTS idx_task_activities_task_created ON task_activities ("taskId", "createdAt" DESC);`,

    // Chat
    `CREATE INDEX IF NOT EXISTS idx_conversations_company_updated ON conversations ("companyId", "isArchived", "updatedAt" DESC) WHERE "deletedAt" IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_conv_members_conv_user ON conversation_members ("conversationId", "userId");`,
    `CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members ("userId");`,
    `CREATE INDEX IF NOT EXISTS idx_conv_overrides_conv_perm ON conversation_permission_overrides ("conversationId", permission);`,
    `CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages ("conversationId", "createdAt" DESC) WHERE "isDeleted" = false AND "deletedAt" IS NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_messages_conv_id_desc ON messages ("conversationId", id DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_msg_read_states_user_msg_del ON message_read_states ("userId", "messageId") WHERE "deletedAt" IS NOT NULL;`,

    // HRMS, Attendance, Notifications & Holidays
    `CREATE INDEX IF NOT EXISTS idx_attendance_records_company_emp_date ON attendance_records ("companyId", "employeeId", date DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_attendance_logs_record_ts ON attendance_logs ("attendanceRecordId", timestamp ASC);`,
    `CREATE INDEX IF NOT EXISTS idx_attendance_exceptions_emp_date ON attendance_exceptions ("employeeId", date);`,
    `CREATE INDEX IF NOT EXISTS idx_employees_company_status ON employees ("companyId", status);`,
    `CREATE INDEX IF NOT EXISTS idx_employees_company_dept ON employees ("companyId", "departmentId");`,
    `CREATE INDEX IF NOT EXISTS idx_employees_company_desig ON employees ("companyId", "designationId");`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user_company_created ON notifications ("userId", "companyId", "createdAt" DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_holidays_client_date_active ON holidays ("clientId", "holidayDate", "isActive");`,
    `CREATE INDEX IF NOT EXISTS idx_holiday_companies_company_holiday ON holiday_companies ("companyId", "holidayId");`,
  ];

  for (const sql of indexes) {
    await createIndexSafe(queryInterface, sql);
  }

  if (hasTrgm) {
    const trgmIndexes: string[] = [
      `CREATE INDEX IF NOT EXISTS idx_partners_entity_name_trgm ON partners USING GIN (entity_name gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_enquiries_no_trgm ON enquiries USING GIN (enquiry_no gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_sc_contract_no_trgm ON sales_contracts USING GIN (contract_number gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_pc_contract_no_trgm ON purchase_contracts USING GIN (contract_number gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_fq_quote_no_trgm ON freight_quotes USING GIN (quote_number gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_ei_invoice_no_trgm ON export_invoices USING GIN (invoice_number gin_trgm_ops);`,
      `CREATE INDEX IF NOT EXISTS idx_pl_number_trgm ON packing_lists USING GIN (packing_list_number gin_trgm_ops);`,
    ];
    for (const sql of trgmIndexes) {
      await createIndexSafe(queryInterface, sql);
    }
  }
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  const indexNames = [
    'idx_user_sessions_user_active',
    'idx_user_companies_user_company_status',
    'idx_audit_logs_entity_created',
    'idx_attachments_entity',
    'idx_enquiries_company_created_active',
    'idx_enquiries_company_status_active',
    'idx_enquiries_company_bt',
    'idx_enquiry_activity_logs_enquiry_created',
    'idx_transport_details_enquiry_id',
    'idx_quotations_company_created',
    'idx_quotations_enquiry_id',
    'idx_quotation_items_quotation_id',
    'idx_sc_company_created',
    'idx_sc_enquiry_id',
    'idx_sc_bt_id',
    'idx_scs_company_status_date',
    'idx_scs_contract_seq',
    'idx_scs_bt_id',
    'idx_sci_contract_id',
    'idx_scd_contract_id',
    'idx_shipment_stuffings_shipment_status',
    'idx_pc_company_created',
    'idx_pc_sc_status',
    'idx_pc_bt_id',
    'idx_pci_contract_id',
    'idx_pcs_pc_shipment',
    'idx_pcs_shipment_id',
    'idx_pcrd_pc_att',
    'idx_logistics_enquiry_id',
    'idx_logistics_pc_id',
    'idx_logistics_routes_logistics_id',
    'idx_fq_company_created',
    'idx_fq_logistics_shipment',
    'idx_fq_bt_id',
    'idx_fqc_quote_id',
    'idx_fqcr_quote_id',
    'idx_fr_routes_quote_id',
    'idx_fr_rates_route_id',
    'idx_ei_company_created',
    'idx_ei_shipment_status',
    'idx_ei_sc_id',
    'idx_ei_metadata_gin',
    'idx_eisg_invoice_id',
    'idx_eisg_group_id',
    'idx_eisg_shipments_gin',
    'idx_pl_company_created',
    'idx_pl_shipment_status',
    'idx_pl_sc_id',
    'idx_pl_metadata_gin',
    'idx_plsg_pl_id',
    'idx_plsg_group_id',
    'idx_plsg_shipments_gin',
    'idx_pi_company_created',
    'idx_pi_sc_status',
    'idx_domestic_banks_company_status',
    'idx_nostro_banks_domestic_currency',
    'idx_currency_accounts_company_bank',
    'idx_partner_followups_partner_next',
    'idx_partners_company_active',
    'idx_exchange_rates_date_currencies',
    'idx_equipment_options_company_active',
    'idx_monthly_stock_company_period',
    'idx_tasks_client_company_archived_created',
    'idx_tasks_parent_order',
    'idx_task_assignees_user_client',
    'idx_task_assignees_task_id',
    'idx_task_comments_task_created',
    'idx_task_attachments_task_id',
    'idx_task_checklists_task_order',
    'idx_task_dependencies_client_task',
    'idx_task_activities_task_created',
    'idx_conversations_company_updated',
    'idx_conv_members_conv_user',
    'idx_conv_members_user',
    'idx_conv_overrides_conv_perm',
    'idx_messages_conv_created',
    'idx_messages_conv_id_desc',
    'idx_msg_read_states_user_msg_del',
    'idx_attendance_records_company_emp_date',
    'idx_attendance_logs_record_ts',
    'idx_attendance_exceptions_emp_date',
    'idx_employees_company_status',
    'idx_employees_company_dept',
    'idx_employees_company_desig',
    'idx_notifications_user_company_created',
    'idx_holidays_client_date_active',
    'idx_holiday_companies_company_holiday',
    'idx_partners_entity_name_trgm',
    'idx_enquiries_no_trgm',
    'idx_sc_contract_no_trgm',
    'idx_pc_contract_no_trgm',
    'idx_fq_quote_no_trgm',
    'idx_ei_invoice_no_trgm',
    'idx_pl_number_trgm',
  ];

  for (const name of indexNames) {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS "${name}";`).catch(() => {});
  }
}
