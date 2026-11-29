import { describe, expect, it, vi } from 'vitest';
import { aiChooseCard, aiChooseBid } from '../App';
import { makeEmptyPlayer } from '../gameReducer';
import { Suit } from '../types';
import { cardFromId } from '../utils/deck';

const card = (id: string) => cardFromId(id)!;
const hand = ['S-11', 'C-9', 'D-7'].map(card);
const plays = [
  { playerIndex: 2, card: card('H-7') },
  { playerIndex: 3, card: card('H-11') },
  { playerIndex: 0, card: card('H-8') },
];
const players = [0, 1, 2, 3].map(i => makeEmptyPlayer(i, `Seat ${i}`, false));
const choose = (trump: Suit, revealed = false, bidder = 0) => aiChooseCard(
  hand, Suit.Hearts, trump, revealed, false,
  plays.map(p => p.card), plays, players, 1, bidder, bidder, [],
);

describe('the information available to a computer player', () => {
  it('occasionally jumps a bid while respecting its estimate and matching priority', () => {
    const jacks = ['S-11', 'H-11', 'C-11', 'D-11'].map(card);
    const random = vi.spyOn(Math, 'random');
    try {
      random.mockReturnValue(0);
      expect(aiChooseBid(jacks, null, false)).toBe(17);
      expect(aiChooseBid(jacks, 22, true)).toBe(22);
      expect(aiChooseBid(jacks, 22, false)).toBe('PASS');
      random.mockReturnValue(0.99);
      expect(aiChooseBid(jacks, null, false)).toBe(16);
    } finally { random.mockRestore(); }
  });
  it('makes the same discard for a defender for every indistinguishable hidden trump', () => {
    const choices = Object.values(Suit).map(trump => choose(trump)?.id);
    expect(choices).toEqual(Object.values(Suit).map(() => 'S-11'));
  });

  it('also hides the trump from the auction winner’s partner', () => {
    const choices = Object.values(Suit).map(trump => choose(trump, false, 3)?.id);
    expect(choices).toEqual(Object.values(Suit).map(() => 'S-11'));
  });

  it('allows the bidder to preserve its chosen secret suit and everyone to use a revealed suit', () => {
    expect(choose(Suit.Spades, false, 1)?.id).toBe('C-9');
    expect(choose(Suit.Clubs, false, 1)?.id).toBe('S-11');
    expect(choose(Suit.Spades, true)?.id).toBe('C-9');
  });
});
