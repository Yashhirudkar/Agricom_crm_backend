import { QueryInterface } from 'sequelize';

export const phase = '125';
export const name =
  'Increase shipment_stuffings.actual_loading_weight precision to three decimals';

export async function up(queryInterface: QueryInterface): Promise<void> {
  const transaction = await queryInterface.sequelize.transaction();
  try {
    await queryInterface.sequelize.query(
      `ALTER TABLE shipment_stuffings
         ALTER COLUMN actual_loading_weight TYPE DECIMAL(12, 3)
           USING actual_loading_weight::DECIMAL(12, 3);`,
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
      `ALTER TABLE shipment_stuffings
         ALTER COLUMN actual_loading_weight TYPE DECIMAL(12, 2)
           USING actual_loading_weight::DECIMAL(12, 2);`,
      { transaction },
    );
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}
