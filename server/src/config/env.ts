import { z } from 'zod';

const booleanString = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((val) => val === 'true' || val === '1');

const booleanStringDefaultTrue = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((val) => (val === undefined || val === '' ? true : val === 'true' || val === '1'));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent', ''])
    .optional()
    .default(''),
  INSTANCE_ID: z.string().min(1).default('api-local'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(3001),

  MYSQL_HOST: z.string().min(1).default('mysql'),
  MYSQL_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
  MYSQL_DATABASE: z.string().min(1).default('heron_claims'),
  MYSQL_USER: z.string().min(1).default('heron'),
  MYSQL_PASSWORD: z.string().default('heron_dev_password'),
  DB_POOL_LIMIT: z.coerce.number().int().min(1).max(50).default(12),

  REDIS_URL: z.string().min(1).default('redis://redis:6379'),

  S3_ENDPOINT: z.string().optional().transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  S3_FORCE_PATH_STYLE: booleanString,
  S3_REGION: z.string().min(1).default('eu-west-2'),
  S3_BUCKET: z.string().min(1).default('heron-claims'),
  S3_ACCESS_KEY_ID: z.string().min(1).default('heron-local-access-key'),
  S3_SECRET_ACCESS_KEY: z.string().min(1).default('heron-local-secret-key'),

  SMTP_HOST: z.string().min(1).default('mailpit'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_SECURE: booleanString,
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_FROM: z.string().min(1).default('claims@heron-claims.local'),

  JWT_SECRET: z.string().min(16).default('heron-claims-local-dev-jwt-secret-change-in-prod-32chars'),
  JWT_EXPIRES_IN: z.string().min(1).default('8h'),

  CORS_ALLOWED_ORIGINS: z
    .string()
    .default('')
    .transform((raw) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),

  PUBLIC_API_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(120),
  PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(30),
  AUTH_LOGIN_FAIL_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_LOGIN_FAIL_WINDOW_SEC: z.coerce.number().int().min(10).default(900),
  AUTH_LOGIN_IP_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(120),
  APP_API_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(300),
  APP_API_IP_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(600),
  EXPORT_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(10),
  UPLOAD_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(30),
  PREVIEW_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_FAIL_OPEN: booleanStringDefaultTrue,
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: booleanString,
  METRICS_AUTH_TOKEN: z.string().default(''),
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = envSchema.parse(process.env);
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
