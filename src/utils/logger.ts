import type { AppEnv } from '../config/env.ts';
import { maskSensitive } from './masking.ts';

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: Infinity } as const;
type Level = Exclude<keyof typeof levels, 'silent'>;

export function createLogger(env: Pick<AppEnv, 'NODE_ENV' | 'LOG_LEVEL'>) {
  const level = env.LOG_LEVEL.toLowerCase();
  const threshold = env.NODE_ENV === 'test' && level === 'info'
    ? levels.silent
    : Object.hasOwn(levels, level) ? levels[level as keyof typeof levels] : levels.info;
  return (severity: Level, event: string, fields: Record<string, unknown> = {}): void => {
    if (levels[severity] >= threshold) {
      const line = JSON.stringify(maskSensitive({ ...fields, level: severity, event, time: new Date() }));
      const stream = severity === 'error' || severity === 'warn' ? process.stderr : process.stdout;
      stream.write(`${line}\n`);
    }
  };
}

export type Logger = ReturnType<typeof createLogger>;
