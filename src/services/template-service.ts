import type { AppEnv } from '../config/env.ts';
import type { Template, TemplateRepository } from '../repositories/types.ts';
import { clientError } from '../utils/app-error.ts';
import { renderTemplate } from '../utils/template.ts';

export class TemplateService {
  private readonly templates: TemplateRepository;
  private readonly defaultSignName: string;

  constructor(templates: TemplateRepository, env: AppEnv) {
    this.templates = templates;
    this.defaultSignName = env.SMS_DEFAULT_SIGN_NAME;
  }

  async find(templateCode: string): Promise<Template> {
    const template = await this.templates.findByCode(templateCode);
    if (!template) {
      throw clientError(404, 'TEMPLATE_NOT_FOUND', 'Template was not found');
    }
    return template;
  }

  render(template: Template, vars: Record<string, unknown>) {
    if (template.status !== 1) {
      throw clientError(404, 'TEMPLATE_NOT_FOUND', 'Template was not found');
    }
    return {
      ...renderTemplate(template, vars, this.defaultSignName),
      providerTemplateId: template.providerTemplateId,
    };
  }
}
