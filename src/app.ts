import { Hono } from 'hono';
import type { AppEnv } from './config/env.ts';
import { errorHandler } from './middlewares/error-handler.ts';
import { ipRateLimit } from './middlewares/ip-rate-limit.ts';
import { requestContext } from './middlewares/request-context.ts';
import type { RequestContext } from './middlewares/request-context.ts';
import { createProviderRegistryFromEnv } from './providers/factory.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type { GatewayRepositories } from './repositories/types.ts';
import { adminRoutes, serveAdminPage } from './routes/admin.ts';
import { apiV1Routes } from './routes/api-v1.ts';
import { healthRoutes } from './routes/health.ts';
import { openApiRoutes } from './routes/openapi.ts';
import { DeliveryPullCoordinator } from './services/delivery-pull-coordinator.ts';
import { DeliveryReportService } from './services/delivery-report-service.ts';
import { MessageService } from './services/message-service.ts';
import { ProviderHealthGate } from './services/provider-health-gate.ts';
import { ProviderSemaphore } from './services/provider-semaphore.ts';
import { FixedWindowRateLimiter } from './services/rate-limiter.ts';
import { SecurityService } from './services/security-service.ts';
import { TemplateService } from './services/template-service.ts';
import { clientError } from './utils/app-error.ts';
import { createLogger } from './utils/logger.ts';

interface AppOptions {
  env: AppEnv;
  repositories: GatewayRepositories;
  providerRegistry?: ProviderRegistry;
  clock?: () => number;
  healthGate?: ProviderHealthGate;
}

export function createApp({ env, repositories, providerRegistry, clock = Date.now, healthGate }: AppOptions) {
  const registry = providerRegistry ?? createProviderRegistryFromEnv(env, { clock });
  const health = healthGate ?? new ProviderHealthGate(
    env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    env.CIRCUIT_BREAKER_OPEN_MS,
    clock,
  );
  for (const provider of registry.list()) {
    health.initialize(provider.name);
  }
  const logger = createLogger(env);
  const security = new SecurityService(repositories, env, clock);
  const templates = new TemplateService(repositories.templateRepository, env);
  const applicationRate = new FixedWindowRateLimiter(env.PARTNER_RATE_LIMIT_MAX, env.PARTNER_RATE_LIMIT_WINDOW_MS, clock);
  const ipRate = new FixedWindowRateLimiter(env.IP_RATE_LIMIT_MAX, env.IP_RATE_LIMIT_WINDOW_MS, clock);
  const semaphore = new ProviderSemaphore(env.PROVIDER_MAX_CONCURRENCY);
  const messages = new MessageService({ env, registry, repositories, security, templates, applicationRate, health, semaphore, clock });
  const delivery = new DeliveryReportService(repositories, registry);

  const pullCoordinator = new DeliveryPullCoordinator(registry, delivery, repositories.pullStateRepository, env.DELIVERY_PULL_INTERVAL_MS, clock);
  const app = new Hono<RequestContext>();
  app.use('*', requestContext(env, logger, clock));
  app.use('/api/v1/*', ipRateLimit(ipRate));
  app.onError(errorHandler(logger));
  app.notFound(() => { throw clientError(404, 'NOT_FOUND', 'Route not found'); });
  app.route('/', healthRoutes(() => ({
    storageDriver: env.STORAGE_DRIVER,
    defaultProvider: env.SMS_PROVIDER,
    providers: registry.list(),
    circuitBreakers: health.snapshot(),
  })));
  app.route('/', openApiRoutes());
  app.route('/api/v1', apiV1Routes(messages, security, delivery, env.DELIVERY_WEBHOOK_SECRET, env));
  app.get('/admin', serveAdminPage);
  app.get('/admin/', serveAdminPage);
  app.route('/api/admin', adminRoutes({ env, repositories, registry, messages, health, clock, pullCoordinator }));
  return Object.assign(app, {pullCoordinator});
}
