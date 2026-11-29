import { Action, gameReducer } from '../gameReducer';
import { Card, GameState, Suit } from '../types';
import { CHAT_MAX_LEN } from '../constants';

/** Hidden placeholders preserve public hand sizes without exposing card identities. */
export const redactStateForSeat = (state: GameState, seat?: number): GameState => ({
  ...state,
  players: state.players.map((player, index) => ({
    ...player,
    hand: player.hand.map((card, position) => {
      const publicSeventh = state.trumpRevealed && card.id === state.seventhCardId;
      const publicRoyal = state.royalsDeclared?.playerIndex === index
        && card.suit === state.trumpSuit && (card.rank === 12 || card.rank === 13);
      return index === seat || publicSeventh || publicRoyal ? card : {
        id: `hidden-${index}-${position}`, rank: 0, suit: Suit.Hearts,
      };
    }),
  })),
  deck: [],
  trumpSuit: state.trumpRevealed || seat === state.bidWinner ? state.trumpSuit : null,
  seventhCardId: state.trumpRevealed || seat === state.bidWinner ? state.seventhCardId : null,
});

const PLAYER_ACTIONS = new Set<Action['type']>([
  'PLACE_BID', 'PASS_BID', 'CHOOSE_TRUMP', 'DECLARE_SEVENTH_CARD',
  'DOUBLE', 'DECLINE_DOUBLE', 'REDOUBLE', 'DECLINE_REDOUBLE', 'PLAY_CARD',
  'REVEAL_TRUMP', 'DECLARE_ROYALS', 'SKIP_ROYALS', 'TOGGLE_CONCEDE',
  'SET_PLAYER_TEAM', 'SEND_CHAT', 'RETURN_TO_LOBBY',
]);

/** Identity is authenticated by the transport; client bodies cannot select another seat. */
export const sanitizeClientAction = (state: GameState, verifiedPeerId: string, value: unknown): Action | null => {
  const sender = state.players.find(p => p.isHuman && p.peerId === verifiedPeerId);
  const action = value as Action;
  if (!sender || !action || !PLAYER_ACTIONS.has(action.type)) return null;
  const payload = (action as { payload?: { playerIndex?: number } }).payload;
  if (!payload || payload.playerIndex !== sender.id) return null;
  if (action.type === 'SET_PLAYER_TEAM') {
    return state.gamePhase === 'LOBBY' && [0, 1].includes(action.payload.team) ? action : null;
  }
  if (action.type === 'SEND_CHAT') {
    if (typeof action.payload.text !== 'string' || !action.payload.text.trim()) return null;
    return { type: 'SEND_CHAT', payload: {
      id: crypto.randomUUID(), playerIndex: sender.id, name: sender.name, team: sender.team,
      text: action.payload.text.trim().slice(0, CHAT_MAX_LEN), ts: Date.now(),
    } };
  }
  if (action.type === 'PLACE_BID' && !Number.isInteger(action.payload.amount)) return null;
  try { return gameReducer(state, action) !== state ? action : null; } catch { return null; }
};

export type MovePayload = { playerIndex: number; cardId: string; playedCard?: Card };

/** A host-authenticated move makes only the played card public before its animation. */
export const revealPlayedCard = (state: GameState, move: MovePayload): GameState => {
  const player = state.players[move.playerIndex];
  if (!player || !move.playedCard || move.playedCard.id !== move.cardId || player.hand.some(c => c.id === move.cardId)) return state;
  const hiddenIndex = player.hand.findIndex(c => c.rank === 0);
  if (hiddenIndex < 0) return state;
  return { ...state, players: state.players.map((p, index) => index !== move.playerIndex ? p : {
    ...p, hand: p.hand.map((c, position) => position === hiddenIndex ? move.playedCard! : c),
  }) };
};

/** Clients display an accepted public play; they cannot validate unknown hands. */
export const applyAnnouncedPlay = (state: GameState, move: MovePayload): GameState => {
  if (state.gamePhase !== 'PLAYING' || state.currentTurn !== move.playerIndex || state.currentTrick.length >= 4) return state;
  const player = state.players[move.playerIndex];
  const card = player?.hand.find(c => c.id === move.cardId);
  if (!card || card.rank === 0) return state;
  const leading = state.currentTrick.length === 0;
  const trick = [...state.currentTrick, { playerIndex: move.playerIndex, card }];
  return {
    ...state,
    players: state.players.map((p, index) => index !== move.playerIndex ? p : {
      ...p, hand: p.hand.filter(c => c.id !== move.cardId),
    }),
    currentTrick: trick, ledSuit: leading ? card.suit : state.ledSuit,
    trickLeader: leading ? move.playerIndex : state.trickLeader,
    currentTurn: trick.length === 4 ? state.currentTurn : (move.playerIndex + 1) % 4,
    revealerIndex: state.revealerIndex === move.playerIndex ? -1 : state.revealerIndex,
  };
};
