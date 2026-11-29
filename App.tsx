import React, { useState, useEffect, useReducer, useRef } from 'react';
import { flushSync } from 'react-dom';
import mqtt from 'mqtt';
import { Card, ChatMessage, CompletedTrick, GameState, Player, Spectator, Suit } from './types';
import { sounds } from './utils/sound';
import { flipTransition } from '@laurelwood/card-class';
import { loadSession, saveSession, clearSession, SavedSession, SessionSecurity } from './utils/session';
import {
  createIdentity, restoreIdentity, serializeIdentity, makeInvite, parseInvite,
  createHostTransport, createClientTransport, HostTransport, ClientTransport, WirePacket,
} from './utils/secureTransport';
import { redactStateForSeat, sanitizeClientAction, revealPlayedCard, applyAnnouncedPlay, MovePayload } from './utils/multiplayer';
import {
  ROYALS_ANIM_DURATION_MS, AI_BID_DELAY_MS, AI_STAKES_DELAY_MS, AI_TRUMP_DELAY_MS, AI_PLAY_DELAY_MS, TRICK_REVEAL_DELAY_MS,
  EMPTY_SLOT_NAME, CHAT_MAX_LEN,
} from './constants';
import {
  NUM_PLAYERS, NUM_TRICKS,
  MIN_BID, MAX_BID,
  hasRoyals,
  getTrickStrength,
  getPointsForCard,
} from './rules';
import { Action, INITIAL_STATE, makeEmptyPlayer, gameReducer } from './gameReducer';
import { GameProvider, GameContextValue } from './GameContext';
import { MobileView } from './views/MobileView';
import { DesktopView } from './views/DesktopView';
import { Lobby } from './views/Lobby';
import {
  getPlayableCards, getPlayableCardsHidingTrump, canFollowSuit, getTrickWinner,
  bidderCanStillMakeIt, bidderAlreadyHome, getBotConcedeResponse, canRevealTrump as canRevealTrumpForPlayer,
} from './utils/gameLogic';

const MQTT_BROKER = 'wss://broker.emqx.io:8084/mqtt';

export default function App() {
  const [state, dispatch] = useReducer(gameReducer, INITIAL_STATE);

  // Local UI state
  const [showMyCaptures, setShowMyCaptures] = useState(false);
  const [visualThrow, setVisualThrow] = useState<{ cardId: string; playerIndex: number } | null>(null);
  const [mobileOpponentSource, setMobileOpponentSource] = useState<{ cardId: string; playerIndex: number } | null>(null);
  const [sweepingToPlayer, setSweepingToPlayer] = useState<number | null>(null);
  const aiThinkingRef = useRef(false);
  // Scripted reveal sequence:
  //   idle → trump-toast → (royals-prompt | royals-toast) → idle
  // While non-idle, AI is paused and the top-left TrumpBadge is hidden so
  // the user can watch one announcement at a time.
  type RevealPhase = 'idle' | 'trump-toast' | 'royals-prompt' | 'royals-toast';
  const [revealPhase, setRevealPhase] = useState<RevealPhase>('idle');
  const trumpSeqRef = useRef(false);
  const trickCompletingRef = useRef(false);
  const logEndRef = useRef<HTMLDivElement>(null);

  // Mobile layout
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  const [mobileLogOpen, setMobileLogOpen] = useState(false);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [chatUnread, setChatUnread] = useState(0);
  const lastSeenChatLenRef = useRef(0);

  // Networking state
  const [isMultiplayer, setIsMultiplayer] = useState(false);
  const [isHost, setIsHost] = useState(false);
  const [peerId, setPeerId] = useState('');
  const [joinId, setJoinId] = useState('');
  const [invite, setInvite] = useState('');
  const [playerName, setPlayerName] = useState(() => localStorage.getItem('nine_playerName') || '');
  const [myIndex, setMyIndex] = useState(0);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() => loadSession());
  const [isSpectator, setIsSpectator] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const mqttClientRef = useRef<mqtt.MqttClient | null>(null);
  const handleDataRef = useRef<(data: any) => void>(() => {});
  const stateRef = useRef(state);
  const peerIdRef = useRef('');
  const isOrchestratingRef = useRef(false);
  const pendingSyncStateRef = useRef<GameState | null>(null);
  const clientRejoinRef = useRef<{ roomId: string; name: string; myPeerId: string } | null>(null);
  const wakeLockRef = useRef<any | null>(null);
  const hostInitializedRef = useRef(false);
  const hostRoomIdRef = useRef<string | null>(null);
  const hostTransportRef = useRef<HostTransport | null>(null);
  const clientTransportRef = useRef<ClientTransport | null>(null);
  const sessionSecurityRef = useRef<SessionSecurity | null>(null);
  const lastSeenRef = useRef(new Map<string, number>());
  const broadcastStateRef = useRef<(snapshot: GameState) => void>(() => {});
  const sendClientRef = useRef<(payload: any) => void>(() => {});
  const clientHandshakeRef = useRef<() => void>(() => {});
  const lastHostMessageRef = useRef(0);
  const orchestratePlayRef = useRef<(payload: MovePayload) => Promise<void>>(async () => {});

  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { peerIdRef.current = peerId; }, [peerId]);
  useEffect(() => { localStorage.setItem('nine_playerName', playerName); }, [playerName]);

  // ── Screen wake lock ──
  useEffect(() => {
    if (state.gamePhase === 'LOBBY' || state.gamePhase === 'GAME_OVER') return;
    const lock = async () => {
      try {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') {
          wakeLockRef.current = await (navigator as any).wakeLock.request('screen');
        }
      } catch (e) { /* ignore */ }
    };
    lock();
    const onVis = () => { if (document.visibilityState === 'visible') lock(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [state.gamePhase]);

  // ── Host-side rebroadcast on wake ──
  useEffect(() => {
    if (!isMultiplayer || !isHost) return;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const client = mqttClientRef.current;
      const roomId = hostRoomIdRef.current;
      if (!client || !roomId) return;
      try {
        if (!client.connected) { client.reconnect(); return; }
      } catch { /* fall through */ }
      try {
        broadcastStateRef.current(stateRef.current);
      } catch (e) { console.error('Host wake rebroadcast error:', e); }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, [isMultiplayer, isHost]);

  useEffect(() => {
    if (!isMultiplayer || isHost) return;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const info = clientRejoinRef.current;
      const client = mqttClientRef.current;
      if (!info || !client) return;
      try {
        if (!client.connected) { client.reconnect(); return; }
      } catch { /* fall through */ }
      try {
        clientHandshakeRef.current();
      } catch (e) { console.error('Client re-associate error:', e); }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, [isMultiplayer, isHost]);

  useEffect(() => {
    if (!isMultiplayer || !isHost || !state.roomId) return;
    if (state.gamePhase === 'LOBBY') return;
    if (state.gamePhase === 'GAME_OVER') { clearSession(); return; }
    const security = sessionSecurityRef.current;
    if (security) saveSession({ role: 'host', roomId: state.roomId, playerName, state, security });
  }, [isMultiplayer, isHost, state, playerName]);

  // Mirror host session persistence on the client side, but only once the
  // game is actually under way. Saving in LOBBY would surface a stale
  // resume hint after a player leaves a room before the round starts.
  useEffect(() => {
    if (!isMultiplayer || isHost || !state.roomId || !peerId) return;
    if (state.gamePhase === 'LOBBY' || state.gamePhase === 'GAME_OVER') {
      clearSession();
      return;
    }
    const me = state.players.find(p => p.peerId === peerId);
    const security = sessionSecurityRef.current;
    if (!security) return;
    saveSession({
      role: 'client',
      roomId: state.roomId,
      playerName: me?.name || playerName,
      myPeerId: peerId,
      security,
    });
  }, [isMultiplayer, isHost, state.roomId, state.gamePhase, state.players, peerId, playerName]);

  // ── Reveal sequence: trump toast → (royals prompt / royals toast) → idle ──
  const TRUMP_TOAST_MS = 2200;
  useEffect(() => {
    if (!state.trumpRevealed) { trumpSeqRef.current = false; return; }
    if (trumpSeqRef.current) return;
    trumpSeqRef.current = true;
    sounds.reveal();
    setRevealPhase('trump-toast');

    const t = window.setTimeout(() => {
      const trump = stateRef.current.trumpSuit;
      const players = stateRef.current.players;
      const alreadyResolved = stateRef.current.royalsResolved;
      if (stateRef.current.royalsDeclared) {
        sounds.royals(); setRevealPhase('royals-toast'); return;
      }
      const holder = trump && !alreadyResolved
        ? players.find(p => hasRoyals(p.hand, trump))
        : null;
      if (!holder) { setRevealPhase(alreadyResolved ? 'idle' : 'royals-prompt'); return; }
      if (holder.isHuman) {
        setRevealPhase('royals-prompt');
      } else {
        // Bots auto-declare. The `royals-toast → idle` effect below handles
        // the subsequent timeout so we never race with its cleanup.
        dispatch({ type: 'DECLARE_ROYALS', payload: { playerIndex: holder.id } });
        sounds.royals();
        setRevealPhase('royals-toast');
      }
    }, TRUMP_TOAST_MS);

    return () => { window.clearTimeout(t); };
  }, [state.trumpRevealed]);

  // Royals decision arrived (declared or skipped) → advance the phase.
  // Runs on every peer including non-holders, so all clients exit
  // 'royals-prompt' once the holder broadcasts their choice.
  useEffect(() => {
    if (revealPhase !== 'royals-prompt') return;
    if (state.royalsDeclared) {
      sounds.royals();
      setRevealPhase('royals-toast');
    } else if (state.royalsResolved) {
      setRevealPhase('idle');
    }
  }, [state.royalsDeclared, state.royalsResolved, revealPhase]);

  // Owns the royals-toast → idle timeout in its own effect so the cleanup
  // triggered by the very setState above doesn't cancel the timer.
  useEffect(() => {
    if (revealPhase !== 'royals-toast') return;
    const t = window.setTimeout(() => setRevealPhase('idle'), ROYALS_ANIM_DURATION_MS);
    return () => window.clearTimeout(t);
  }, [revealPhase]);

  // Every broker packet is encrypted to one authenticated peer. No table
  // snapshots, actions, identities, or reconnect messages use a plaintext path.
  const publishWire = (packet: WirePacket) => {
    const client = mqttClientRef.current;
    if (client) client.publish(`nine_game_${packet.roomId}`, JSON.stringify(packet));
  };
  const sendToPeer = (peer: string, payload: any) => {
    const transport = hostTransportRef.current;
    if (transport) void transport.seal(peer, payload).then(publishWire).catch(() => {});
  };
  const sendClient = (payload: any) => {
    const transport = clientTransportRef.current;
    if (transport?.ready) void transport.seal(payload).then(publishWire).catch(() => {});
  };
  sendClientRef.current = sendClient;
  const broadcastState = (snapshot: GameState) => {
    for (const player of snapshot.players) {
      if (player.id !== 0 && player.isHuman && player.peerId) {
        sendToPeer(player.peerId, { type: 'SYNC_STATE', payload: redactStateForSeat(snapshot, player.id) });
      }
    }
    for (const spectator of snapshot.spectators ?? []) {
      sendToPeer(spectator.peerId, { type: 'SYNC_STATE', payload: redactStateForSeat(snapshot) });
    }
  };
  broadcastStateRef.current = broadcastState;
  const broadcastMessage = (payload: any) => {
    const snapshot = stateRef.current;
    for (const peer of [
      ...snapshot.players.filter(p => p.id !== 0 && p.isHuman && p.peerId).map(p => p.peerId!),
      ...(snapshot.spectators ?? []).map(p => p.peerId),
    ]) sendToPeer(peer, payload);
  };

  useEffect(() => {
    if (isHost && isMultiplayer && state.roomId) broadcastState(state);
  }, [state, isHost, isMultiplayer]);

  useEffect(() => {
    if (!isHost || !isMultiplayer || !state.roomId) return;
    const interval = setInterval(() => {
      const client = mqttClientRef.current;
      if (!client?.connected) { client?.reconnect(); return; }
      broadcastStateRef.current(stateRef.current);
      const now = Date.now();
      for (const player of stateRef.current.players) {
        if (player.id !== 0 && player.isHuman && player.peerId && player.isOnline
          && now - (lastSeenRef.current.get(player.peerId) ?? now) > 35_000) {
          dispatch({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: player.peerId } });
        }
      }
    }, 5000);
    return () => clearInterval(interval);
  }, [isHost, isMultiplayer, state.roomId]);

  useEffect(() => {
    if (isHost || !isMultiplayer) return;
    const interval = setInterval(() => {
      if (!clientTransportRef.current?.ready || Date.now() - lastHostMessageRef.current > 15_000) {
        clientHandshakeRef.current();
      } else sendClientRef.current({ type: 'PING' });
    }, 10_000);
    return () => clearInterval(interval);
  }, [isHost, isMultiplayer]);

  useEffect(() => {
    handleDataRef.current = (verified: { peerId: string; payload: any }) => {
      const s = stateRef.current;
      // Commit a seat or action before accepting another authenticated message.
      const commit = (action: Action) => flushSync(() => dispatch(action));
      const peer = verified.peerId;
      const data = verified.payload;
      if (!s.roomId || !data || typeof data.type !== 'string') return;
      lastSeenRef.current.set(peer, Date.now());
      if (data.type === 'PING') return;
      if (data.type === 'PLAYER_JOINED') {
        const name = typeof data.payload?.name === 'string' ? data.payload.name.trim().slice(0, 15) : '';
        if (!name) return;
        const specs = s.spectators ?? [];
        const recon = s.players.findIndex(p => p.peerId === peer && p.isHuman);
        if (recon !== -1) {
          const players = s.players.map((p, i) => i === recon ? { ...p, isOnline: true } : p);
          commit({ type: 'UPDATE_PLAYERS', payload: players });
          sendToPeer(peer, { type: 'JOIN_ACCEPTED', role: 'player', playerIndex: recon });
          broadcastState({ ...s, players });
          return;
        }
        if (specs.some(p => p.peerId === peer)) {
          sendToPeer(peer, { type: 'JOIN_ACCEPTED', role: 'spectator' });
          sendToPeer(peer, { type: 'SYNC_STATE', payload: redactStateForSeat(s) });
          return;
        }
        if (s.players.some(p => p.isHuman && p.name === name) || specs.some(p => p.name === name)) {
          sendToPeer(peer, { type: 'JOIN_REJECTED', reason: 'NAME_TAKEN' }); return;
        }
        if (s.gamePhase === 'LOBBY') {
          const slot = s.players.findIndex((p, i) => i !== 0 && p.name === EMPTY_SLOT_NAME);
          if (slot !== -1) {
            const players = s.players.map((p, i) => i === slot
              ? { ...p, name, isHuman: true, peerId: peer, isOnline: true } : p);
            commit({ type: 'UPDATE_PLAYERS', payload: players });
            sendToPeer(peer, { type: 'JOIN_ACCEPTED', role: 'player', playerIndex: slot });
            broadcastState({ ...s, players }); return;
          }
          sendToPeer(peer, { type: 'JOIN_REJECTED', reason: 'LOBBY_FULL' }); return;
        }
        const spectator: Spectator = { name, peerId: peer };
        commit({ type: 'ADD_SPECTATOR', payload: spectator });
        sendToPeer(peer, { type: 'JOIN_ACCEPTED', role: 'spectator' });
        broadcastState({ ...s, spectators: [...specs, spectator] });
        return;
      }
      if (data.type === 'CLIENT_ACTION') {
        const action = sanitizeClientAction(s, peer, data.payload);
        if (!action) return;
        if (action.type === 'PLAY_CARD') {
          if (isOrchestratingRef.current) return;
          publishMoveAnnounce(action.payload);
          void executeOrchestratedPlay(action.payload);
        } else commit(action);
        return;
      }
      if (data.type === 'PLAYER_LEAVE') {
        if ((s.spectators ?? []).some(p => p.peerId === peer)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId: peer } }); return;
        }
        const seat = s.players.findIndex(p => p.peerId === peer && p.isHuman && p.id !== 0);
        if (seat < 0) return;
        if (s.gamePhase === 'LOBBY') {
          commit({ type: 'UPDATE_PLAYERS', payload: s.players.map((p, i) => i === seat
            ? makeEmptyPlayer(i, EMPTY_SLOT_NAME, false) : p) });
        } else commit({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: peer } });
      }
    };
  });

  const initHostWithRef = async (resume?: Extract<SavedSession, { role: 'host' }>) => {
    try {
      if (!globalThis.crypto?.subtle) throw new Error('Secure rooms require HTTPS or localhost.');
      if (resume && !resume.security) throw new Error('This saved room needs a new invitation. Create a new room.');
      const identity = resume ? await restoreIdentity(resume.security!.identity) : await createIdentity();
      const roomId = resume?.roomId ?? Array.from(crypto.getRandomValues(new Uint8Array(4)), n =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[n % 36]).join('');
      if (!/^[A-Z0-9]{4}$/.test(roomId)) throw new Error('Invalid saved room. Create a new room.');
      if (resume && resume.security!.hostPublicKey !== identity.publicKey) throw new Error('Saved host identity does not match.');
      sessionSecurityRef.current = { identity: await serializeIdentity(identity), hostPublicKey: identity.publicKey };
      hostTransportRef.current = createHostTransport(identity, roomId);
      clientTransportRef.current = null;
      setPeerId(identity.peerId); peerIdRef.current = identity.peerId;
      setInvite(makeInvite(roomId, identity.publicKey));
      setIsMultiplayer(true); setIsHost(true); setIsDisconnected(false); setIsSpectator(false); setJoinError(null);
      hostInitializedRef.current = false; hostRoomIdRef.current = roomId;
      lastSeenRef.current.clear();
      for (const player of resume?.state.players ?? []) if (player.peerId) lastSeenRef.current.set(player.peerId, Date.now());
      const client = mqtt.connect(MQTT_BROKER, { keepalive: 15, reschedulePings: true });
      mqttClientRef.current = client;
      client.on('connect', () => {
        setIsDisconnected(false);
        client.subscribe(`nine_game_${roomId}`, err => {
          if (err) { setJoinError('Unable to connect to this room.'); return; }
          if (!hostInitializedRef.current) {
            hostInitializedRef.current = true;
            if (resume) dispatch({ type: 'SET_GAME_STATE', payload: resume.state });
            else {
              dispatch({ type: 'INIT_LOBBY', payload: { isHost: true, roomId, hostName: playerName || 'You (Host)' } });
              dispatch({ type: 'UPDATE_PLAYERS', payload: [
                makeEmptyPlayer(0, playerName || 'You (Host)', true, identity.peerId),
                ...[1, 2, 3].map(i => makeEmptyPlayer(i, EMPTY_SLOT_NAME, false)),
              ] });
            }
          } else broadcastStateRef.current(stateRef.current);
        });
      });
      client.on('message', (_topic, message) => {
        let packet: unknown;
        try { packet = JSON.parse(message.toString()); } catch { return; }
        void hostTransportRef.current?.receive(packet).then(result => {
          if (result.reply) publishWire(result.reply);
          if (result.message) handleDataRef.current(result.message);
        });
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (error) { setJoinError(error instanceof Error ? error.message : 'Unable to create a secure room.'); }
  };

  const joinGame = async (resume?: Extract<SavedSession, { role: 'client' }>) => {
    try {
      if (!globalThis.crypto?.subtle) throw new Error('Secure rooms require HTTPS or localhost.');
      if (resume && !resume.security) throw new Error('This saved room needs a new invitation from its host.');
      const invitation = resume ? parseInvite(makeInvite(resume.roomId, resume.security!.hostPublicKey)) : parseInvite(joinId);
      if (!invitation) throw new Error('Paste the full invitation shared by the host.');
      const { roomId, hostPublicKey } = invitation;
      const identity = resume ? await restoreIdentity(resume.security!.identity) : await createIdentity();
      const name = (resume?.playerName ?? playerName).trim().slice(0, 15) || `Player ${identity.peerId.slice(0, 4)}`;
      sessionSecurityRef.current = { identity: await serializeIdentity(identity), hostPublicKey };
      const transport = createClientTransport(identity, roomId, hostPublicKey);
      clientTransportRef.current = transport; hostTransportRef.current = null;
      setPeerId(identity.peerId); peerIdRef.current = identity.peerId;
      setJoinId(makeInvite(roomId, hostPublicKey));
      setIsMultiplayer(true); setIsHost(false); setIsDisconnected(true); setIsSpectator(false); setJoinError(null);
      clientRejoinRef.current = { roomId, name, myPeerId: identity.peerId };
      const client = mqtt.connect(MQTT_BROKER, { keepalive: 15, reschedulePings: true });
      mqttClientRef.current = client;
      let confirmedRole: 'player' | 'spectator' | null = null;
      clientHandshakeRef.current = () => { void transport.hello().then(publishWire).catch(() => {}); };
      client.on('connect', () => {
        client.subscribe(`nine_game_${roomId}`, err => {
          if (err) { setJoinError('Unable to connect to this room.'); return; }
          clientHandshakeRef.current();
        });
      });
      client.on('message', (_topic, message) => {
        let packet: unknown;
        try { packet = JSON.parse(message.toString()); } catch { return; }
        void transport.receive(packet).then(result => {
          if (result.ready || result.message) lastHostMessageRef.current = Date.now();
          if (result.ready) {
            sendClientRef.current({ type: 'PLAYER_JOINED', payload: { name } }); return;
          }
          if (!result.message) return;
          const data = result.message.payload;
          if (data?.type === 'JOIN_REJECTED') {
            setJoinError(data.reason === 'NAME_TAKEN' ? 'A player with that name is already in this room.' : 'This room is full.');
            clearSession(); clientRejoinRef.current = null; mqttClientRef.current = null;
            clientTransportRef.current = null; setIsMultiplayer(false); setIsDisconnected(false);
            client.end(true); return;
          }
          if (data?.type === 'JOIN_ACCEPTED') {
            if (data.role !== 'player' && data.role !== 'spectator') return;
            confirmedRole = data.role; setIsDisconnected(false); setIsSpectator(data.role === 'spectator');
            if (data.role === 'player') setMyIndex(data.playerIndex);
            return;
          }
          if (!confirmedRole) return;
          if (data?.type === 'SYNC_STATE') {
            const snapshot = data.payload as GameState;
            if (confirmedRole === 'player') {
              const me = snapshot.players.find(p => p.peerId === identity.peerId);
              if (!me) return;
              setMyIndex(me.id);
            }
            if (isOrchestratingRef.current) pendingSyncStateRef.current = snapshot;
            else dispatch({ type: 'SET_GAME_STATE', payload: snapshot });
          } else if (data?.type === 'MOVE_ANNOUNCE') {
            const prepared = revealPlayedCard(stateRef.current, data.payload);
            if (prepared !== stateRef.current) {
              stateRef.current = prepared;
              flushSync(() => dispatch({ type: 'SET_GAME_STATE', payload: prepared }));
            }
            void orchestratePlayRef.current(data.payload);
          }
        });
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (error) { setJoinError(error instanceof Error ? error.message : 'Unable to join a secure room.'); }
  };

  // ── Auto-scroll game log ──
  useEffect(() => { logEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [state.gameLog]);

  // ── Animation constants ──
  const FLIP_FLY_MS = 900;
  const FLIP_SWEEP_MS = 900;

  /**
   * Orchestrates a PLAY_CARD action with animations.
   * payload shape: { playerIndex, cardId }
   */
  const executeOrchestratedPlay = async (payload: MovePayload) => {
    // Bail before sound/animation if this play would be rejected by the
    // reducer anyway. Otherwise duplicate MOVE_ANNOUNCEs (broker redelivery
    // or rebroadcast races) buzz the throw sound repeatedly while leaving
    // state unchanged.
    const cur = stateRef.current;
    const player = cur.players[payload.playerIndex];
    if (
      !player ||
      cur.gamePhase !== 'PLAYING' ||
      cur.currentTurn !== payload.playerIndex ||
      cur.currentTrick.length >= NUM_PLAYERS ||
      !player.hand.some(c => c.id === payload.cardId) ||
      (!cur.trumpRevealed && cur.seventhCardId === payload.cardId)
    ) {
      return;
    }
    if (isHost && gameReducer(cur, { type: 'PLAY_CARD', payload }) === cur) return;
    isOrchestratingRef.current = true;
    const isOpponent = payload.playerIndex !== myIndex;
    if (isOpponent) {
      flushSync(() => setMobileOpponentSource({
        cardId: payload.cardId,
        playerIndex: payload.playerIndex,
      }));
    }
    try {
      sounds.throwCard();
      await flipTransition(() => {
        setMobileOpponentSource(null);
        if (isMultiplayer && !isHost) {
          dispatch({ type: 'SET_GAME_STATE', payload: applyAnnouncedPlay(stateRef.current, payload) });
        } else dispatch({ type: 'PLAY_CARD', payload });
      }, FLIP_FLY_MS);
    } finally {
      isOrchestratingRef.current = false;
      const pending = pendingSyncStateRef.current;
      if (pending) {
        pendingSyncStateRef.current = null;
        const me = pending.players.find(p => p.peerId === peerIdRef.current);
        if (me) setMyIndex(me.id);
        dispatch({ type: 'SET_GAME_STATE', payload: pending });
      }
    }
  };
  orchestratePlayRef.current = executeOrchestratedPlay;

  const publishMoveAnnounce = (payload: { playerIndex: number; cardId: string }) => {
    if (!isHost) return;
    const current = stateRef.current;
    if (gameReducer(current, { type: 'PLAY_CARD', payload }) === current) return;
    const playedCard = current.players[payload.playerIndex]?.hand.find(c => c.id === payload.cardId);
    if (playedCard) broadcastMessage({ type: 'MOVE_ANNOUNCE', payload: { ...payload, playedCard } });
  };

  // ── Trick completion: when 4 cards played, reveal winner, sweep cards ──
  // Runs on every peer (host and clients) so each one animates locally.
  // The reducer is deterministic, so everyone computes the same post-trick
  // state; the host's SYNC_STATE arriving during the animation gets queued
  // via isOrchestratingRef / pendingSyncStateRef and applied after.
  // Only the host dispatches END_ROUND — clients receive that via SYNC_STATE.
  useEffect(() => {
    if (state.gamePhase !== 'PLAYING') return;
    if (state.currentTrick.length !== NUM_PLAYERS) return;
    if (trickCompletingRef.current) return;
    trickCompletingRef.current = true;
    isOrchestratingRef.current = true;
    (async () => {
      await new Promise(r => setTimeout(r, TRICK_REVEAL_DELAY_MS));

      // Compute winner (for sweep animation target).
      const trumpActive = state.trumpRevealed;
      const winnerPlay = state.ledSuit
        ? getTrickWinner(state.currentTrick, state.ledSuit, state.trumpSuit, trumpActive)
        : state.currentTrick[0];
      const winnerIdx = winnerPlay.playerIndex;

      sounds.capture();
      await flipTransition(() => {
        setSweepingToPlayer(winnerIdx);
        dispatch({ type: 'COMPLETE_TRICK' });
      }, FLIP_SWEEP_MS);
      flushSync(() => {
        setSweepingToPlayer(null);
      });

      isOrchestratingRef.current = false;
      const pending = pendingSyncStateRef.current;
      if (pending) {
        pendingSyncStateRef.current = null;
        const me = pending.players.find(p => p.peerId === peerIdRef.current);
        if (me) setMyIndex(me.id);
        dispatch({ type: 'SET_GAME_STATE', payload: pending });
      }

      trickCompletingRef.current = false;

      // After last trick, finalize round — host only, clients follow via SYNC_STATE.
      const postState = stateRef.current;
      if (
        postState.completedTricks.length >= NUM_TRICKS &&
        postState.gamePhase === 'PLAYING' &&
        (!isMultiplayer || isHost)
      ) {
        await new Promise(r => setTimeout(r, 500));
        dispatch({ type: 'END_ROUND' });
      }
    })();
  }, [state.gamePhase, state.currentTrick.length, isHost, isMultiplayer]);

  // ── AI: bidding ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'BIDDING') return;
    const bidder = state.players[state.biddingTurn];
    if (!bidder || bidder.isHuman) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const turn = state.biddingTurn;
    const curBid = state.currentBid;
    const hand = bidder.hand;
    const isReclaimer = state.pairActive && state.pairPriority === turn;
    const timer = setTimeout(() => {
      const decision = aiChooseBid(hand, curBid, isReclaimer);
      if (decision === 'PASS') {
        dispatch({ type: 'PASS_BID', payload: { playerIndex: turn } });
      } else {
        sounds.bid();
        dispatch({ type: 'PLACE_BID', payload: { playerIndex: turn, amount: decision } });
      }
      aiThinkingRef.current = false;
    }, AI_BID_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.biddingTurn, state.currentBid, state.highBidder, state.pairActive, state.pairPriority, isHost, isMultiplayer]);

  // ── AI: double ──
  // Offers the contract to any bot defending it. One decision at a time, the
  // same way the redouble effect below works: the dispatch changes
  // `doubleDeclinedBy`, which re-fires this effect and picks up the partner.
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'DOUBLING') return;
    const bidder = state.players[state.bidWinner];
    if (!bidder) return;
    const pending = state.players.find(p =>
      p.team !== bidder.team && !p.isHuman && !state.doubleDeclinedBy.includes(p.id),
    );
    if (!pending) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const idx = pending.id;
    const hand = pending.hand;
    const bidValue = state.bidValue;
    const timer = setTimeout(() => {
      if (aiShouldDouble(hand, bidValue)) {
        sounds.bid();
        dispatch({ type: 'DOUBLE', payload: { playerIndex: idx } });
      } else {
        dispatch({ type: 'DECLINE_DOUBLE', payload: { playerIndex: idx } });
      }
      aiThinkingRef.current = false;
    }, AI_STAKES_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [
    state.gamePhase, state.bidWinner, state.bidValue,
    state.doubledBy, state.doubleDeclinedBy?.length,
    isHost, isMultiplayer,
  ]);

  // ── AI: redouble ──
  // Answers a double for any bot on the bidding team. Runs one decision at
  // a time: dispatching changes `redoubleDeclinedBy`, which re-fires this effect
  // and picks up the partner, so the single `aiThinkingRef` stays correct.
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'REDOUBLING') return;
    const bidder = state.players[state.bidWinner];
    if (!bidder) return;
    const pending = state.players.find(p =>
      p.team === bidder.team && !p.isHuman && !state.redoubleDeclinedBy.includes(p.id),
    );
    if (!pending) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const idx = pending.id;
    const hand = pending.hand;
    const bidValue = state.bidValue;
    const isBidWinner = idx === state.bidWinner;
    const timer = setTimeout(() => {
      if (aiShouldRedouble(hand, bidValue, isBidWinner)) {
        sounds.bid();
        dispatch({ type: 'REDOUBLE', payload: { playerIndex: idx } });
      } else {
        dispatch({ type: 'DECLINE_REDOUBLE', payload: { playerIndex: idx } });
      }
      aiThinkingRef.current = false;
    }, AI_STAKES_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [
    state.gamePhase, state.bidWinner, state.bidValue,
    // Optional chaining: this runs on every render, including one fed a state
    // snapshot from a build that predates these fields (stale saved session, or
    // a host still on the old version).
    state.redoubledBy, state.redoubleDeclinedBy?.length,
    isHost, isMultiplayer,
  ]);

  // ── AI: answering an offer to give up ──
  // A bot never opens the question; it only answers a teammate who has. It
  // agrees when the round is already decided — the bid is out of reach, or
  // already made — rather than on how badly things are going, so a human
  // cannot talk a bot into throwing a round that is still live.
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'PLAYING') return;
    if (state.concedeVotes.length === 0) return;
    const bidder = state.players[state.bidWinner];
    if (!bidder) return;

    const pending = state.players.find(p =>
      !p.isHuman
      && !state.concedeVotes.includes(p.id)
      && state.players.some(t => t.team === p.team && t.id !== p.id && state.concedeVotes.includes(t.id)),
    );
    if (!pending) return;

    // The bidding side gives up once the bid is out of reach; the defenders
    // once it has already been made. Either way the round is over on paper.
    const decided = pending.team === bidder.team
      ? !bidderCanStillMakeIt(state)
      : bidderAlreadyHome(state);
    if (!decided) return;

    const idx = pending.id;
    const timer = setTimeout(() => {
      dispatch({ type: 'TOGGLE_CONCEDE', payload: { playerIndex: idx } });
    }, AI_STAKES_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    state.gamePhase, state.concedeVotes?.length, state.completedTricks.length,
    isHost, isMultiplayer,
  ]);

  // ── AI: trump selection ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'CHOOSING_TRUMP') return;
    const chooser = state.players[state.bidWinner];
    if (!chooser || chooser.isHuman) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const hand = chooser.hand;
    const timer = setTimeout(() => {
      const suit = aiChooseTrump(hand);
      dispatch({ type: 'CHOOSE_TRUMP', payload: { playerIndex: state.bidWinner, suit } });
      aiThinkingRef.current = false;
    }, AI_TRUMP_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.bidWinner, isHost, isMultiplayer]);

  // ── AI: playing a card ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'PLAYING') return;
    if (state.currentTrick.length >= NUM_PLAYERS) return;
    if (revealPhase !== 'idle') return;
    const player = state.players[state.currentTurn];
    if (!player || player.isHuman) return;
    if (aiThinkingRef.current) return;
    if (player.hand.length === 0) return;
    aiThinkingRef.current = true;
    const timer = setTimeout(async () => {
      // Decide whether to reveal trump (if we can't follow suit and trump isn't revealed).
      const ledSuit = state.ledSuit;
      const cannotFollow = ledSuit != null && !canFollowSuit(player.hand, ledSuit);
      if (cannotFollow && !state.trumpRevealed && state.trumpSuit) {
        // Skip the reveal if our partner is already winning the trick — keep
        // trump hidden and slough an off-suit card instead. Trump isn't active
        // yet, so the current winner is the highest led-suit card.
        const ledPlays = state.currentTrick.filter(tp => tp.card.suit === ledSuit);
        const winnerIdx = ledPlays.length > 0
          ? ledPlays.reduce((b, p) => getTrickStrength(p.card.rank) > getTrickStrength(b.card.rank) ? p : b).playerIndex
          : -1;
        const partnerWinningPreReveal = winnerIdx >= 0
          && state.players[winnerIdx]?.team === player.team
          && winnerIdx !== state.currentTurn;
        if (!partnerWinningPreReveal) {
          // Reveal trump before playing. The reveal-sequence effect takes over
          // from here: it plays the trump toast, then (if any) the royals toast,
          // then flips revealPhase back to 'idle' so AI can resume.
          dispatch({ type: 'REVEAL_TRUMP', payload: { playerIndex: state.currentTurn } });
          aiThinkingRef.current = false;
          return;
        }
      }

      const botMustPlayTrump = state.trumpRevealed && state.revealerIndex === state.currentTurn;
      const chosen = aiChooseCard(
        player.hand,
        ledSuit,
        state.trumpSuit,
        state.trumpRevealed,
        botMustPlayTrump,
        state.currentTrick.map(tp => tp.card),
        state.currentTrick,
        state.players,
        state.currentTurn,
        state.bidWinner,
        state.highBidder,
        state.completedTricks,
      );
      if (!chosen) { aiThinkingRef.current = false; return; }

      const payload = { playerIndex: state.currentTurn, cardId: chosen.id };
      if (isMultiplayer) publishMoveAnnounce(payload);
      await executeOrchestratedPlay(payload);
      aiThinkingRef.current = false;
    }, AI_PLAY_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.currentTurn, state.currentTrick.length, state.ledSuit, state.trumpRevealed, isHost, isMultiplayer, revealPhase]);

  // ── Dispatch (local or network) ──
  const handleDispatch = (action: Action) => {
    if (isHost) {
      dispatch(action);
      return;
    }
    // Spectators have no action surface — block defensively in case any UI
    // path slips through.
    if (isSpectator) return;
    sendClient({ type: 'CLIENT_ACTION', payload: action });
  };

  // ── Chat notification sound (plays for messages from others, not our own) ──
  const prevChatLenRef = useRef<number | null>(null);
  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    if (prevChatLenRef.current === null) {
      prevChatLenRef.current = len;
      return;
    }
    if (len > prevChatLenRef.current) {
      const latest = state.chatLog[len - 1];
      if (latest && latest.playerIndex !== myIndex) sounds.chat();
    }
    prevChatLenRef.current = len;
  }, [state.chatLog, myIndex]);

  // ── Chat unread tracking. Bumps while chat is closed; resets on open. ──
  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    const prev = lastSeenChatLenRef.current;
    if (isMobile && mobileChatOpen) {
      lastSeenChatLenRef.current = len;
      return;
    }
    if (len > prev) {
      setChatUnread(u => u + (len - prev));
    }
    lastSeenChatLenRef.current = len;
  }, [state.chatLog, isMobile, mobileChatOpen]);

  // ── Chat helpers ──
  const markChatRead = () => {
    lastSeenChatLenRef.current = state.chatLog?.length ?? 0;
    setChatUnread(0);
  };

  const sendChat = (text: string) => {
    if (!isMultiplayer) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    const sender = state.players[myIndex];
    if (!sender) return;
    const msg: ChatMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      playerIndex: myIndex,
      name: sender.name,
      team: sender.team,
      text: trimmed.slice(0, CHAT_MAX_LEN),
      ts: Date.now(),
    };
    handleDispatch({ type: 'SEND_CHAT', payload: msg });
  };

  // ── Trump-reveal decision (for non-bidder humans who can't follow suit) ──
  // Show a one-off modal per (trick, player) asking whether to ask for a reveal.
  // Once they pick, the choice sticks for that turn even if state updates.
  // Spectators never have a "me" — even if myIndex defaults to 0, none of the
  // turn/legality/eligibility checks below should ever return true for them.
  const me = isSpectator ? undefined : state.players[myIndex];
  const canFollow = me && state.ledSuit ? canFollowSuit(me.hand, state.ledSuit) : true;
  const isMyTurnRaw = !isSpectator
    && state.currentTurn === myIndex
    && state.gamePhase === 'PLAYING'
    && state.currentTrick.length < NUM_PLAYERS
    && revealPhase === 'idle';

  // The seventh card, while trump is still secret and it's still in my hand.
  // Non-null only for the bidder who called it — nobody else holds that card.
  // The in-hand test also rules out the window on a non-host client where every
  // hand is empty but the round hasn't ended yet (local END_TRICK of trick 8
  // has run; the host's END_ROUND hasn't synced), which would otherwise read as
  // a forced reveal below.
  const myHiddenTrumpCardId =
    !state.trumpRevealed && state.seventhCardId && me?.hand.some(c => c.id === state.seventhCardId)
      ? state.seventhCardId
      : null;

  // ── Legal cards for my turn ──
  // May be EMPTY when I hold the hidden seventh card — see mustRevealTrump.
  const legalCardIds = new Set<string>();
  const isMyTurn = isMyTurnRaw;
  if (isMyTurn && me) {
    const mustPlayTrump = state.trumpRevealed && state.revealerIndex === myIndex;
    const legal = getPlayableCardsHidingTrump(
      me.hand, state.ledSuit, mustPlayTrump, state.trumpSuit, myHiddenTrumpCardId,
    );
    for (const c of legal) legalCardIds.add(c.id);
  }

  // Every other card is spent or illegal, so the seventh card is all that's
  // left — revealing trump is the only way forward.
  const mustRevealTrump = !!(
    isMyTurnRaw && me && myHiddenTrumpCardId && state.trumpSuit && legalCardIds.size === 0
  );

  // Reveal-trump is now opt-in via a small on-felt button rather than a
  // blocking modal. The player can simply play a legal card; if they want
  // to ask the bidder to declare trump first, they click the button. The
  // forced case is the exception: it also fires when they *can* follow suit
  // (their only card of the led suit is the seventh) and when leading, so it
  // can't sit behind the `ledSuit && !canFollow` test.
  const canRevealTrump = !!(
    isMyTurnRaw
    && me
    && canRevealTrumpForPlayer(state, myIndex)
  );

  // ── Bidding helpers ──
  const canBid = !isSpectator && state.gamePhase === 'BIDDING' && state.biddingTurn === myIndex;
  // Reclaimers (the player just outbid) may match the current bid; everyone
  // else must strictly raise.
  const iAmReclaimer = state.pairActive && state.pairPriority === myIndex;
  const minBidAmount = state.currentBid == null
    ? MIN_BID
    : (iAmReclaimer ? state.currentBid : state.currentBid + 1);
  // ── Double: the defending side's answer to a settled contract. Either
  // defender may take it, and each only gets one say.
  const canDouble = !!(
    !isSpectator &&
    state.gamePhase === 'DOUBLING' &&
    state.bidWinner >= 0 &&
    me &&
    state.players[state.bidWinner] &&
    me.team !== state.players[state.bidWinner].team &&
    state.doubledBy < 0 &&
    !state.doubleDeclinedBy.includes(myIndex)
  );

  // ── Redouble: the bidding team's answer to a double. Either the bid
  // winner or their partner may take it, and each only gets one say.
  const canRedouble = !!(
    !isSpectator &&
    state.gamePhase === 'REDOUBLING' &&
    state.bidWinner >= 0 &&
    me &&
    state.players[state.bidWinner] &&
    me.team === state.players[state.bidWinner].team &&
    state.redoubledBy < 0 &&
    !state.redoubleDeclinedBy.includes(myIndex)
  );

  // ── Trump helpers ──
  const canChooseTrump = !isSpectator && state.gamePhase === 'CHOOSING_TRUMP' && state.bidWinner === myIndex;

  // ── Royals (human) ──
  const canDeclareRoyals = !!(
    !isSpectator &&
    state.gamePhase === 'PLAYING' &&
    state.trumpRevealed &&
    state.trumpSuit &&
    me &&
    hasRoyals(me.hand, state.trumpSuit) &&
    !state.royalsDeclared
  );

  // ── Giving up ──
  // Offered at any point during play; it only takes effect once the whole side
  // has offered, so one player cannot hand the round away on their own.
  const canConcede = !isSpectator && state.gamePhase === 'PLAYING' && !!me;
  const iOfferedToConcede = !!me && state.concedeVotes.includes(myIndex);
  const botConcedeResponse = getBotConcedeResponse(state, myIndex);
  const partnerOfferedToConcede = !!me && state.players.some(
    p => p.team === me.team && p.id !== myIndex && state.concedeVotes.includes(p.id),
  );

  // ── Human actions ──
  const executePlayCard = (cardId: string) => {
    if (!isMyTurn || !me) return;
    if (!legalCardIds.has(cardId)) return;
    if (revealPhase !== 'idle') return;
    const payload = { playerIndex: myIndex, cardId };
    if (isOrchestratingRef.current) return;
    if (isMultiplayer && !isHost) {
      sendClient({ type: 'CLIENT_ACTION', payload: { type: 'PLAY_CARD', payload } });
      return;
    }
    if (isMultiplayer) publishMoveAnnounce(payload);
    executeOrchestratedPlay(payload);
  };

  const executeToggleConcede = () => {
    if (!canConcede) return;
    handleDispatch({ type: 'TOGGLE_CONCEDE', payload: { playerIndex: myIndex } });
  };

  const executeRevealTrump = () => {
    if (!canRevealTrump) return;
    handleDispatch({ type: 'REVEAL_TRUMP', payload: { playerIndex: myIndex } });
  };

  const executeBid = (amount: number) => {
    if (!canBid) return;
    if (amount < minBidAmount || amount > MAX_BID) return;
    sounds.bid();
    handleDispatch({ type: 'PLACE_BID', payload: { playerIndex: myIndex, amount } });
  };

  const executePass = () => {
    if (!canBid) return;
    handleDispatch({ type: 'PASS_BID', payload: { playerIndex: myIndex } });
  };

  const executeDouble = () => {
    if (!canDouble) return;
    sounds.bid();
    handleDispatch({ type: 'DOUBLE', payload: { playerIndex: myIndex } });
  };

  const executeDeclineDouble = () => {
    if (!canDouble) return;
    handleDispatch({ type: 'DECLINE_DOUBLE', payload: { playerIndex: myIndex } });
  };

  const executeRedouble = () => {
    if (!canRedouble) return;
    sounds.bid();
    handleDispatch({ type: 'REDOUBLE', payload: { playerIndex: myIndex } });
  };

  const executeDeclineRedouble = () => {
    if (!canRedouble) return;
    handleDispatch({ type: 'DECLINE_REDOUBLE', payload: { playerIndex: myIndex } });
  };

  // Neither trump call deals. The last four cards go out inside the reducer
  // once the double and redouble windows have closed.
  const executeChooseTrump = (suit: Suit) => {
    if (!canChooseTrump) return;
    handleDispatch({ type: 'CHOOSE_TRUMP', payload: { playerIndex: myIndex, suit } });
  };

  const executeDeclareSeventhCard = () => {
    if (!canChooseTrump) return;
    handleDispatch({ type: 'DECLARE_SEVENTH_CARD', payload: { playerIndex: myIndex } });
  };

  const executeDeclareRoyals = () => {
    if (!canDeclareRoyals) return;
    handleDispatch({ type: 'DECLARE_ROYALS', payload: { playerIndex: myIndex } });
  };

  const executeDeclineRoyals = () => {
    if (revealPhase !== 'royals-prompt') return;
    if (!canDeclareRoyals) return;
    handleDispatch({ type: 'SKIP_ROYALS', payload: { playerIndex: myIndex } });
  };

  // Map player indices to visual positions
  const positionFor = (pIndex: number): 'bottom' | 'left' | 'top' | 'right' => {
    const positions = ['bottom', 'left', 'top', 'right'] as const;
    return positions[(pIndex - myIndex + NUM_PLAYERS) % NUM_PLAYERS];
  };

  const topPlayer    = state.players.findIndex((_, i) => positionFor(i) === 'top');
  const leftPlayer   = state.players.findIndex((_, i) => positionFor(i) === 'left');
  const rightPlayer  = state.players.findIndex((_, i) => positionFor(i) === 'right');
  const bottomPlayer = state.players.findIndex((_, i) => positionFor(i) === 'bottom');

  const offlinePlayers = state.players.filter(p => p.isHuman && p.id !== 0 && !p.isOnline);
  const isPaused = (offlinePlayers.length > 0 && state.gamePhase !== 'LOBBY') || isDisconnected;

  // Pre-game leave: tell the host to vacate our slot, then tear down locally.
  // Hosts just clear their session — the room dies with their tab.
  const onLeaveRoom = () => {
    const finish = () => { clearSession(); window.location.reload(); };
    if (isMultiplayer && !isHost && mqttClientRef.current && peerId) {
      sendClient({ type: 'PLAYER_LEAVE' });
      // Give MQTT a beat to flush the packet before the page tears down.
      setTimeout(finish, 200);
      return;
    }
    finish();
  };

  if (state.gamePhase === 'LOBBY') {
    return (
      <Lobby
        state={state}
        isMultiplayer={isMultiplayer}
        isHost={isHost}
        peerId={peerId}
        invite={invite}
        myIndex={myIndex}
        playerName={playerName}
        setPlayerName={setPlayerName}
        joinId={joinId}
        setJoinId={setJoinId}
        savedSession={savedSession}
        setSavedSession={setSavedSession}
        joinError={joinError}
        clearJoinError={() => setJoinError(null)}
        onCreateRoom={initHostWithRef}
        onJoinRoom={joinGame}
        onStartSinglePlayer={() => {
          setIsHost(true);
          setIsMultiplayer(false);
          setMyIndex(0);
          dispatch({ type: 'START_GAME', payload: { playerName: playerName || 'You' } });
          dispatch({ type: 'START_ROUND' });
        }}
        onStartRound={() => dispatch({ type: 'START_ROUND' })}
        onSetTeam={(playerIndex, team) => handleDispatch({ type: 'SET_PLAYER_TEAM', payload: { playerIndex, team } })}
        onLeaveRoom={onLeaveRoom}
      />
    );
  }

  const gameContext: GameContextValue = {
    state, dispatch, handleDispatch,
    myIndex, isHost, isMultiplayer, isSpectator, peerId, joinId, isDisconnected,
    showMyCaptures, setShowMyCaptures,
    mobileLogOpen, setMobileLogOpen,
    mobileChatOpen, setMobileChatOpen,
    chatUnread, markChatRead, sendChat,
    visualThrow, mobileOpponentSource, sweepingToPlayer,
    revealPhase,
    legalCardIds,
    executePlayCard, executeBid, executePass,
    executeDouble, executeDeclineDouble,
    executeRedouble, executeDeclineRedouble,
    executeChooseTrump, executeDeclareSeventhCard,
    executeDeclareRoyals, executeDeclineRoyals,
    executeRevealTrump, executeToggleConcede,
    canRevealTrump, mustRevealTrump, myHiddenTrumpCardId,
    canConcede, iOfferedToConcede, partnerOfferedToConcede, botConcedeResponse,
    canBid, canDouble, canRedouble, minBidAmount,
    canChooseTrump, canDeclareRoyals,
    topPlayer, leftPlayer, rightPlayer, bottomPlayer,
    logEndRef,
    isPaused, offlinePlayers,
  };

  return (
    <GameProvider value={gameContext}>
      {isMobile ? <MobileView /> : <DesktopView />}
    </GameProvider>
  );
}

export { aiChooseCard, aiChooseBid };

// ============================================================
// AI heuristics
// ============================================================

/** Simple hand-strength metric: card values + extras for Jacks/9s + suit concentration. */
function handStrength(hand: Card[]): number {
  let strength = 0;
  for (const c of hand) {
    strength += getPointsForCard(c) * 2;
    if (c.rank === 11) strength += 2;
    if (c.rank === 9) strength += 1;
  }
  // Suit concentration bonus: big if one suit dominates.
  const counts: Record<string, number> = {};
  for (const c of hand) counts[c.suit] = (counts[c.suit] || 0) + 1;
  if (hand.length > 0) strength += Math.max(...Object.values(counts)) * 2;
  return strength;
}

/** The bid this hand looks worth, on the same scale as an actual bid. */
const bidEstimate = (hand: Card[]): number =>
  Math.min(22, Math.max(MIN_BID, 14 + Math.floor(handStrength(hand) / 3)));

function aiChooseBid(
  hand: Card[],
  currentBid: number | null,
  isReclaimer: boolean,
): number | 'PASS' {
  const estimate = bidEstimate(hand);
  // Reclaimers may match (== currentBid); everyone else must strictly raise.
  const minToBid = currentBid == null
    ? MIN_BID
    : (isReclaimer ? currentBid : currentBid + 1);
  if (minToBid > estimate) return 'PASS';
  if (Math.random() < 0.15 && minToBid <= estimate - 1) return minToBid + 1;
  return Math.min(MAX_BID, minToBid);
}

/**
 * Answer to a double. Deliberately conservative — a redouble doubles the
 * downside too, and the hand is still only four cards.
 */
function aiShouldRedouble(hand: Card[], bidValue: number, isBidWinner: boolean): boolean {
  const estimate = bidEstimate(hand);
  return isBidWinner
    ? estimate >= bidValue + 2  // took the contract and the hand still clears it comfortably
    : estimate >= 21;           // partner needs a standout four cards to commit the team
}

/**
 * Whether a bot defending a contract should double it. Wants a bid that
 * outruns what this hand says the deal is worth. Kept rare on purpose: both
 * defenders get a say, and doubled rounds swing 2-4 game points against a
 * target of 6, so a trigger-happy bot would end matches in a couple of hands.
 */
function aiShouldDouble(hand: Card[], bidValue: number): boolean {
  if (bidValue < bidEstimate(hand) + 3) return false;
  return Math.random() < 0.25;
}

function aiChooseTrump(hand: Card[]): Suit {
  const suitScores: Record<string, number> = {};
  for (const c of hand) {
    suitScores[c.suit] = (suitScores[c.suit] || 0)
      + (getPointsForCard(c) * 2)
      + getTrickStrength(c.rank);
  }
  let best: Suit = Object.keys(suitScores)[0] as Suit;
  let bestScore = -1;
  for (const [s, v] of Object.entries(suitScores)) {
    if (v > bestScore) { best = s as Suit; bestScore = v; }
  }
  return best;
}

/** True iff the J of `suit` has not yet appeared in any seen pile. */
function isJackOutstanding(
  suit: Suit,
  myHand: Card[],
  trickCards: Card[],
  completedTricks: CompletedTrick[],
): boolean {
  const isJ = (c: Card) => c.suit === suit && c.rank === 11;
  if (myHand.some(isJ)) return false;
  if (trickCards.some(isJ)) return false;
  for (const t of completedTricks) {
    if (t.plays.some(p => isJ(p.card))) return false;
  }
  return true;
}

const sloughScore = (c: Card) => getPointsForCard(c) + getTrickStrength(c.rank) * 0.1;

function aiChooseCard(
  hand: Card[],
  ledSuit: Suit | null,
  trump: Suit | null,
  trumpRevealed: boolean,
  mustPlayTrump: boolean,
  trickCards: Card[],
  trickPlays: { playerIndex: number; card: Card }[],
  players: Player[],
  myIndex: number,
  bidWinner: number,
  _highBidder: number,
  completedTricks: CompletedTrick[] = [],
): Card | null {
  if (hand.length === 0) return null;
  // The host knows the secret suit; only its chooser may use it before reveal.
  if (!trumpRevealed && myIndex !== bidWinner) trump = null;
  // Plain getPlayableCards, not the hiding-trump variant: bots never call
  // seventh card, so no bot ever holds it. Letting them would also mean giving
  // this function a forced-reveal branch.
  const legal = getPlayableCards(hand, ledSuit, mustPlayTrump, trump);
  if (legal.length === 0) return hand[0];

  const myTeam = players[myIndex].team;

  // Leading: pick the strongest card, but skip a 9 whose Jack is still in
  // someone else's hand — leading it would likely feed 2 points to opponents.
  if (!ledSuit) {
    const sortedByStrength = [...legal].sort((a, b) => getTrickStrength(b.rank) - getTrickStrength(a.rank));
    const safe = sortedByStrength.filter(c =>
      !(c.rank === 9 && isJackOutstanding(c.suit, hand, trickCards, completedTricks))
    );
    return (safe.length > 0 ? safe : sortedByStrength)[0];
  }

  // Following: compute current trick winner (under current trump state).
  const trumpActive = trumpRevealed && trump != null;
  const trumpsInTrick = trumpActive && trump ? trickCards.filter(c => c.suit === trump) : [];
  const currentBestCard = trumpsInTrick.length > 0
    ? trumpsInTrick.reduce((best, c) => getTrickStrength(c.rank) > getTrickStrength(best.rank) ? c : best)
    : trickCards.filter(c => c.suit === ledSuit).reduce((best, c) => getTrickStrength(c.rank) > getTrickStrength(best.rank) ? c : best, trickCards[0]);

  const leaderPlay = trickPlays[0];
  const currentWinnerIndex = trumpsInTrick.length > 0
    ? trickPlays.filter(tp => tp.card.suit === trump).reduce((best, tp) => getTrickStrength(tp.card.rank) > getTrickStrength(best.card.rank) ? tp : best).playerIndex
    : trickPlays.filter(tp => tp.card.suit === ledSuit).reduce((best, tp) => getTrickStrength(tp.card.rank) > getTrickStrength(best.card.rank) ? tp : best, leaderPlay).playerIndex;
  const partnerWinning = players[currentWinnerIndex]?.team === myTeam && currentWinnerIndex !== myIndex;

  // Pick a slough card from a pool: lowest pts when partner can't win the
  // trick, highest pts (feeding partner) when they're already winning.
  const pickSlough = (pool: Card[]): Card => {
    const sorted = [...pool].sort((a, b) => sloughScore(a) - sloughScore(b));
    return partnerWinning ? sorted[sorted.length - 1] : sorted[0];
  };

  const canFollow = hand.some(c => c.suit === ledSuit);
  if (canFollow) {
    const suitCards = legal.filter(c => c.suit === ledSuit);
    const mustBeatSuit = !trumpActive || !trickCards.some(c => c.suit === trump);
    // Only bother to win if partner isn't already winning this trick.
    if (mustBeatSuit && !partnerWinning) {
      const winning = suitCards.filter(c => getTrickStrength(c.rank) > getTrickStrength(currentBestCard.rank));
      if (winning.length > 0) {
        winning.sort((a, b) => getTrickStrength(a.rank) - getTrickStrength(b.rank));
        return winning[0];
      }
    }
    return pickSlough(suitCards);
  }

  // Can't follow. Consider trumping only if partner isn't already winning —
  // otherwise dump points from another suit into partner's pile.
  if (trumpActive && trump && !partnerWinning) {
    const trumps = legal.filter(c => c.suit === trump);
    if (trumps.length > 0) {
      const currentBestTrump = trickCards.filter(c => c.suit === trump);
      const minStrength = currentBestTrump.length > 0
        ? Math.max(...currentBestTrump.map(c => getTrickStrength(c.rank)))
        : 0;
      const winningTrumps = trumps.filter(c => getTrickStrength(c.rank) > minStrength);
      if (winningTrumps.length > 0) {
        winningTrumps.sort((a, b) => getTrickStrength(a.rank) - getTrickStrength(b.rank));
        return winningTrumps[0];
      }
    }
  }

  // Slough off-suit. Prefer non-trump cards so trumps stay available for
  // tricks we actually want to win. If forced to dump a trump, always pick
  // the weakest one — don't sacrifice high-strength trumps for partner.
  const nonTrumpLegal = trump ? legal.filter(c => c.suit !== trump) : legal;
  if (nonTrumpLegal.length > 0) return pickSlough(nonTrumpLegal);
  return [...legal].sort((a, b) => sloughScore(a) - sloughScore(b))[0];
}

