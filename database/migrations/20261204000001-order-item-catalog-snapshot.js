'use strict';

module.exports = {
  async up(query, types) {
    await query.addColumn('order_items', 'catalogSnapshot', { type: types.JSONB, allowNull: true });
  },
  async down(query) {
    await query.removeColumn('order_items', 'catalogSnapshot');
  },
};
