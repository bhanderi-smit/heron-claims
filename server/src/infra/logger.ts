import { AsyncLocalStorage } from 'node:async_hooks';
import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { getEnv } from '../config/env.js';

export type LoggerServiceRole = 'api' | 'worker';

export interface RequestLogContext {
  requestId: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestLogContext>();

export const LOG_REDACT_PATHS: string[] = [
  'password',
  'passwordHash',
  'password_hash',
  'authorization',
  'cookie',
  'token',
  'accessToken',
  'rawKey',
  'keyHash',
  'key_hash',
  'secret',
  'signingSecret',
  'signing_secret',
  'policyholderDob',
  'policyholder_dob',
  '*.password',
  '*.passwordHash',
  '*.password_hash',
  '*.authorization',
  '*.cookie',
  '*.token',
  '*.accessToken',
  '*.rawKey',
  '*.keyHash',
  '*.key_hash',
  '*.secret',
  '*.signingSecret',
  '*.signing_secret',
  '*.policyholderDob',
  '*.policyholder_dob',
  '*.*.password',
  '*.*.passwordHash',
  '*.*.authorization',
  '*.*.cookie',
  '*.*.token',
  '*.*.rawKey',
  '*.*.secret',
  '*.*.signingSecret',
  '*.*.policyholderDob',
  '*.*.policyholder_dob',
];

export function resolveLogLevel(
  configuredLevel: string = getEnv().LOG_LEVEL,
  nodeEnv: string = getEnv().NODE_ENV,
): string {
  const trimmed = configuredLevel.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return nodeEnv === 'test' ? 'silent' : 'info';
}

export interface CreateLoggerOptions {
  service?: LoggerServiceRole;
  level?: string;
  destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const env = getEnv();
  const service = options.service ?? 'api';
  const level = options.level ?? resolveLogLevel(env.LOG_LEVEL, env.NODE_ENV);

  const pinoOptions: LoggerOptions = {
    level,
    base: {
      service,
      instanceId: env.INSTANCE_ID,
      env: env.NODE_ENV,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: LOG_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    serializers: {
      err: pino.stdSerializers.err,
    },
    mixin() {
      const store = requestContextStorage.getStore();
      return store ? { requestId: store.requestId } : {};
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

let rootLogger: Logger | null = null;

export function initLogger(service: LoggerServiceRole = 'api'): Logger {
  rootLogger = createLogger({ service });
  return rootLogger;
}

export function getLogger(): Logger {
  if (!rootLogger) {
    rootLogger = createLogger({ service: 'api' });
  }
  return rootLogger;
}

export function createChildLogger(bindings: Record<string, unknown>): Logger {
  return getLogger().child(bindings);
}

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return requestContextStorage.run({ requestId }, fn);
}

export function getActiveRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}
