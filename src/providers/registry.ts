import { clientError } from '../utils/app-error.ts';
import type { SmsProvider } from './types.ts';

export class ProviderRegistry {
  private readonly providers = new Map<string, SmsProvider>();

  register(provider: SmsProvider): this {
    if (this.providers.has(provider.name)) {
      throw new Error(`Provider already registered: ${provider.name}`);
    }
    this.providers.set(provider.name, provider);
    return this;
  }

  get(name: string): SmsProvider {
    const provider = this.providers.get(name);
    if (!provider) {
      throw clientError(404, 'PROVIDER_NOT_FOUND', 'Provider is not registered');
    }
    return provider;
  }

  list() {
    return [...this.providers.values()].map(({ name, displayName, capabilities }) => ({
      name, displayName, capabilities: { ...capabilities },
    }));
  }

  resolve(input: {
    requested?: string;
    template?: string | null;
    partner?: string;
    fallback: string;
  }): SmsProvider {
    return this.get(input.requested ?? (input.template || input.partner || input.fallback));
  }
}
