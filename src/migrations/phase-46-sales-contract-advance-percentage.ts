import { QueryInterface } from 'sequelize';

export const phase = '123';
export const name = 'Add advance_percentage column to sales_contracts';

export async function up(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    await queryInterface.sequelize.query(
      `ALTER TABLE sales_contracts
        ADD COLUMN IF NOT EXISTS advance_percentage DECIMAL(6, 2) NULL;`,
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
      `ALTER TABLE sales_contracts
        DROP COLUMN IF EXISTS advance_percentage;`,
      { transaction },
    );
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}
