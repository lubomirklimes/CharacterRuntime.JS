// Translated from CharacterRuntime.NET (MIT).

import { ScriptValue } from '../values/script-value.js';
import { ASCII } from '../syntax/source-text.js';
import { ObjectType, ScalarType, type BoundType, type ObjectKind } from './bound-types.js';
import type { ScriptInterfaceMember } from './script-environment.js';

/**
 * Kinds of object members. `method`: without a value (character request and control methods, host `sub` members); `function`: with a
 * value (host `function` members); `property`: readable, and writable when `ObjectMember.isWritable`.
 */
export type MemberKind = 'method' | 'function' | 'property';

/** The members of `Character` (§8.3), by canonical name. */
export type CharacterMember =
  | 'Show' | 'Hide' | 'Play' | 'PlayState' | 'Speak' | 'Think' | 'MoveTo' | 'GestureAt' | 'Wait' | 'Stop' | 'StopAll' | 'DismissBalloon'
  | 'Name' | 'Left' | 'Top' | 'Width' | 'Height' | 'Scale' | 'Visible' | 'IdleEnabled' | 'SoundEffectsEnabled' | 'SpeechEnabled'
  | 'BalloonEnabled';

/** The members of `Resource` (§10.3). */
export type ResourceMember = 'Name' | 'MediaType';

/**
 * A parameter of an object member: by value; `isOptional` with an optional `defaultValue` (an optional parameter without a default is
 * passed as absent: `Speak`'s `Audio` and `Balloon`, `MoveTo`'s `Speed`).
 */
export class MemberParameter {
  constructor(
    readonly name: string,
    readonly type: BoundType,
    readonly isOptional: boolean,
    readonly defaultValue: ScriptValue | undefined = undefined,
  ) {}
}

/**
 * A member of an object type, by name and descriptor (no runtime types): character members (§8.3) with their classification, resource
 * properties (§10.3) and host interface members (§10.2).
 */
export class ObjectMember {
  isWritable = false;
  /** A character request method: submits one runtime request and is a blocking point (§8.3, §9.2). */
  isRequest = false;
  /** A control method (`Stop`, `StopAll`): needs no lease inside `Parallel` (§9.4). */
  isControl = false;
  character: CharacterMember | undefined;
  resource: ResourceMember | undefined;
  /** The host member description (host members only). */
  host: ScriptInterfaceMember | undefined;
  /** The interface name (host members only). */
  interface: string | undefined;

  constructor(
    readonly owner: ObjectKind,
    readonly name: string,
    readonly kind: MemberKind,
    readonly parameters: readonly MemberParameter[],
    readonly valueType: BoundType | undefined,
  ) {}

  /** A host method call is a blocking point (§9.2) completed by the host. */
  get isHostCall(): boolean {
    return this.owner === 'host' && this.kind !== 'property';
  }
}

function p(name: string, type: BoundType): MemberParameter {
  return new MemberParameter(name, type, false);
}

function opt(name: string, type: BoundType, value?: ScriptValue): MemberParameter {
  return new MemberParameter(name, type, true, value);
}

const NO = ScriptValue.boolean(false);

function request(m: CharacterMember, ...ps: MemberParameter[]): ObjectMember {
  const member = new ObjectMember('character', m, 'method', ps, undefined);
  member.isRequest = true;
  member.character = m;
  return member;
}

function property(m: CharacterMember, type: BoundType, writable: boolean): ObjectMember {
  const member = new ObjectMember('character', m, 'property', [], type);
  member.isWritable = writable;
  member.character = m;
  return member;
}

function control(m: CharacterMember, isControl: boolean): ObjectMember {
  const member = new ObjectMember('character', m, 'method', [], undefined);
  member.isControl = isControl;
  member.character = m;
  return member;
}

/** §8.3 in table order. */
const CHARACTER_MEMBERS: readonly ObjectMember[] = [
  request('Show', opt('Fast', ScalarType.boolean, NO)),
  request('Hide', opt('Fast', ScalarType.boolean, NO)),
  request('Play', p('Animation', ScalarType.string), opt('Interrupt', ScalarType.boolean, NO)),
  request('PlayState', p('State', ScalarType.string), opt('Interrupt', ScalarType.boolean, NO)),
  request('Speak', p('Text', ScalarType.string), opt('Audio', ObjectType.resource), opt('Balloon', ScalarType.boolean), opt('Interrupt', ScalarType.boolean, NO)),
  request('Think', p('Text', ScalarType.string), opt('Interrupt', ScalarType.boolean, NO)),
  request('MoveTo', p('X', ScalarType.double), p('Y', ScalarType.double), opt('Speed', ScalarType.double)),
  request('GestureAt', p('X', ScalarType.double), p('Y', ScalarType.double)),
  request('Wait', p('Milliseconds', ScalarType.long)),
  control('Stop', true),
  control('StopAll', true),
  control('DismissBalloon', false),
  property('Name', ScalarType.string, false),
  property('Left', ScalarType.double, true),
  property('Top', ScalarType.double, true),
  property('Width', ScalarType.double, false),
  property('Height', ScalarType.double, false),
  property('Scale', ScalarType.double, true),
  property('Visible', ScalarType.boolean, false),
  property('IdleEnabled', ScalarType.boolean, true),
  property('SoundEffectsEnabled', ScalarType.boolean, true),
  property('SpeechEnabled', ScalarType.boolean, true),
  property('BalloonEnabled', ScalarType.boolean, true),
];

const RESOURCE_MEMBERS: readonly ObjectMember[] = (() => {
  const name = new ObjectMember('resource', 'Name', 'property', [], ScalarType.string);
  name.resource = 'Name';
  const media = new ObjectMember('resource', 'MediaType', 'property', [], ScalarType.string);
  media.resource = 'MediaType';
  return [name, media];
})();

/** An event of an object type with its parameter types. */
export interface ObjectEvent {
  readonly name: string;
  readonly parameters: readonly ScalarType[];
}

/** The fixed member tables of `Character` and `Resource`, and host members from interface descriptions. */
export const MemberCatalog = {
  character: CHARACTER_MEMBERS,
  resource: RESOURCE_MEMBERS,
  /** The character events (§8.3). */
  characterEvents: ['Click', 'DoubleClick'] as readonly string[],

  find(type: ObjectType, name: string): ObjectMember | undefined {
    switch (type.kind) {
      case 'character': return CHARACTER_MEMBERS.find((m) => ASCII.equalsIgnoringCase(m.name, name));
      case 'resource': return RESOURCE_MEMBERS.find((m) => ASCII.equalsIgnoringCase(m.name, name));
      case 'host': {
        const description = type.interface;
        const host = description?.member(name);
        if (description === undefined || host === undefined) return undefined;
        const kind: MemberKind = host.kind === 'sub' ? 'method' : host.kind === 'function' ? 'function' : 'property';
        const member = new ObjectMember('host', host.name, kind,
          host.parameters.map((x) => new MemberParameter(x.name, ScalarType.of(x.type), x.defaultValue !== undefined, x.defaultValue)),
          host.type === undefined ? undefined : ScalarType.of(host.type));
        member.isWritable = host.isWritable === true;
        member.host = host;
        member.interface = description.name;
        return member;
      }
    }
  },

  /** The events of an object type with their parameter types; undefined when unknown (unchecked host type). */
  events(type: ObjectType): readonly ObjectEvent[] | undefined {
    switch (type.kind) {
      case 'character': return MemberCatalog.characterEvents.map((name) => ({ name, parameters: [] }));
      case 'resource': return [];
      case 'host': {
        const description = type.interface;
        if (description === undefined) return undefined;
        return description.events.map((e) => ({ name: e.name, parameters: e.parameters.map((x) => ScalarType.of(x.type)) }));
      }
    }
  },
} as const;
