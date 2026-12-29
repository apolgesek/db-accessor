import Joi from 'joi';

export const requestSchema = Joi.object({
  sk: Joi.string()
    .pattern(/^REQUEST#\d+#[-a-f0-9]{36}$/, 'sk format')
    .required(),
});
