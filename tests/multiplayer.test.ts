import { describe, expect, it } from 'vitest';
import { gameReducer, INITIAL_STATE, makeEmptyPlayer } from '../gameReducer';
import { GameState, Suit } from '../types';
import { cardFromId } from '../utils/deck';
import { canRevealTrump } from '../utils/gameLogic';
import { redactStateForSeat, sanitizeClientAction, revealPlayedCard, applyAnnouncedPlay } from '../utils/multiplayer';

const card = (id: string) => cardFromId(id)!;
const state = (): GameState => ({
  ...INITIAL_STATE, gamePhase: 'PLAYING', roomId: 'AB12', bidWinner: 0, bidValue: 16,
  trumpSuit: Suit.Spades, seventhCardId: 'S-7', seventhCardCalled: true,
  currentTurn: 1, ledSuit: Suit.Hearts, currentTrick: [{ playerIndex: 0, card: card('H-7') }],
  players: [0, 1, 2, 3].map(i => ({
    ...makeEmptyPlayer(i, `Player ${i}`, true, `verified-${i}`),
    hand: [['S-7', 'D-9'], ['S-11', 'C-9'], ['S-12', 'S-13'], ['H-11', 'C-7']][i].map(card),
  })),
  deck: [card('D-11')],
});

describe('private snapshots and authenticated player actions', () => {
  it('sends only the observing seat’s hand and the bidder’s secret trump to the bidder', () => {
    const original = state();
    const defender = redactStateForSeat(original, 1);
    expect(defender.players[1].hand).toEqual(original.players[1].hand);
    expect(defender.players.filter(p => p.id !== 1).flatMap(p => p.hand).every(c => c.rank === 0)).toBe(true);
    expect(defender.players.map(p => p.hand.length)).toEqual([2, 2, 2, 2]);
    expect(defender.deck).toEqual([]);
    expect(defender.trumpSuit).toBeNull();
    expect(defender.seventhCardId).toBeNull();
    expect(canRevealTrump(defender, 1)).toBe(true);
    const bidder = redactStateForSeat(original, 0);
    expect(bidder.trumpSuit).toBe(Suit.Spades);
    expect(bidder.seventhCardId).toBe('S-7');
    const spectator = redactStateForSeat(original);
    expect(spectator.players.flatMap(p => p.hand).every(c => c.rank === 0)).toBe(true);
    expect(spectator.seventhCardId).toBeNull();
    expect(original.players[2].hand.map(c => c.id)).toEqual(['S-12', 'S-13']);
  });

  it('keeps revealed seventh cards and declared royals public without exposing other cards', () => {
    const publicState = { ...state(), trumpRevealed: true, royalsResolved: true,
      royalsDeclared: { playerIndex: 2, team: 0 as const, adjustment: 0 } };
    const spectator = redactStateForSeat(publicState);
    expect(spectator.players[0].hand.map(c => c.id)).toContain('S-7');
    expect(spectator.players[2].hand.map(c => c.id)).toEqual(['S-12', 'S-13']);
    expect(spectator.players[1].hand.every(c => c.rank === 0)).toBe(true);
    expect(spectator.trumpSuit).toBe(Suit.Spades);
    expect(spectator.deck).toEqual([]);
  });

  it('rejects a different seat, spectator, illegal play, or host lifecycle action', () => {
    const original = state();
    const play = { type: 'PLAY_CARD' as const, payload: { playerIndex: 1, cardId: 'S-11' } };
    expect(sanitizeClientAction(original, 'verified-1', play)).toEqual(play);
    expect(sanitizeClientAction(original, 'verified-2', play)).toBeNull();
    expect(sanitizeClientAction(original, 'spectator', play)).toBeNull();
    expect(sanitizeClientAction(original, 'verified-1', { type: 'END_ROUND' })).toBeNull();
    expect(sanitizeClientAction(original, 'verified-1', {
      type: 'CHOOSE_TRUMP', payload: { playerIndex: 0, suit: Suit.Clubs },
    })).toBeNull();
    expect(sanitizeClientAction(original, 'verified-1', {
      type: 'PLAY_CARD', payload: { playerIndex: 1, cardId: 'H-7' },
    })).toBeNull();
  });

  it('binds chat identity and team changes to the authenticated sender', () => {
    const original = state();
    const chat = sanitizeClientAction(original, 'verified-1', { type: 'SEND_CHAT', payload: {
      playerIndex: 1, name: 'Host', team: 0, text: ' Hello ', id: 'spoofed', ts: 0,
    } });
    expect(chat?.type).toBe('SEND_CHAT');
    if (chat?.type !== 'SEND_CHAT') throw new Error('Expected a sanitized chat message');
    expect(chat.payload).toMatchObject({ playerIndex: 1, name: 'Player 1', team: 1, text: 'Hello' });
    expect(sanitizeClientAction(original, 'verified-1', { type: 'SET_PLAYER_TEAM', payload: { playerIndex: 1, team: 0 } })).toBeNull();
  });

  it('animates an accepted off-suit play without using placeholders to enforce follow-suit', () => {
    const snapshot = redactStateForSeat(state(), 0);
    const move = { playerIndex: 1, cardId: 'S-11', playedCard: card('S-11') };
    const prepared = revealPlayedCard(snapshot, move);
    expect(prepared.players[1].hand.filter(c => c.rank > 0)).toEqual([card('S-11')]);
    // The real player is void in hearts. Placeholder suits must never reject
    // the authoritative host's accepted discard.
    expect(gameReducer(prepared, { type: 'PLAY_CARD', payload: move })).toBe(prepared);
    const played = applyAnnouncedPlay(prepared, move);
    expect(played.currentTrick.map(p => p.card.id)).toEqual(['H-7', 'S-11']);
    expect(played.players[1].hand).toHaveLength(1);
    expect(played.currentTurn).toBe(2);
    expect(applyAnnouncedPlay(played, move)).toBe(played);
  });
});
