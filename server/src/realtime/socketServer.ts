import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { RowDataPacket } from 'mysql2/promise';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { verifyAccessToken } from '../api/auth/jwt.js';
import { getEnv } from '../config/env.js';
import { buildClaimVisibilityWhere } from '../domain/claimVisibility.js';
import type { UserRole } from '../domain/enums.js';
import { getDbPool } from '../infra/db.js';
import { getLogger } from '../infra/logger.js';
import {
  allAdjustersRoom,
  claimRoom,
  closeRealtimeEmitter,
  emitClaimPresenceUpdated,
  setSocketIoServer,
  staffRoom,
  userRoom,
} from './events.js';
import { addOrRefreshPresence, removePresence } from './presence.js';

interface SocketAuthUserRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  full_name: string;
  role: UserRole;
  is_active: number | boolean;
}

interface ClaimIdRow extends RowDataPacket {
  id: string;
}

interface SocketUserData {
  userId: string;
  organisationId: string;
  role: UserRole;
  fullName: string;
  joinedClaims: Set<string>;
}

interface ClaimJoinPayload {
  claimId?: unknown;
}

type ClaimJoinAck = (response: {
  ok: boolean;
  error?: string;
  viewers?: Array<{ userId: string; fullName: string; role: UserRole }>;
}) => void;

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let ioInstance: SocketIOServer | null = null;
let pubClient: Redis | null = null;
let subClient: Redis | null = null;

function extractHandshakeToken(socket: Socket): string | null {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim().length > 0) {
    return authToken.trim().replace(/^Bearer\s+/i, '');
  }
  const authHeader = socket.handshake.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  return null;
}

async function canSocketAccessClaim(user: SocketUserData, claimId: string): Promise<boolean> {
  if (!UUID_LIKE_RE.test(claimId)) {
    return false;
  }
  const pool = getDbPool();
  const vis = buildClaimVisibilityWhere(
    {
      organisationId: user.organisationId,
      userId: user.userId,
      role: user.role,
    },
    'c',
  );
  const [rows] = await pool.execute<ClaimIdRow[]>(
    `SELECT c.id
     FROM claims c
     WHERE c.id = ? AND ${vis.sql}
     LIMIT 1`,
    [claimId, ...vis.params],
  );
  return rows.length > 0;
}

export function attachSocketServer(httpServer: HttpServer): SocketIOServer {
  const env = getEnv();

  const corsConfig =
    env.CORS_ALLOWED_ORIGINS.length > 0
      ? {
          origin: env.CORS_ALLOWED_ORIGINS,
          methods: ['GET', 'POST'],
          allowedHeaders: ['Authorization'],
        }
      : undefined;

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    transports: ['websocket', 'polling'],
    ...(corsConfig ? { cors: corsConfig } : {}),
  });

  pubClient = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    retryStrategy: (times: number) => Math.min(times * 200, 2000),
  });
  subClient = pubClient.duplicate();

  pubClient.on('error', (err) => {
    getLogger().error({ err, event: 'socketio.redis_pub_error' }, 'Socket.IO Redis pub error');
  });
  subClient.on('error', (err) => {
    getLogger().error({ err, event: 'socketio.redis_sub_error' }, 'Socket.IO Redis sub error');
  });

  io.adapter(createAdapter(pubClient, subClient));

  // JWT handshake authentication + active user verification (AGENTS.md §4.1)
  io.use(async (socket, next) => {
    try {
      const token = extractHandshakeToken(socket);
      if (!token || token.startsWith('hc_live_')) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const payload = verifyAccessToken(token);
      if (!payload) {
        next(new Error('INVALID_TOKEN'));
        return;
      }

      const pool = getDbPool();
      const [rows] = await pool.execute<SocketAuthUserRow[]>(
        `SELECT id, organisation_id, full_name, role, is_active
         FROM users
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [payload.sub, payload.orgId],
      );
      const user = rows[0];
      if (!user || !Boolean(user.is_active)) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const userData: SocketUserData = {
        userId: user.id,
        organisationId: user.organisation_id,
        role: user.role,
        fullName: user.full_name,
        joinedClaims: new Set<string>(),
      };
      socket.data.user = userData;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user as SocketUserData | undefined;
    if (!user) {
      socket.disconnect(true);
      return;
    }

    // Strict role-scoped room enrollment derived solely from verified JWT + DB role
    void socket.join(userRoom(user.userId));
    if (user.role === 'HANDLER' || user.role === 'ADMIN') {
      void socket.join(staffRoom(user.organisationId));
    } else if (user.role === 'ADJUSTER') {
      void socket.join(allAdjustersRoom(user.organisationId));
    }

    socket.on('claim:join', async (raw: ClaimJoinPayload, ack?: ClaimJoinAck) => {
      const claimId = typeof raw?.claimId === 'string' ? raw.claimId.trim() : '';
      try {
        const allowed = await canSocketAccessClaim(user, claimId);
        if (!allowed) {
          ack?.({ ok: false, error: 'CLAIM_NOT_FOUND' });
          return;
        }

        await socket.join(claimRoom(claimId));
        user.joinedClaims.add(claimId);

        const viewers = await addOrRefreshPresence(claimId, socket.id, {
          userId: user.userId,
          fullName: user.fullName,
          role: user.role,
        });

        emitClaimPresenceUpdated(claimId, viewers);
        ack?.({ ok: true, viewers });
      } catch {
        ack?.({ ok: false, error: 'JOIN_FAILED' });
      }
    });

    socket.on('claim:heartbeat', async (raw: ClaimJoinPayload) => {
      const claimId = typeof raw?.claimId === 'string' ? raw.claimId.trim() : '';
      if (!claimId || !user.joinedClaims.has(claimId)) {
        return;
      }
      try {
        await addOrRefreshPresence(claimId, socket.id, {
          userId: user.userId,
          fullName: user.fullName,
          role: user.role,
        });
      } catch {
        // Ignore transient Redis heartbeat errors
      }
    });

    socket.on('claim:leave', async (raw: ClaimJoinPayload) => {
      const claimId = typeof raw?.claimId === 'string' ? raw.claimId.trim() : '';
      if (!claimId || !user.joinedClaims.delete(claimId)) {
        return;
      }
      try {
        await socket.leave(claimRoom(claimId));
        const viewers = await removePresence(claimId, socket.id);
        emitClaimPresenceUpdated(claimId, viewers);
      } catch {
        // Ignore cleanup errors
      }
    });

    socket.on('disconnect', async () => {
      const joined = Array.from(user.joinedClaims);
      user.joinedClaims.clear();

      for (const claimId of joined) {
        try {
          const viewers = await removePresence(claimId, socket.id);
          emitClaimPresenceUpdated(claimId, viewers);
        } catch {
          // Continue cleaning up remaining claims
        }
      }
    });
  });

  ioInstance = io;
  setSocketIoServer(io);
  return io;
}

export async function closeSocketServer(): Promise<void> {
  setSocketIoServer(null);

  if (ioInstance) {
    const currentIo = ioInstance;
    ioInstance = null;
    await new Promise<void>((resolve) => {
      currentIo.close(() => resolve());
    });
  }

  const clients = [pubClient, subClient];
  pubClient = null;
  subClient = null;

  await Promise.allSettled([
    ...clients.map(async (client) => {
      if (!client) return;
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }),
    closeRealtimeEmitter(),
  ]);
}
