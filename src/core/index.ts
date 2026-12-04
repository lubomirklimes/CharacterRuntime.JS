export { ManualClock, SystemClock, DelegateClock, type Clock } from './clock.js';
export { AgentRandom, ScriptedRandom, splitMix64, type RandomSource } from './random.js';
export { CharacterSource, type CharacterInput } from './source.js';
export { CharacterResources, type ResourceBudget, type ResourceStatistics, type CacheStatistics } from './resources.js';
export { composeIndexed, composeFrame, composeMouthFrame, type IndexedLayer } from './compositor.js';
export {
  CharacterAgent, type AgentOptions, type BalloonOptions, type SpeakOptions, type PresentedFrame, type SpeechState, type StopKinds,
} from './agent.js';
export { AgentHost } from './host.js';
export { AgentRequest, type RequestResult, type SpeechProgress } from './request.js';
export {
  ALL_REQUEST_KINDS, STOP_ALL_DEFAULT_KINDS, RequestFailureCode, type RequestKind, type RequestStatus, type RequestEndReason,
} from './scheduler.js';
export type { AgentEvent, AgentEventType, AgentEventOf, AgentVisibility, AnimationCause } from './events.js';
export { isEncodedAudioOutput, type AudioOutput, type AudioLimits, type EncodedAudioOutput } from './audio.js';
export type { IdleOptions } from './activities.js';
export {
  balloonStyleFor, DEFAULT_BALLOON_STYLE, HIDDEN_BALLOON, type BalloonKind, type BalloonState, type BalloonStyle, type Point,
} from './balloon.js';
export {
  buildLipSync, approximateCues, boundCues, cuesFromPhonemes, visemeOfPhoneme, shapeOfViseme, letterClass, MAX_CUES,
  type LipSyncSource, type VisemeCue, type SpeechPhoneme,
} from './lipsync.js';
export {
  selectVoice, languageOfLangId, FakeSpeechProvider, silentPcm, EncodedAudio, type SpeechProvider, type SpeechVoice, type SpeechVoiceGender,
  type SpeechSynthesisRequest, type SpeechAudio, type SpeechContent, type SpeechVoiceDecision, type FakeSpeechOptions,
} from './speech.js';
export { pacedSpeech, wrapText, textWords, textLength, type SpeechWordMark, type TextWord, type PacingOptions } from './text.js';
