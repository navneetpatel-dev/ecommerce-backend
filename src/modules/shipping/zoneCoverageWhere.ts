import { Op, type WhereOptions } from 'sequelize';
import { sequelize } from '@database/models';
import { escapeLikePattern } from '@modules/search/search.utils';
import type { ZoneCoverageQuery } from './shippingAdminListQuery';

const arrayText = (column: string) =>
  sequelize.fn('array_to_string', sequelize.col(column), '|');

const hasValues = (column: string, present: boolean) =>
  sequelize.where(
    sequelize.fn('coalesce', sequelize.fn('cardinality', sequelize.col(column)), 0),
    present ? { [Op.gt]: 0 } : 0,
  );

export function zoneCoverageWhere(query: ZoneCoverageQuery): WhereOptions {
  const filters: WhereOptions[] = [];
  if (query.id) filters.push({ id: query.id });
  if (query.search) {
    const pattern = `%${escapeLikePattern(query.search)}%`;
    filters.push({
      [Op.or]: [
        { name: { [Op.iLike]: pattern } },
        sequelize.where(arrayText('states'), { [Op.iLike]: pattern }),
        sequelize.where(arrayText('pincodePrefixes'), { [Op.iLike]: pattern }),
      ],
    });
  }
  if (query.state) {
    const pattern = escapeLikePattern(query.state);
    filters.push(sequelize.where(
      sequelize.fn('concat', '|', arrayText('states'), '|'),
      { [Op.iLike]: `%|${pattern}|%` },
    ));
  }
  if (query.pin) {
    const pin = query.pin;
    const prefixes = Array.from(pin, (_, index) => pin.slice(0, index + 1));
    const prefixText = sequelize.fn('concat', '|', arrayText('pincodePrefixes'), '|');
    filters.push({
      [Op.or]: [
        ...prefixes.map((prefix) => sequelize.where(prefixText, { [Op.like]: `%|${prefix}|%` })),
        sequelize.where(prefixText, { [Op.like]: `%|${pin}%` }),
      ],
    });
  }
  if (query.coverage) {
    filters.push(
      hasValues('states', query.coverage === 'STATE' || query.coverage === 'BOTH'),
      hasValues('pincodePrefixes', query.coverage === 'PIN' || query.coverage === 'BOTH'),
    );
  }
  return { [Op.and]: filters };
}
