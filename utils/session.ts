import { createSessionStore } from '@laurelwood/card-class';
import type { SavedSession as SharedSavedSession } from '@laurelwood/card-class';
import type { GameState } from '../types';
import type { SerializedIdentity } from './secureTransport';

/**
 * Reconnect memory. The store itself is shared; what belongs to 29 is the
 * storage key and what counts as a state this build can still load.
 */
const store = createSessionStore<GameState>({
  key: 'nine_session_v1',
  isValidState: s => Array.isArray(s.players) && !!s.gamePhase,
});

export interface SessionSecurity {
  identity: SerializedIdentity;
  hostPublicKey: string;
}
export type SavedSession = SharedSavedSession<GameState> & { security?: SessionSecurity };
export type HostSession = Extract<SavedSession, { role: 'host' }>;
export type ClientSession = Extract<SavedSession, { role: 'client' }>;

export const saveSession = (session: Omit<HostSession, 'savedAt'> | Omit<ClientSession, 'savedAt'>) => store.save(session);
export const loadSession = (): SavedSession | null => store.load() as SavedSession | null;
export const clearSession = store.clear;
