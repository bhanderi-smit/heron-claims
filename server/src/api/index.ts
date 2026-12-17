import http from 'node:http';
import { getEnv } from '../config/env.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { initLogger } from '../infra/logger.js';
import { closeQueues } from '../infra/queues.js';
import { closeRedisClient, getRedisClient } from '../infra/redis.js';
import { closeS3Client, getS3Client } from '../infra/s3.js';
import { attachSocketServer, closeSocketServer } from '../realtime/socketServer.js';
import { createApp } from './app.js';

const env = getEnv();
const logger = initLogger('api');

// Eagerly initialize shared infra clients
getDbPool();
getRedisClient();
getS3Client();

const app = createApp();
const server = http.createServer(app);
attachSocketServer(server);

server.listen(env.PORT, '0.0.0.0', () => {
  logger.info(
    { event: 'server.listening', port: env.PORT },
    'API + Socket.IO server listening',
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ event: 'server.shutdown', signal }, 'Received signal; shutting down gracefully');

  await closeSocketServer();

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
