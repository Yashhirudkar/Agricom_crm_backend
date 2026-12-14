import { QueryInterface } from 'sequelize';

export const phase = '122';
export const name = 'Proforma invoice contractValue and balancePercentage columns';

export async function up(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    const seq = queryInterface.sequelize;

    await seq.query(
      `ALTER TABLE proforma_invoices
        ADD COLUMN IF NOT EXISTS contract_value DECIMAL(14, 2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS balance_percentage DECIMAL(6, 2) NOT NULL DEFAULT 100;`,
      { transaction },
    );

    await seq.query(
      `UPDATE proforma_invoices
        SET contract_value = COALESCE(total_amount, 0),
            balance_percentage = GREATEST(0, 100 - COALESCE(advance_percentage, 0))
        WHERE contract_value = 0 AND COALESCE(total_amount, 0) > 0
           OR balance_percentage = 100 AND COALESCE(advance_percentage, 0) > 0;`,
      { transaction },
    );

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    await queryInterface.sequelize.query(
      `ALTER TABLE proforma_invoices
        DROP COLUMN IF EXISTS contract_value,
        DROP COLUMN IF EXISTS balance_percentage;`,
      { transaction },
    );
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}
