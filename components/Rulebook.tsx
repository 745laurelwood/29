import React from 'react';
import {
  MIN_BID, MAX_BID, ROYALS_ADJUSTMENT, WINNING_GAME_POINTS, SEVENTH_CARD_INDEX,
  DOUBLE_MULTIPLIER, REDOUBLE_MULTIPLIER, MAX_GAME_POINT_DELTA,
} from '../rules';

interface RulebookProps {
  onClose: () => void;
}

export const Rulebook: React.FC<RulebookProps> = ({ onClose }) => {
  return (
    <div
      className="fixed inset-0 overflow-y-auto"
      style={{ zIndex: 200, background: 'var(--bg)', color: 'var(--fg)' }}
    >
      <div
        className="max-w-3xl mx-auto px-5 sm:px-8 pb-8 sm:pb-12 relative"
        style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 2rem)' }}
      >
        <button
          onClick={onClose}
          aria-label="Close rulebook"
          className="sticky float-right w-10 h-10 rounded-full flex items-center justify-center transition-colors hover:bg-[color:var(--bg-2)]"
          style={{
            background: 'var(--bg-1)',
            border: '1px solid var(--line)',
            color: 'var(--fg-soft)',
            top: 'calc(env(safe-area-inset-top, 0px) + 1rem)',
          }}
          title="Close"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        <header className="mb-8 pt-2">
          <h1 className="font-display text-3xl sm:text-4xl mb-1" style={{ color: 'var(--accent)' }}>29 — Rulebook</h1>
          <p className="text-xs sm:text-sm uppercase tracking-[0.2em]" style={{ color: 'var(--dim)' }}>
            A partnership trick-taking card game
          </p>
        </header>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Overview</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            29 is played by four players in two fixed partnerships, with partners seated across from
            each other. Play proceeds clockwise. The game uses 32 cards — A, 7, 8, 9, 10, J, Q, K in
            each of the four suits. Ace is higher than 10 for the purpose of winning tricks.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Card Strength</h2>
          <p className="mb-2" style={{ color: 'var(--fg-soft)' }}>
            Within a single suit, cards rank from <strong>strongest to weakest</strong> as:
          </p>
          <p className="font-mono text-center py-2 rounded-xl mb-2"
             style={{ color: 'var(--accent)', background: 'var(--bg-1)', border: '1px solid var(--line)' }}>
            J · 9 · A · 10 · K · Q · 8 · 7
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Card Points</h2>
          <div
            className="rounded-xl overflow-hidden"
            style={{ border: '1px solid var(--line)', background: 'var(--bg-1)' }}
          >
            <table className="w-full text-sm sm:text-base" style={{ color: 'var(--fg-soft)' }}>
              <thead>
                <tr style={{ background: 'var(--bg-2)', color: 'var(--fg)' }}>
                  <th className="text-left px-4 py-2 font-semibold">Card</th>
                  <th className="text-right px-4 py-2 font-semibold">Points</th>
                </tr>
              </thead>
              <tbody>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">Jack</td>
                  <td className="px-4 py-2 text-right font-semibold">3</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">9</td>
                  <td className="px-4 py-2 text-right font-semibold">2</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">Ace</td>
                  <td className="px-4 py-2 text-right font-semibold">1</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">10</td>
                  <td className="px-4 py-2 text-right font-semibold">1</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">K, Q, 8, 7</td>
                  <td className="px-4 py-2 text-right font-semibold">0</td>
                </tr>
                <tr style={{ borderTop: '1px solid var(--line)' }}>
                  <td className="px-4 py-2">Last-trick bonus</td>
                  <td className="px-4 py-2 text-right font-semibold">+1</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>Total per round: 29 points (28 from cards + 1 last-trick bonus).</p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Dealing</h2>
          <ol className="list-decimal list-inside space-y-2" style={{ color: 'var(--fg-soft)' }}>
            <li>Four cards are dealt face-down to each player.</li>
            <li>Players bid on the strength of their four-card hand.</li>
            <li>The bid winner chooses a trump suit secretly &mdash; or calls seventh card.</li>
            <li>The defenders may double, and the bidding side may redouble in reply.</li>
            <li>The dealer then deals four more cards to each player so everyone now has eight.</li>
          </ol>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Seventh Card</h2>
          <p style={{ color: 'var(--fg-soft)' }}>
            A bid winner holding no obvious trump suit may call <strong>seventh card</strong> instead of
            naming one. The deal is completed once the stakes are settled, and the suit of the{' '}
            <strong>{SEVENTH_CARD_INDEX + 1}th card in their hand</strong> becomes trump &mdash; whatever
            it turns out to be. It is a genuine gamble: the choice is made sight unseen and cannot be
            taken back.
          </p>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            The bidder is shown that card once, and it is marked in their hand until trump is revealed.
            Until then everyone else sees only that seventh card was called, never the suit.
          </p>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            Revealing trump turns that card face up. It is the card that set the suit, so from that
            moment every player can see exactly which card it was, for as long as it stays in the
            bidder's hand.
          </p>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            The card stands in for a face-down trump, so the bidder <strong>cannot play it while trump
            is still hidden</strong>. If it becomes their only otherwise-legal card &mdash; the led suit
            turns out to be trump and it is their only one, or it is the last card in their hand &mdash;
            they must reveal trump before they can play it.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Bidding</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            Starting with the player to the dealer's left, each player in turn either passes or makes a
            bid. Bids are numbers from <strong>{MIN_BID}</strong> to <strong>{MAX_BID}</strong>. A new challenger must raise.
            The player they outbid may match or raise, retaining that priority while the two contest
            until one passes. A pass is permanent — the player takes no further part in the auction.
          </p>
          <p style={{ color: 'var(--fg-soft)' }}>
            If everyone passes, the dealer is assigned a default bid of <strong>{MIN_BID}</strong> and chooses trump. The
            winning bidder undertakes that their side will capture at least the bid number of points in
            the round.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Doubling and Redoubling</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            The stakes are settled after the bid winner has set trump and before the last four cards
            go out, so every decision is made on four cards, knowing a trump exists but not which
            suit it is.
          </p>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            <strong>Double:</strong> either defender may <em>double</em>, taking the round to{' '}
            <strong>+/-{DOUBLE_MULTIPLIER}</strong> game points. Whoever doubles first commits their side, and the
            window closes once both have declined.
          </p>
          <p style={{ color: 'var(--fg-soft)' }}>
            <strong>Redouble:</strong> the bidding side may answer. Either the bid winner <em>or their
            partner</em> may <em>redouble</em>, taking the round to <strong>+/-{REDOUBLE_MULTIPLIER}</strong> game
            points. Whoever redoubles first commits the team. If both decline, the stake stays doubled.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>The Play</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            The bid winner leads the first trick. Each player in turn plays one card; subsequent
            players must follow the led suit if they can.
          </p>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            The trump suit is kept <em>secret</em> until it needs to be revealed. If a player cannot follow
            suit, they may ask the bidder to declare trump. Once trump is revealed, any player who cannot
            follow may instead play a trump (optional) to compete for the trick.
          </p>
          <p style={{ color: 'var(--fg-soft)' }}>
            <strong>From the trick during which trump is declared onwards</strong>, the highest trump played
            wins the trick. Otherwise the highest card of the led suit wins. The winner of a trick leads
            the next.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Royals</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            If a player holds both the <strong>King and Queen of the trump suit</strong> at the moment trump is
            revealed, they may declare <em>Royals</em>:
          </p>
          <ul className="space-y-2" style={{ color: 'var(--fg-soft)' }}>
            <li>If the declarer is on the bidder's team, the bid target <strong>decreases by {ROYALS_ADJUSTMENT}</strong>.</li>
            <li>If the declarer is on the opposing team, the bid target <strong>increases by {ROYALS_ADJUSTMENT}</strong>.</li>
          </ul>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            The adjusted target always stays within [{MIN_BID}, {MAX_BID}]. A player who has already played the
            King or Queen of trump before the reveal cannot declare Royals.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Scoring</h2>
          <p style={{ color: 'var(--fg-soft)' }}>
            When all eight tricks have been played, each side counts the card points in its captured
            tricks (and the last-trick bonus). If the bidding side meets or exceeds their adjusted bid,
            they score <strong>+1 game point</strong>; otherwise, they score <strong>-1</strong>. The non-bidding side's score
            does not change.
          </p>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            <strong>Sweep bonus:</strong> if either side wins all eight tricks, the game-point change
            is doubled. The bidding side scores <strong>+2</strong> if they sweep, or <strong>-2</strong> if the non-bidding side does.
          </p>
          <p className="mt-3" style={{ color: 'var(--fg-soft)' }}>
            These stack: a sweep after a double makes the change <strong>+/-4</strong>, and a
            redouble does the same on its own. However much they combine, a single round can never
            swing more than <strong>+/-{MAX_GAME_POINT_DELTA}</strong> game points.
          </p>
        </section>

        <section className="mb-8">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Giving Up</h2>
          <p className="mb-3" style={{ color: 'var(--fg-soft)' }}>
            At any point during play, a side may give up the round. It takes <strong>both</strong> of
            them: one player's offer stands until their partner matches it, and can be withdrawn until
            then, so nobody can hand the round away on their own.
          </p>
          <p style={{ color: 'var(--fg-soft)' }}>
            The round is then scored as a loss for the side that gave up, at whatever stake was already
            agreed &mdash; a doubled round given up still costs double. No sweep bonus applies, since
            nobody swept anything.
          </p>
        </section>

        <section className="mb-10">
          <h2 className="font-display text-xl sm:text-2xl mb-3" style={{ color: 'var(--fg)' }}>Winning the Game</h2>
          <p style={{ color: 'var(--fg-soft)' }}>
            Rounds continue until one team reaches <strong>+{WINNING_GAME_POINTS}</strong> game points — or falls to
            <strong> -{WINNING_GAME_POINTS}</strong>. The leading side at that point wins.
          </p>
        </section>

        <div className="text-center py-4">
          <button
            onClick={onClose}
            className="btn-accent px-6 py-2.5 rounded-xl text-sm sm:text-base font-semibold"
          >
            Back to Home
          </button>
        </div>
      </div>
    </div>
  );
};
