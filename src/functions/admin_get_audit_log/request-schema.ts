import Joi from 'joi';
import { DAY_MS } from '../../shared/time.util';

const MAX_DAYS = 366;

const day = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .custom((value: string, helpers) => {
    // Dates such as 2026-02-30 can be read as a day of the next month.
    const time = Date.parse(value);
    return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value
      ? helpers.error('any.invalid')
      : value;
  });

export const requestSchema = Joi.object({
  startDate: day.required(),
  endDate: day.required(),
  userId: Joi.string().max(128),
  accountId: Joi.string().regex(/^\d{12}$/, { name: '12 digit account ID' }),
  region: Joi.string().pattern(/^[a-z]+(-[a-z]+)+-\d+$/, 'AWS region name'),
  table: Joi.string().max(255),
  limit: Joi.number().integer().min(1).max(100).default(50),
  cursor: Joi.string(),
}).custom((value: { startDate: string; endDate: string }, helpers) => {
  const days = (Date.parse(value.endDate) - Date.parse(value.startDate)) / DAY_MS + 1;
  return days >= 1 && days <= MAX_DAYS ? value : helpers.error('any.invalid');
});
