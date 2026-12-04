// Browser adapters: Canvas 2D rendering, Web Audio output, Web Speech synthesis and page hosting. They build on the portable runtime,
// which is re-exported so that a page needs one import.
export * from '../index.js';
export { AnimationFrameClock } from './animation-frame-clock.js';
export { CanvasRenderer, type CanvasRendererOptions } from './canvas-renderer.js';
export { WebAudioEngine, type WebAudioOptions, type WebAudioState, type WebAudioVoice } from './web-audio.js';
export { WebSpeechProvider, type WebSpeechOptions, type WebSpeechOutcome, type WebSpeechStatistics, type WebSpeechTiming } from './web-speech.js';
export { BrowserCharacterHost, type BrowserHostOptions, type CharacterPointerEvent } from './host.js';
