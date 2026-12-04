import type { AgentRequest, CharacterAgent } from '@lubomirklimes/character-runtime/browser';

/**
 * Where a listed character comes from: an opened file or URL, a CharacterPack (loaded by the user from the Package tab), or a script
 * (loaded by a running script with `LoadCharacter`; the script instance owns it).
 */
export type CharacterOrigin = 'file' | 'package' | 'script';

/** A character of the player's list, as the Package and Script tabs see it. */
export interface PlayerCharacter {
  readonly agent: CharacterAgent;
  readonly displayName: string;
  readonly origin: CharacterOrigin;
}

/** What the Package and Script sessions need from the player (the player implements it; tests use a small fake). */
export interface PlayerContext {
  /** The characters of the player's list, in list order. */
  readonly characters: readonly PlayerCharacter[];
  /** Adds a player row to the event history (category `Script` or `Package`). */
  note(category: 'Script' | 'Package', text: string, error?: boolean): void;
  /** Lists a request in the Requests tab (requests a script submitted). */
  track(request: AgentRequest, character: string): void;
  /** The seed of a new script instance. */
  seed(): number;
}
