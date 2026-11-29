/**
 * Errors with portable codes. Codes are normative (conformance codes of ACS.md §10, ACS15.md §7 and Runtime.md §4.2); message text
 * is diagnostic only.
 */
export class CharacterRuntimeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = new.target.name;
  }
}

/** A character file, image record or compressed stream that cannot be read. */
export class AcsFormatError extends CharacterRuntimeError {
  /**
   * True for image codes that describe a damaged or unsupported image block: nothing is drawn for such an image, and it stops painting of
   * the layers in front of it (Runtime.md §8).
   */
  get isUndecodableImage(): boolean {
    return UNDECODABLE_IMAGE_CODES.has(this.code);
  }
}

const UNDECODABLE_IMAGE_CODES = new Set(['compression', 'image-bounds', 'image-length', 'unsupported-image', 'palette']);

/** Content that is valid but deliberately not supported (for example an audio codec that is not decoded). Code `not-supported`. */
export class NotSupportedError extends CharacterRuntimeError {
  constructor(message: string) {
    super('not-supported', message);
  }
}

/** A malformed argument or a malformed supported file (for example a damaged WAVE sound). Code `invalid-argument`. */
export class InvalidArgumentError extends CharacterRuntimeError {
  constructor(message: string) {
    super('invalid-argument', message);
  }
}

/** An operation on a disposed object. Code `disposed`. */
export class DisposedError extends CharacterRuntimeError {
  constructor(message = 'The object has been disposed.') {
    super('disposed', message);
  }
}

