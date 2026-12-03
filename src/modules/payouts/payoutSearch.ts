import { sequelize } from '@database/models';
import { escapeLikePattern } from '@modules/search/search.utils';
import { Op, type WhereOptions } from 'sequelize';

export function payoutSearchConditions(search: string): WhereOptions[] {
  const pattern = `%${escapeLikePattern(search)}%`;
  const amountPattern = `%${escapeLikePattern(search.replace(/[₹,\s]/g, '') || search)}%`;
  return [
    { '$Vendor.businessName$': { [Op.iLike]: pattern } },
    { paymentReferenceNumber: { [Op.iLike]: pattern } },
    { failureReason: { [Op.iLike]: pattern } },
    sequelize.where(sequelize.cast(sequelize.col('Payout.amount'), 'text'), { [Op.iLike]: amountPattern }),
    ...['paymentMethod', 'periodStart', 'periodEnd'].map((field) =>
      sequelize.where(sequelize.cast(sequelize.col(`Payout.${field}`), 'text'), { [Op.iLike]: pattern }),
    ),
    ...['periodStart', 'periodEnd'].map((field) =>
      sequelize.where(sequelize.fn('to_char', sequelize.fn('timezone', 'Asia/Kolkata', sequelize.col(`Payout.${field}`)), 'FMDD Mon YYYY'), { [Op.iLike]: pattern }),
    ),
    sequelize.where(sequelize.cast(sequelize.col('Payout.id'), 'text'), {
      [Op.iLike]: pattern,
    }),
  ];
}
