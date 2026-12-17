import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { io, type Socket } from 'socket.io-client';
import { getApiBaseUrl } from '../config';
import type {
  ClaimActiveViewerDto,
  ClaimPresenceUpdatedEvent,
  ClaimRealtimeEvent,
} from '../types/api';
import { useAuth } from './AuthContext';

interface SocketContextValue {
  socket: Socket | null;
  isConnected: boolean;
}

const SocketContext = createContext<SocketContextValue>({
  socket: null,
  isConnected: false,
});

const HEARTBEAT_INTERVAL_MS = 15_000;

export function SocketProvider({ children }: { children: ReactNode }) {
  const { token, user } = useAuth();
  const queryClient = useQueryClient();
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);

  useEffect(() => {
    if (!token || !user) {
      setSocket(null);
      setIsConnected(false);
      return;
    }

    const baseUrl = getApiBaseUrl() || window.location.origin;
    const client = io(baseUrl, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      auth: { token },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    const handleConnect = () => setIsConnected(true);
    const handleDisconnect = () => setIsConnected(false);

    const handleClaimEvent = (payload: ClaimRealtimeEvent) => {
      // Adjusters ignore pending broadcasts for claims they themselves acknowledged (ARCHITECTURE.md §5)
      if (
        user.role === 'ADJUSTER' &&
        payload.status === 'IN_ASSESSMENT' &&
        payload.acknowledgedByUserId === user.id
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['claims'] });
      void queryClient.invalidateQueries({ queryKey: ['extraction-failures'] });
      if (payload.claimId) {
        void queryClient.invalidateQueries({ queryKey: ['claim', payload.claimId] });
      }
    };

    client.on('connect', handleConnect);
    client.on('disconnect', handleDisconnect);
    client.on('claim:created', handleClaimEvent);
    client.on('claim:updated', handleClaimEvent);
    client.on('claim:extraction_completed', handleClaimEvent);

    setSocket(client);

    return () => {
      client.off('connect', handleConnect);
      client.off('disconnect', handleDisconnect);
      client.off('claim:created', handleClaimEvent);
      client.off('claim:updated', handleClaimEvent);
      client.off('claim:extraction_completed', handleClaimEvent);
      client.disconnect();
      setSocket(null);
      setIsConnected(false);
    };
  }, [token, user?.id, user?.role, queryClient]);

  const value = useMemo<SocketContextValue>(
    () => ({ socket, isConnected }),
    [socket, isConnected],
  );

  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>;
}

export function useClaimsSocket(): SocketContextValue {
  return useContext(SocketContext);
}

/**
 * Joins `claim:{claimId}` room over Socket.IO, sends 15s heartbeats, leaves cleanly on unmount,
 * and returns live deduplicated active viewers.
 */
export function useClaimPresence(
  claimId: string | undefined,
  initialViewers?: ClaimActiveViewerDto[],
): { viewers: ClaimActiveViewerDto[]; isConnected: boolean } {
  const { socket, isConnected } = useClaimsSocket();
  const [viewers, setViewers] = useState<ClaimActiveViewerDto[]>(initialViewers ?? []);

  useEffect(() => {
    if (initialViewers && viewers.length === 0 && initialViewers.length > 0) {
      setViewers(initialViewers);
    }
  }, [initialViewers]);

  useEffect(() => {
    if (!claimId) {
      setViewers([]);
      return;
    }
    if (!socket) {
      return;
    }

    const joinRoom = () => {
      socket.emit(
        'claim:join',
        { claimId },
        (ack?: { ok?: boolean; viewers?: ClaimActiveViewerDto[] }) => {
          if (ack?.ok && Array.isArray(ack.viewers)) {
            setViewers(ack.viewers);
          }
        },
      );
    };

    const handlePresenceUpdated = (payload: ClaimPresenceUpdatedEvent) => {
      if (payload.claimId === claimId && Array.isArray(payload.viewers)) {
        setViewers(payload.viewers);
      }
    };

    socket.on('claim:presence_updated', handlePresenceUpdated);
    socket.on('connect', joinRoom);

    if (socket.connected) {
      joinRoom();
    }

    const heartbeatTimer = window.setInterval(() => {
      if (socket.connected) {
        socket.emit('claim:heartbeat', { claimId });
      }
    }, HEARTBEAT_INTERVAL_MS);

    return () => {
      window.clearInterval(heartbeatTimer);
      socket.off('claim:presence_updated', handlePresenceUpdated);
      socket.off('connect', joinRoom);
      if (socket.connected) {
        socket.emit('claim:leave', { claimId });
      }
    };
  }, [socket, claimId]);

  return { viewers, isConnected };
}
