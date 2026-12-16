import path from 'node:path';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { getEnv } from '../config/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createKnexConfig(): Knex.Config {
  const env = getEnv();
  return {
    client: 'mysql2',
    connection: {
      host: env.MYSQL_HOST,
      port: env.MYSQL_PORT,
      database: env.MYSQL_DATABASE,
      user: env.MYSQL_USER,
      password: env.MYSQL_PASSWORD,
      timezone: 'Z',
      decimalNumbers: false,
      multipleStatements: false,
    },
    pool: {
      min: 0,
      max: Math.min(env.DB_POOL_LIMIT, 6),
    },
    migrations: {
      directory: path.join(__dirname, 'migrations'),
      tableName: 'knex_migrations',
      loadExtensions: ['.js'],
    },
  };
}

export function createKnexInstance(): Knex {
  return knex(createKnexConfig());
}
