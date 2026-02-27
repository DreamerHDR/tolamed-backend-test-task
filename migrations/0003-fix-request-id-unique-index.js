'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.removeIndex(
      'bonus_transactions',
      'bonus_transactions_request_id_uq',
    );

    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX bonus_transactions_user_request_uq
      ON bonus_transactions (user_id, request_id)
      WHERE request_id IS NOT NULL;
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS bonus_transactions_user_request_uq;
    `);

    await queryInterface.addIndex('bonus_transactions', ['request_id'], {
      name: 'bonus_transactions_request_id_uq',
      unique: true,
    });
  },
};