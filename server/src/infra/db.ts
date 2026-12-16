import mysql from 'mysql2/promise';
import { getEnv } from '../config/env.js';

let pool: mysql.Pool | null = null;

export function getDbPool(): mysql.Pool {
  if (!pool) {
    const env = getEnv();
    pool = mysql.createPool({
      host: env.MYSQL_HOST,
      port: env.MYSQL_PORT,
      database: env.MYSQL_DATABASE,
      user: env.MYSQL_USER,
      password: env.MYSQL_PASSWORD,
      connectionLimit: env.DB_POOL_LIMIT,
      waitForConnections: true,
      queueLimit: 0,
      connectTimeout: 2000,
      timezone: 'Z',
      decimalNumbers: false,
      dateStrings: ['DATE'],
    });
  }
  return pool;
}

export async function closeDbPool(): Promise<void> {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
}
