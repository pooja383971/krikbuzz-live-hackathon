import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { apiRequest, getSocketBaseUrl } from '../api/client';
import type {
  BallEventRecord,
  ChatMessageItem,
  CommentaryInfo,
  InningsSummaryRecord,
  MatchDetailResponse,
} from '../types';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';

interface MatchRealtimeValue {
  matchId: string;
  detail: MatchDetailResponse | null;
  balls: BallEventRecord[];
  chatMessages: ChatMessageItem[];
  connectionState: ConnectionState;
  lastSeq: number;
  replayedCount: number;
  leaderboardVersion: number;
  loading: boolean;
  error: string | null;
  isOfflineSnapshot: boolean;
  notificationsEnabled: boolean;
  toggleNotifications: () => Promise<boolean>;
  refreshMatch: () => Promise<void>;
  refreshChat: () => Promise<void>;
  setMatchId: (id: string) => void;
  appendLocalChat: (msg: ChatMessageItem) => void;
}

const OFFLINE_CACHE_KEY = 'krikbuzz_last_snapshot_';
const MatchRealtimeContext = createContext<MatchRealtimeValue | null>(null);

export const MatchRealtimeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [matchId, setMatchIdState] = useState<string>('demo');
  const [detail, setDetail] = useState<MatchDetailResponse | null>(null);
  const [balls, setBalls] = useState<BallEventRecord[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessageItem[]>([]);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [lastSeq, setLastSeq] = useState<number>(0);
  const [replayedCount, setReplayedCount] = useState<number>(0);
  const [leaderboardVersion, setLeaderboardVersion] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [isOfflineSnapshot, setIsOfflineSnapshot] = useState<boolean>(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('krikbuzz_wicket_alerts') === 'true' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    } catch {
      return false;
    }
  });

  const lastSeqRef = useRef<number>(0);
  const seenSeqsRef = useRef<Set<number>>(new Set());
  const socketRef = useRef<Socket | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const notificationsRef = useRef<boolean>(notificationsEnabled);
  notificationsRef.current = notificationsEnabled;

  const setMatchId = useCallback((id: string) => {
    if (!id || id === matchId) return;
    seenSeqsRef.current.clear();
    lastSeqRef.current = 0;
    setLastSeq(0);
    setReplayedCount(0);
    setMatchIdState(id);
  }, [matchId]);

  const toggleNotifications = useCallback(async () => {
    if (typeof Notification === 'undefined') return false;
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      localStorage.setItem('krikbuzz_wicket_alerts', 'false');
      return false;
    }
    const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    const enabled = permission === 'granted';
    setNotificationsEnabled(enabled);
    localStorage.setItem('krikbuzz_wicket_alerts', enabled ? 'true' : 'false');
    return enabled;
  }, [notificationsEnabled]);

  const refreshMatch = useCallback(async (targetId: string = matchId) => {
    try {
      const data = await apiRequest<MatchDetailResponse>(`/api/matches/${targetId}`, { token: null });
      if (!data || !data.match) {
        throw new Error('Match data is temporarily unavailable.');
      }

      const incomingBalls = Array.isArray(data.recentBalls) ? data.recentBalls : [];
      const normalized: MatchDetailResponse = {
        ...data,
        innings: Array.isArray(data.innings) ? data.innings : [],
        recentBalls: incomingBalls,
        inningsSummaries: Array.isArray(data.inningsSummaries) ? data.inningsSummaries : [],
      };

      setDetail(normalized);
      setIsOfflineSnapshot(false);
      setError(null);

      // Hydrate recent balls without duplicating anything already streamed
      setBalls((prev) => {
        const merged = new Map<number, BallEventRecord>();
        for (const b of incomingBalls) {
          if (b && typeof b.seq === 'number') {
            merged.set(b.seq, b);
            seenSeqsRef.current.add(b.seq);
          }
        }
        for (const b of prev) {
          if (b && typeof b.seq === 'number') {
            const existing = merged.get(b.seq);
            merged.set(b.seq, existing ? { ...b, commentary: b.commentary ?? existing.commentary } : b);
          }
        }
        return Array.from(merged.values()).sort((a, b) => b.seq - a.seq).slice(0, 60);
      });

      if (typeof normalized.match.lastSeq === 'number' && normalized.match.lastSeq > lastSeqRef.current) {
        lastSeqRef.current = normalized.match.lastSeq;
        setLastSeq(normalized.match.lastSeq);
      }

      try {
        localStorage.setItem(`${OFFLINE_CACHE_KEY}${targetId}`, JSON.stringify(normalized));
      } catch {
        // Ignore quota errors
      }
    } catch (err) {
      // Offline fallback from localStorage (validated safely)
      try {
        const cached = localStorage.getItem(`${OFFLINE_CACHE_KEY}${targetId}`);
        if (cached) {
          const parsed = JSON.parse(cached) as Partial<MatchDetailResponse> | null;
          if (parsed && parsed.match) {
            const cachedBalls = Array.isArray(parsed.recentBalls) ? parsed.recentBalls : [];
            setDetail({
              ...(parsed as MatchDetailResponse),
              innings: Array.isArray(parsed.innings) ? parsed.innings : [],
              recentBalls: cachedBalls,
              inningsSummaries: Array.isArray(parsed.inningsSummaries) ? parsed.inningsSummaries : [],
            });
            setBalls(cachedBalls);
            setIsOfflineSnapshot(true);
            setError('Showing cached offline scorecard. Reconnecting...');
            return;
          }
          localStorage.removeItem(`${OFFLINE_CACHE_KEY}${targetId}`);
        }
      } catch {
        // Ignore parse error
      }
      setError(err instanceof Error ? err.message : 'Unable to load match data.');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  const refreshChat = useCallback(async (targetId: string = matchId) => {
    try {
      const res = await apiRequest<{ messages?: ChatMessageItem[] }>(`/api/matches/${targetId}/chat?limit=80`, { token: null });
      setChatMessages(Array.isArray(res?.messages) ? res.messages : []);
    } catch {
      // Keep current chat state
    }
  }, [matchId]);

  const appendLocalChat = useCallback((msg: ChatMessageItem) => {
    setChatMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
  }, []);

  useEffect(() => {
    setLoading(true);
    void refreshMatch(matchId);
    void refreshChat(matchId);

    const socket = io(getSocketBaseUrl(), {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      query: { matchId, since: String(lastSeqRef.current) },
      reconnection: true,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnectionState('connected');
      setIsOfflineSnapshot(false);
      // On reconnect, request missed balls strictly after our last received sequence number
      if (lastSeqRef.current > 0) {
        socket.emit('join_match', { matchId, since: lastSeqRef.current });
      }
    });

    socket.io.on('reconnect_attempt', () => {
      setConnectionState('reconnecting');
    });

    socket.on('disconnect', () => {
      setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
    });

    socket.on('connect_error', () => {
      setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
    });

    socket.on('ball', (event: { type: 'ball'; seq: number; matchId: string; ball: BallEventRecord; score: Record<string, unknown> }) => {
      if (!event || !event.ball || event.matchId !== matchId) return;
      if (typeof event.seq !== 'number' || seenSeqsRef.current.has(event.seq)) return;

      const scoreData = event.score ?? {};
      const isCatchUp = lastSeqRef.current > 0 && event.seq > lastSeqRef.current + 1;
      seenSeqsRef.current.add(event.seq);
      if (event.seq > lastSeqRef.current) {
        lastSeqRef.current = event.seq;
        setLastSeq(event.seq);
      }
      if (isCatchUp) {
        setReplayedCount((c) => c + 1);
      }

      setBalls((prev) => [event.ball, ...prev.filter((b) => b.seq !== event.seq)].sort((a, b) => b.seq - a.seq).slice(0, 60));

      // Trigger bonus browser wicket notification!
      if (event.ball.isWicket && notificationsRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('WICKET! — Krikbuzz Live', {
            body: `${event.ball.strikerName} OUT (${event.ball.wicketType ?? 'out'}) b ${event.ball.bowlerName}. Score: ${String(scoreData.runs ?? 0)}/${String(scoreData.wickets ?? 0)} (${String(scoreData.overs ?? '0.0')})`,
            icon: '/favicon.svg',
            tag: `wicket-${event.seq}`,
          });
        } catch {
          // Notification blocked
        }
      }

      // Optimistically update top-line scoreboard digits immediately (<10ms visual update)
      setDetail((prev) => {
        if (!prev || !prev.match || prev.match.id !== matchId || !prev.activeInnings) return prev;
        const nextRuns = Number(scoreData.runs ?? prev.activeInnings.runs);
        const nextWickets = Number(scoreData.wickets ?? prev.activeInnings.wickets);
        const nextLegal = Number(scoreData.legalBalls ?? prev.activeInnings.legalBalls);
        const nextOvers = String(scoreData.overs ?? prev.activeInnings.overs);
        const nextRR = Number(scoreData.runRate ?? prev.activeInnings.runRate);
        const nextRRR =
          scoreData.requiredRunRate !== undefined
            ? (scoreData.requiredRunRate as number | null)
            : prev.activeInnings.requiredRunRate;
        const updatedActive = {
          ...prev.activeInnings,
          runs: nextRuns,
          wickets: nextWickets,
          legalBalls: nextLegal,
          overs: nextOvers,
          runRate: nextRR,
          requiredRunRate: nextRRR,
        };
        const safeInnings = Array.isArray(prev.innings) ? prev.innings : [];
        return {
          ...prev,
          match: { ...prev.match, lastSeq: Math.max(prev.match.lastSeq, event.seq) },
          activeInnings: updatedActive,
          innings: safeInnings.map((i) => (i.inningsNumber === updatedActive.inningsNumber ? updatedActive : i)),
        };
      });

      // Debounced full snapshot refresh to keep batting/bowling cards & open prediction over authoritative
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(() => {
        void refreshMatch(matchId);
      }, 280);
    });

    socket.on('commentary', (event: { seq: number; ballId: string; text: string; isFallback: boolean; provider: string; model: string | null }) => {
      const info: CommentaryInfo = {
        text: event.text,
        isFallback: event.isFallback,
        provider: event.provider,
        model: event.model,
      };
      setBalls((prev) => prev.map((b) => (b.id === event.ballId || b.seq === event.seq ? { ...b, commentary: info } : b)));
    });

    socket.on('chat', (event: { message?: ChatMessageItem }) => {
      if (!event?.message || event.message.matchId !== matchId) return;
      const incoming = event.message;
      setChatMessages((prev) => (prev.some((m) => m.id === incoming.id) ? prev : [...prev, incoming]));
    });

    socket.on('leaderboard_update', () => {
      setLeaderboardVersion((v) => v + 1);
    });

    socket.on('innings_summary', (event: { data?: InningsSummaryRecord }) => {
      if (!event?.data) return;
      const summary = event.data;
      setDetail((prev) => {
        if (!prev) return prev;
        const safeSummaries = Array.isArray(prev.inningsSummaries) ? prev.inningsSummaries : [];
        const nextSummaries = [
          ...safeSummaries.filter((s) => s.inningsNumber !== summary.inningsNumber),
          summary,
        ].sort((a, b) => a.inningsNumber - b.inningsNumber);
        return { ...prev, inningsSummaries: nextSummaries };
      });
    });

    socket.on('match_update', () => {
      void refreshMatch(matchId);
    });

    const onOnline = () => {
      setConnectionState('reconnecting');
      void refreshMatch(matchId);
    };
    const onOffline = () => setConnectionState('offline');
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [matchId, refreshMatch, refreshChat]);

  return (
    <MatchRealtimeContext.Provider
      value={{
        matchId,
        detail,
        balls,
        chatMessages,
        connectionState,
        lastSeq,
        replayedCount,
        leaderboardVersion,
        loading,
        error,
        isOfflineSnapshot,
        notificationsEnabled,
        toggleNotifications,
        refreshMatch: () => refreshMatch(matchId),
        refreshChat: () => refreshChat(matchId),
        setMatchId,
        appendLocalChat,
      }}
    >
      {children}
    </MatchRealtimeContext.Provider>
  );
};

export function useMatchRealtime(): MatchRealtimeValue {
  const ctx = useContext(MatchRealtimeContext);
  if (!ctx) throw new Error('useMatchRealtime must be used inside MatchRealtimeProvider');
  return ctx;
}
