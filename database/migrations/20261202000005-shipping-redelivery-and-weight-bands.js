'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn('shipments', 'redeliveryConfirmedAt', { type: Sequelize.DATE }, { transaction });
      // Keep historical invalid rates available for repair while enforcing every new change.
      await queryInterface.sequelize.query(
        `ALTER TABLE shipping_rates ADD CONSTRAINT shipping_rate_weight_band
         CHECK (COALESCE("minWeightGrams", 0) >= 0 AND "maxWeightGrams" > 0 AND
                COALESCE("minWeightGrams", 0) <= "maxWeightGrams") NOT VALID`,
        { transaction },
      );
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn('shipments', 'redeliveryConfirmedAt', { transaction });
      await queryInterface.removeConstraint('shipping_rates', 'shipping_rate_weight_band', { transaction });
    });
  },
};
