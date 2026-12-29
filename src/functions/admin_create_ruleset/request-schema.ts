import Joi from 'joi';

export const requestSchema = Joi.object({
  accountId: Joi.string()
    .regex(/^\d{12}$/, { name: '12 digit account ID' })
    .required(),
  region: Joi.string().required(),
  table: Joi.string().required(),
  ruleset: Joi.array()
    .items(
      Joi.object({
        path: Joi.string().max(255).required(),
      }),
    )
    .required(),
  // An empty partition key prefix is the whole-table scope, which cannot be narrowed by a sort key.
  targetPk: Joi.string()
    .required()
    .when('pkOperator', {
      is: Joi.valid('BEGINS_WITH').required(),
      then: Joi.when('targetSk', { is: Joi.exist(), otherwise: Joi.string().allow('') }),
    }),
  targetSk: Joi.string().optional(),
  pkOperator: Joi.string().valid('BEGINS_WITH', 'EQUALS').optional(),
  skOperator: Joi.string().valid('BEGINS_WITH', 'EQUALS').when('targetSk', {
    is: Joi.exist(),
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  version: Joi.number().integer().min(1).optional(),
});
