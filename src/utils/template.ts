import { z } from 'zod';
import type { Template } from '../repositories/types.ts';
import { AppError, clientError } from './app-error.ts';

const rules = z.object({
  type: z.enum(['string', 'number', 'integer', 'boolean', 'scalar']).default('string'),
  required: z.boolean().default(true),
  maxLength: z.number().int().nonnegative().optional(),
});

const valueSchemas = {
  scalar: z.union([z.string(), z.number(), z.boolean()]),
  string: z.string(),
  number: z.number(),
  integer: z.number().int(),
  boolean: z.boolean(),
};

export function renderTemplate(
  template: Pick<Template, 'contentPattern' | 'varsSchema' | 'signName' | 'signatureMode'>,
  vars: Record<string, unknown>,
  defaultSignName: string,
): { content: string; signName: string | null } {
  const invalidVariable = (key: string) => clientError(400, 'INVALID_TEMPLATE_VARIABLES', `Invalid or missing template variable: ${key}`);
  for (const [key, rule] of Object.entries(template.varsSchema)) {
    const parsed = rules.safeParse(rule);
    if (!parsed.success) {
      throw new AppError(500, 'INVALID_TEMPLATE_CONFIGURATION', 'Invalid template variable configuration');
    }
    const { type, required, maxLength } = parsed.data;
    if (!Object.hasOwn(vars, key)) {
      if (required) {
        throw invalidVariable(key);
      }
      continue;
    }
    const value = valueSchemas[type].safeParse(vars[key]);
    if (!value.success || (maxLength !== undefined && String(value.data).length > maxLength)) {
      throw invalidVariable(key);
    }
  }

  const content = template.contentPattern.replace(
    /\{\{([a-zA-Z0-9._:-]+)\}\}|\{([a-zA-Z0-9._:-]+)\}/g,
    (_match, double: string | undefined, single: string) => {
      const key = double ?? single;
      if (!Object.hasOwn(vars, key)) {
        if (Object.hasOwn(template.varsSchema, key) && rules.parse(template.varsSchema[key]).required === false) {
          return '';
        }
        throw invalidVariable(key);
      }
      return String(vars[key]);
    },
  );
  const signName = template.signName.trim() || defaultSignName.trim();
  return {
    content: template.signatureMode === 'prepend' && signName ? `【${signName}】${content}` : content,
    signName: template.signatureMode === 'provider' && signName ? signName : null,
  };
}
