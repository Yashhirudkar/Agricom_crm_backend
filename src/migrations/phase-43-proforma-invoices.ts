import { QueryInterface } from 'sequelize';

export const phase = '120';
export const name = 'Proforma invoices and sequences';

export async function up(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    const seq = queryInterface.sequelize;

    await seq.query(
      `CREATE TABLE IF NOT EXISTS proforma_invoices (
        id SERIAL PRIMARY KEY,
        company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
        sales_contract_id INTEGER REFERENCES sales_contracts(id) ON DELETE SET NULL,
        pi_number VARCHAR(100) NOT NULL UNIQUE,
        sequence_number INTEGER NOT NULL DEFAULT 1,
        pi_date DATE NOT NULL DEFAULT CURRENT_DATE,
        status VARCHAR(50) NOT NULL DEFAULT 'Draft',
        contract_number VARCHAR(100),
        business_ref VARCHAR(150),
        contract_date DATE,
        exporter_ref VARCHAR(100),
        iec_number VARCHAR(100),
        gst_number VARCHAR(100),
        seller_details JSONB,
        buyer_details JSONB,
        broker_details JSONB,
        product_name VARCHAR(255),
        origin VARCHAR(150),
        packing_type VARCHAR(150),
        bag_type VARCHAR(150),
        quality VARCHAR(255),
        marking VARCHAR(255),
        quantity DECIMAL(14, 3) NOT NULL DEFAULT 0,
        unit_price DECIMAL(14, 4) NOT NULL DEFAULT 0,
        currency VARCHAR(10) NOT NULL DEFAULT 'USD',
        total_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
        origin_country VARCHAR(150),
        destination VARCHAR(255),
        incoterm VARCHAR(100),
        transport_mode VARCHAR(100),
        payment_terms TEXT,
        advance_percentage DECIMAL(6, 2) NOT NULL DEFAULT 0,
        advance_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
        balance_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
        goods_items JSONB DEFAULT '[]'::jsonb,
        bank_details JSONB,
        declaration TEXT,
        signature_url TEXT,
        stamp_url TEXT,
        signatory_name VARCHAR(255),
        signatory_designation VARCHAR(255),
        remarks TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );`,
      { transaction },
    );

    await seq.query(
      `CREATE INDEX IF NOT EXISTS idx_proforma_invoices_pi_number ON proforma_invoices(pi_number);
       CREATE INDEX IF NOT EXISTS idx_proforma_invoices_sales_contract_id ON proforma_invoices(sales_contract_id);
       CREATE INDEX IF NOT EXISTS idx_proforma_invoices_company_id ON proforma_invoices(company_id);
       CREATE INDEX IF NOT EXISTS idx_proforma_invoices_status ON proforma_invoices(status);
       CREATE INDEX IF NOT EXISTS idx_proforma_invoices_pi_date ON proforma_invoices(pi_date);`,
      { transaction },
    );

    await seq.query(
      `CREATE TABLE IF NOT EXISTS proforma_invoice_sequences (
        id SERIAL PRIMARY KEY,
        company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
        prefix VARCHAR(50) NOT NULL DEFAULT 'PI',
        current_sequence INTEGER NOT NULL DEFAULT 0,
        padding_length INTEGER NOT NULL DEFAULT 3,
        format_pattern VARCHAR(100) NOT NULL DEFAULT '{PREFIX}-{SEQ}-{CONTRACT}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_proforma_invoice_company_prefix UNIQUE (company_id, prefix)
      );`,
      { transaction },
    );

    await transaction.commit();
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    const seq = queryInterface.sequelize;
    await seq.query(`DROP TABLE IF EXISTS proforma_invoices CASCADE;`, {
      transaction,
    });
    await seq.query(
      `DROP TABLE IF EXISTS proforma_invoice_sequences CASCADE;`,
      { transaction },
    );
    await transaction.commit();
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}
