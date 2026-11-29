import { describe, expect, it } from 'vitest';
import { Action, gameReducer, INITIAL_STATE } from '../gameReducer';
import { Card, GameState, Suit } from '../types';
import { cardFromId } from '../utils/deck';

const card = (id: string): Card => cardFromId(id)!;
const run = (state: GameState, ...actions: Action[]): GameState => actions.reduce(gameReducer, state);
const play = (playerIndex: number, cardId: string): Action => ({ type: 'PLAY_CARD', payload: { playerIndex, cardId } });
const reveal = (playerIndex: number): Action => ({ type: 'REVEAL_TRUMP', payload: { playerIndex } });

const FIRST = [
  ['H-7', 'H-8', 'H-12', 'H-13'], ['S-7', 'C-7', 'C-8', 'C-12'],
  ['H-9', 'H-10', 'H-1', 'H-11'], ['S-9', 'S-10', 'S-1', 'S-11'],
];
const SECOND = [
  'D-7', 'D-8', 'D-12', 'D-13', 'S-8', 'S-12', 'C-1', 'C-10',
  'D-9', 'D-10', 'D-1', 'D-11', 'S-13', 'C-13', 'C-9', 'C-11',
];

/** A complete, fixed 32-card deal with seat 0 bidding and seat 1 void in hearts. */
function afterAuction(second: string[] = SECOND, amount = 16): GameState {
  const dealt = run(INITIAL_STATE,
    { type: 'INIT_LOBBY', payload: { isHost: true } }, { type: 'START_ROUND' });
  return run({
    ...dealt,
    players: dealt.players.map((p, i) => ({ ...p, hand: FIRST[i].map(card) })),
    deck: second.map(card),
  },
  { type: 'PLACE_BID', payload: { playerIndex: 0, amount } },
  ...[1, 2, 3].map(playerIndex => ({ type: 'PASS_BID' as const, payload: { playerIndex } })));
}

function inPlay(second: string[] = SECOND, amount = 16, seventh = false): GameState {
  return run(afterAuction(second, amount),
    seventh
      ? { type: 'DECLARE_SEVENTH_CARD', payload: { playerIndex: 0 } }
      : { type: 'CHOOSE_TRUMP', payload: { playerIndex: 0, suit: Suit.Spades } },
    { type: 'DECLINE_DOUBLE', payload: { playerIndex: 1 } },
    { type: 'DECLINE_DOUBLE', payload: { playerIndex: 3 } });
}

describe('choosing trump', () => {
  it('accepts only the auction winner, including for network actions with no actor', () => {
    const auction = afterAuction();
    for (const playerIndex of [1, 2, 3, -1, 4, undefined]) {
      const action = { type: 'CHOOSE_TRUMP', payload: { playerIndex, suit: Suit.Hearts } } as Action;
      expect(gameReducer(auction, action)).toBe(auction);
    }
    const chosen = gameReducer(auction, { type: 'CHOOSE_TRUMP', payload: { playerIndex: 0, suit: Suit.Hearts } });
    expect(chosen.gamePhase).toBe('DOUBLING');
    expect(chosen.trumpSuit).toBe(Suit.Hearts);
    expect(chosen.trumpChooser).toBe(0);
  });

  it('rejects a suit outside the deck', () => {
    const auction = afterAuction();
    expect(gameReducer(auction, {
      type: 'CHOOSE_TRUMP', payload: { playerIndex: 0, suit: 'X' as Suit },
    })).toBe(auction);
  });
});

describe('asking for trump', () => {
  it('rejects off-turn asks, asks on a normal lead, and asks when the player can follow', () => {
    const lead = inPlay();
    for (const playerIndex of [-1, 0, 1, 2, 3, 4]) {
      expect(gameReducer(lead, reveal(playerIndex))).toBe(lead);
    }
    const following = run(lead, play(0, 'H-7'), play(1, 'C-7'));
    expect(following.currentTurn).toBe(2);
    expect(gameReducer(following, reveal(2))).toBe(following);
  });

  it('allows the current player who cannot follow and records the reveal in this trick', () => {
    const following = run(inPlay(), play(0, 'H-7'));
    const revealed = gameReducer(following, reveal(1));
    expect(revealed.trumpRevealed).toBe(true);
    expect(revealed.revealerIndex).toBe(1);
    expect(revealed.revealedAtTrick).toBe(0);
    expect(revealed.royalsResolved).toBe(true); // K and Q are held by different players
    expect(gameReducer(revealed, reveal(1))).toBe(revealed);
  });

  it('rejects a reveal after the fourth card while the trick waits to complete', () => {
    const full = run(inPlay(), play(0, 'H-7'), play(1, 'C-7'), play(2, 'H-11'), play(3, 'C-11'));
    expect(full.currentTrick).toHaveLength(4);
    expect(gameReducer(full, reveal(3))).toBe(full);
  });

  it('allows a forced seventh card on the lead or as the only card of the led suit', () => {
    const seventh = inPlay(SECOND, 16, true);
    const hidden = card(seventh.seventhCardId!);
    expect(gameReducer(seventh, reveal(0))).toBe(seventh); // other legal cards remain
    const soleCard = {
      ...seventh, players: seventh.players.map(p => p.id === 0 ? { ...p, hand: [hidden] } : p),
    };
    const onLead = gameReducer(soleCard, reveal(0));
    expect(onLead.trumpRevealed).toBe(true);
    expect(gameReducer(onLead, play(0, hidden.id)).currentTrick).toHaveLength(1);

    const onlyFollower: GameState = {
      ...seventh, ledSuit: Suit.Diamonds, trickLeader: 3,
      currentTrick: [{ playerIndex: 3, card: card('D-9') }],
      players: seventh.players.map(p => p.id === 0 ? { ...p, hand: [card('H-7'), hidden] } : p),
    };
    expect(gameReducer(onlyFollower, play(0, 'H-7'))).toBe(onlyFollower);
    const revealed = gameReducer(onlyFollower, reveal(0));
    expect(revealed.trumpRevealed).toBe(true);
    expect(gameReducer(revealed, play(0, 'H-7'))).toBe(revealed);
    expect(gameReducer(revealed, play(0, hidden.id)).currentTrick).toHaveLength(2);
  });
});

describe('play after a reveal', () => {
  it('requires the asker to play trump and clears the obligation only on a legal play', () => {
    const revealed = run(inPlay(), play(0, 'H-7'), reveal(1));
    expect(gameReducer(revealed, play(1, 'C-7'))).toBe(revealed);
    const trumped = gameReducer(revealed, play(1, 'S-7'));
    expect(trumped.revealerIndex).toBe(-1);
    expect(trumped.currentTurn).toBe(2);
    expect(gameReducer(trumped, play(2, 'D-9'))).toBe(trumped); // still must follow hearts
    const completed = run(trumped, play(2, 'H-11'), play(3, 'S-9'), { type: 'COMPLETE_TRICK' });
    expect(completed.lastTrickWinner).toBe(3);
    expect(completed.currentTurn).toBe(3);
  });

  it('lets an asker with no trump discard another suit', () => {
    const state = inPlay();
    const withoutTrump = {
      ...state, players: state.players.map(p => p.id === 1 ? { ...p, hand: p.hand.filter(c => c.suit !== Suit.Spades) } : p),
    };
    const discarded = run(withoutTrump, play(0, 'H-7'), reveal(1), play(1, 'C-7'));
    expect(discarded.currentTrick.map(p => p.card.id)).toEqual(['H-7', 'C-7']);
    expect(discarded.revealerIndex).toBe(-1);
  });
});

describe('royals at the reveal', () => {
  const defenderRoyals = SECOND.map(id => id === 'S-12' ? 'C-13' : id === 'C-13' ? 'S-12' : id);
  const biddingRoyals = SECOND.map(id => {
    const replacement: Record<string, string> = { 'D-12': 'S-12', 'D-13': 'S-13', 'S-12': 'D-12', 'S-13': 'D-13' };
    return replacement[id] ?? id;
  });

  it('requires the holder to decide before another card can be played', () => {
    const revealed = run(inPlay(defenderRoyals), play(0, 'H-7'), reveal(1));
    expect(revealed.royalsResolved).toBe(false);
    expect(gameReducer(revealed, play(1, 'S-7'))).toBe(revealed);
    expect(gameReducer(revealed, { type: 'SKIP_ROYALS', payload: { playerIndex: 1 } })).toBe(revealed);
    const declared = gameReducer(revealed, { type: 'DECLARE_ROYALS', payload: { playerIndex: 3 } });
    expect(declared.bidAdjustment).toBe(4);
    expect(declared.royalsResolved).toBe(true);
    expect(gameReducer(declared, play(1, 'S-7')).currentTurn).toBe(2);
  });

  it('makes a skip final, including a declaration after the next trick', () => {
    const revealed = run(inPlay(defenderRoyals), play(0, 'H-7'), reveal(1));
    const skipped = gameReducer(revealed, { type: 'SKIP_ROYALS', payload: { playerIndex: 3 } });
    const declare: Action = { type: 'DECLARE_ROYALS', payload: { playerIndex: 3 } };
    expect(gameReducer(skipped, declare)).toBe(skipped);
    const nextTrick = run(skipped, play(1, 'S-7'), play(2, 'H-11'), play(3, 'S-9'), { type: 'COMPLETE_TRICK' });
    expect(nextTrick.completedTricks).toHaveLength(1);
    expect(gameReducer(nextTrick, declare)).toBe(nextTrick);
    expect(nextTrick.bidAdjustment).toBe(0);
  });

  it('adjusts the bidding team down and clamps a defending adjustment at 29', () => {
    const bidder = run(inPlay(biddingRoyals, 20), play(0, 'H-7'), reveal(1),
      { type: 'DECLARE_ROYALS', payload: { playerIndex: 0 } });
    expect(bidder.bidValue + bidder.bidAdjustment).toBe(16);
    const defender = run(inPlay(defenderRoyals, 27), play(0, 'H-7'), reveal(1),
      { type: 'DECLARE_ROYALS', payload: { playerIndex: 3 } });
    expect(defender.bidValue + defender.bidAdjustment).toBe(29);
    expect(defender.bidAdjustment).toBe(2);
  });
});
