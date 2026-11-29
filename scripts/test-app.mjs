import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// Exercise real App effects and WebCrypto with separate browser storage and
// an in-memory broker. Child DOM rendering and animation duration are omitted.
const root = fileURLToPath(new URL('..', import.meta.url));
const built = await build({
  stdin: { contents: `export { default as App } from './App'; export * from './tests/appHarness.mjs';`,
    resolveDir: root, loader: 'ts' },
  plugins: [{ name: 'app-boundaries', setup(builder) {
    builder.onLoad({ filter: /\/App\.tsx$/ }, async args => ({ loader: 'tsx', contents: (await readFile(args.path, 'utf8'))
      .replace("import React, { useState, useEffect, useReducer, useRef } from 'react';", "import React, { useState, useEffect, useReducer, useRef } from './tests/appHarness.mjs';")
      .replace("import { flushSync } from 'react-dom';", "import { flushSync } from './tests/appHarness.mjs';")
      .replace("import mqtt from 'mqtt';", "import { mqtt } from './tests/appHarness.mjs';")
      .replace("import { flipTransition } from '@laurelwood/card-class';", "import { flipTransition } from './tests/appHarness.mjs';"),
    }));
  } }],
  bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
const { App, install, cleanup, createHarness, disposeHarness, withHarness, broker, until, clock } = compiled.exports;

test('actual App joins, reveals, plays, and resumes through encrypted per-seat MQTT', async () => {
  install(App);
  try {
    let host = createHarness('Host');
    await withHarness(host, () => host.props().onCreateRoom());
    await until(() => !!host.state().roomId && host.state().players.length === 4, 'host lobby');
    const roomId = host.state().roomId;
    const invitation = host.props().invite;
    assert(invitation.startsWith(roomId + '.'));
    const players = [host];
    for (let seat = 1; seat < 4; seat++) {
      const player = createHarness(`Player ${seat}`);
      withHarness(player, () => player.props().setJoinId(invitation));
      await until(() => player.props().joinId === invitation, 'invitation input');
      if (seat === 1) broker.dropNextHello = 1;
      await withHarness(player, () => player.props().onJoinRoom());
      if (seat === 1) await clock.advance(10_100); // retry works before the first state snapshot
      await until(() => player.state().players.some(p => p.name === `Player ${seat}`), 'authenticated join');
      players.push(player);
    }
    await until(() => host.state().players.every(p => p.isHuman), 'all human seats');
    withHarness(host, () => host.props().onStartRound());
    await until(() => players.every(p => p.state().gamePhase === 'BIDDING'), 'bidding snapshots');
    for (let seat = 1; seat < 4; seat++) {
      assert(players[seat].state().players[seat].hand.every(c => c.rank > 0));
      assert(players[seat].state().players.filter(p => p.id !== seat).flatMap(p => p.hand).every(c => c.rank === 0));
      assert.deepEqual(players[seat].state().deck, []);
    }
    withHarness(host, () => host.context().executeBid(16));
    for (let seat = 1; seat < 4; seat++) {
      await until(() => players[seat].state().biddingTurn === seat, `bid turn ${seat}`);
      withHarness(players[seat], () => players[seat].context().executePass());
    }
    await until(() => host.state().gamePhase === 'CHOOSING_TRUMP', 'auction completion');
    withHarness(host, () => host.context().executeChooseTrump('S'));
    await until(() => players.every(p => p.state().gamePhase === 'DOUBLING'), 'stakes snapshots');
    for (const seat of [1, 3]) withHarness(players[seat], () => players[seat].context().executeDeclineDouble());
    await until(() => players.every(p => p.state().gamePhase === 'PLAYING'), 'second deal');
    for (let seat = 1; seat < 4; seat++) assert.equal(players[seat].state().trumpSuit, null);

    const spectator = createHarness('Spectator');
    withHarness(spectator, () => spectator.props().setJoinId(invitation));
    await until(() => spectator.props().joinId === invitation, 'spectator invitation');
    await withHarness(spectator, () => spectator.props().onJoinRoom());
    await until(() => spectator.context()?.isSpectator, 'spectator admission');
    assert(spectator.state().players.flatMap(p => p.hand).every(c => c.rank === 0));
    assert.equal(spectator.state().trumpSuit, null);

    // Host reload while clients stay connected must establish fresh sessions,
    // then accept authenticated actions without changing the pinned invitation.
    const saved = JSON.parse(host.storage.get('nine_session_v1'));
    disposeHarness(host);
    host = createHarness('Host', host.storage);
    await withHarness(host, () => host.props().onCreateRoom(saved));
    await until(() => host.state().gamePhase === 'PLAYING', 'restored host');
    players[0] = host;
    for (const player of [...players.slice(1), spectator]) withHarness(player, () => player.wake());
    await until(() => broker.packets.filter(p => p.payload.kind === 'welcome').length >= 8, 'fresh handshake welcomes');

    for (let trick = 0; trick < 8; trick++) {
      for (let move = 0; move < 4; move++) {
        const seat = host.state().currentTurn;
        const player = players[seat];
        await until(() => player.state().currentTurn === seat && player.state().currentTrick.length === move, 'turn synchronization');
        if (!host.state().trumpRevealed && player.context().canRevealTrump) {
          withHarness(player, () => player.context().executeRevealTrump());
          await until(() => players.every(p => p.state().trumpRevealed), 'authenticated trump reveal');
          await clock.advance(2300);
          if (!host.state().royalsResolved) {
            const holder = players.find(p => p.context().canDeclareRoyals);
            assert(holder, 'royals holder sees the decision');
            withHarness(holder, () => holder.context().executeDeclareRoyals());
            await until(() => host.state().royalsResolved, 'royals decision');
            await clock.advance(1800);
          }
        }
        await until(() => player.context().revealPhase === 'idle', 'reveal sequence completion');
        const chosen = player.state().players[seat].hand.find(c => player.context().legalCardIds.has(c.id));
        assert(chosen?.rank > 0, 'the local seat has a legal real card');
        withHarness(player, () => player.context().executePlayCard(chosen.id));
        await until(() => host.state().currentTrick.length === move + 1, `accepted play ${trick}:${move}`);
      }
      await until(() => [...players, spectator].every(p => p.state().currentTrick.length === 4), 'public trick synchronization');
      await clock.advance(1800); // trick reveal plus the host's final-round pause
      await until(() => host.state().completedTricks.length === trick + 1, 'trick completion');
    }
    await until(() => [...players, spectator].every(p => p.state().gamePhase === 'ROUND_OVER'),
      `scoring snapshots: ${[...players, spectator].map(p => `${p.name}=${p.state().gamePhase}/${p.state().completedTricks.length}`).join(', ')}`);
    assert.equal(host.state().roundScores.team0 + host.state().roundScores.team1, 29);
    for (const player of [...players.slice(1), spectator]) assert.deepEqual(player.state().roundScores, host.state().roundScores);
    assert(broker.packets.length > 0);
    assert(broker.packets.every(({ payload }) => payload.type === 'SECURE_MESSAGE'));
    assert(broker.packets.every(({ topic }) => topic === `nine_game_${roomId}`));
  } finally { cleanup(); }
});

test('single player receives a visible bot play-on response and can withdraw its offer', async () => {
  install(App);
  try {
    const host = createHarness('Human');
    withHarness(host, () => host.props().onStartSinglePlayer());
    await until(() => host.state().gamePhase === 'BIDDING', 'single-player deal');
    withHarness(host, () => host.context().executeBid(29));
    await clock.advance(4500);
    await until(() => host.state().gamePhase === 'CHOOSING_TRUMP', 'bots pass the high contract');
    withHarness(host, () => host.context().executeChooseTrump('S'));
    await clock.advance(3500);
    if (host.state().gamePhase === 'REDOUBLING') {
      withHarness(host, () => host.context().executeDeclineRedouble());
      await clock.advance(1800);
    }
    await until(() => host.state().gamePhase === 'PLAYING', 'single-player play');
    withHarness(host, () => host.context().executeToggleConcede());
    await until(() => host.context().botConcedeResponse?.includes('wants to play on'), 'explicit bot response');
    assert.equal(host.state().gamePhase, 'PLAYING');
    assert.deepEqual(host.state().concedeVotes, [0]);
    withHarness(host, () => host.context().executeToggleConcede());
    await until(() => host.state().concedeVotes.length === 0, 'offer withdrawn');
    assert.equal(host.context().botConcedeResponse, null);
    assert.equal(broker.packets.length, 0);
  } finally { cleanup(); }
});
