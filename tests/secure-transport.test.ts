import { describe, expect, it } from 'vitest';
import {
  createIdentity, createHostTransport, createClientTransport, makeInvite, parseInvite,
  serializeIdentity, restoreIdentity,
} from '../utils/secureTransport';

async function connected() {
  const hostIdentity = await createIdentity();
  const identity = await createIdentity();
  const host = createHostTransport(hostIdentity, 'AB12');
  const client = createClientTransport(identity, 'AB12', hostIdentity.publicKey);
  const hello = await client.hello();
  const welcome = await host.receive(hello);
  expect(welcome.reply).toBeDefined();
  expect(await client.receive(welcome.reply)).toEqual({ ready: true });
  return { hostIdentity, identity, host, client, hello };
}

describe('authenticated encrypted room messages', () => {
  it('pins the host key in the invitation and preserves the identity across resume', async () => {
    const identity = await createIdentity();
    const invite = makeInvite('AB12', identity.publicKey);
    expect(parseInvite(invite)).toEqual({ roomId: 'AB12', hostPublicKey: identity.publicKey });
    expect(parseInvite(`https://example.com/#${invite}`)?.hostPublicKey).toBe(identity.publicKey);
    expect(parseInvite('AB12')).toBeNull();
    expect(parseInvite('AB12.not-a-key')).toBeNull();
    const restored = await restoreIdentity(await serializeIdentity(identity));
    expect(restored.peerId).toBe(identity.peerId);
    expect(restored.publicKey).toBe(identity.publicKey);
  });

  it('encrypts snapshots for one peer and rejects public plaintext messages', async () => {
    const { host, client, identity, hostIdentity } = await connected();
    const state = { type: 'SYNC_STATE', payload: { hand: ['S-11', 'D-9'], trumpSuit: 'S' } };
    const packet = await host.seal(identity.peerId, state);
    expect(JSON.stringify(packet)).not.toContain('S-11');
    expect(JSON.stringify(packet)).not.toContain('trumpSuit');
    expect((await client.receive(packet)).message?.payload).toEqual(state);
    const other = createClientTransport(await createIdentity(), 'AB12', hostIdentity.publicKey);
    expect(await other.receive(packet)).toEqual({});
    expect(await client.receive(state)).toEqual({});
    expect(await host.receive({ type: 'CLIENT_ACTION', originatorPeerId: identity.peerId, payload: {} })).toEqual({});
  });

  it('takes sender identity from the key proof and rejects altered headers or ciphertext', async () => {
    const { host, client, identity } = await connected();
    const packet = await client.seal({ type: 'CLIENT_ACTION', originatorPeerId: 'victim', payload: { playerIndex: 3 } });
    expect(await host.receive({ ...packet, from: 'victim' })).toEqual({});
    const changed = (packet.ciphertext[0] === 'A' ? 'B' : 'A') + packet.ciphertext.slice(1);
    expect(await host.receive({ ...packet, ciphertext: changed })).toEqual({});
    const verified = await host.receive(packet);
    expect(verified.message?.peerId).toBe(identity.peerId);
    expect(verified.message?.payload.originatorPeerId).toBe('victim'); // body does not confer that identity
    expect(await host.receive(packet)).toEqual({});
  });

  it('rejects an impostor host even when it uses the same room and recipient', async () => {
    const { client, identity } = await connected();
    const impostor = await createIdentity();
    const fakeHost = createHostTransport(impostor, 'AB12');
    const fakeClient = createClientTransport(identity, 'AB12', impostor.publicKey);
    const welcome = await fakeHost.receive(await fakeClient.hello());
    await fakeClient.receive(welcome.reply);
    expect(await client.receive(await fakeHost.seal(identity.peerId, { type: 'SYNC_STATE' }))).toEqual({});
  });

  it('rejects old messages and retired handshake epochs after reconnect or host resume', async () => {
    const { host, client, identity, hostIdentity, hello: retiredHello } = await connected();
    const old = await client.seal({ type: 'CLIENT_ACTION', payload: { bid: 16 } });
    const hello = await client.hello();
    const welcome = await host.receive(hello);
    await client.receive(welcome.reply);
    expect(await host.receive(retiredHello)).toEqual({});
    expect(await host.receive(old)).toEqual({});
    const current = await client.seal({ type: 'PING' });
    expect((await host.receive(current)).message?.peerId).toBe(identity.peerId);
    expect(await host.receive(current)).toEqual({});
    const resumedHost = createHostTransport(await restoreIdentity(await serializeIdentity(hostIdentity)), 'AB12');
    expect(await resumedHost.receive(current)).toEqual({});
    const resumedWelcome = await resumedHost.receive(await client.hello());
    expect(await client.receive(resumedWelcome.reply)).toEqual({ ready: true });
    expect((await resumedHost.receive(await client.seal({ type: 'PING' }))).message?.peerId).toBe(identity.peerId);
  });
});
