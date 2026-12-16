import http from 'node:http';
import { getEnv } from '../config/env.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { closeQueues } from '../infra/queues.js';
import { closeRedisClient, getRedisClient } from '../infra/redis.js';
import { closeS3Client, getS3Client } from '../infra/s3.js';
import { createApp } from './app.js';

const env = getEnv();

// Eagerly initialize shared infra clients
getDbPool();
getRedisClient();
getS3Client();

const app = createApp();
const server = http.createServer(app);

server.listen(env.PORT, '0.0.0.0', () => {
  console.log(`[${env.INSTANCE_ID}] API server listening on port ${env.PORT}`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${env.INSTANCE_ID}] Received ${signal}; shutting down gracefully...`);

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  await Promise.allSettled([closeQueues(), closeDbPool(), closeRedisClient()]);
  closeS3Client();
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
