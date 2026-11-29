// Optional verification against local character collections that are not distributed with the repository. Set
// CHARACTER_RUNTIME_CORPUS to one or more directories (separated by the platform's path delimiter) to run it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentHost, CharacterSource, ManualClock, type CharacterRuntimeError } from '../src/index.js';

const roots = (process.env['CHARACTER_RUNTIME_CORPUS'] ?? '').split(delimiter).filter((r) => r.length > 0);

function* characterFiles(dir: string, depth = 0): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (depth < 6) yield* characterFiles(path, depth + 1);
    } else if (/\.acs$/i.test(name)) yield path;
  }
}

describe.skipIf(roots.length === 0)('local character corpus', () => {
  it('loads every character lazily and plays its animations with bounded resources', () => {
    const refused = new Map<string, number>();
    let loaded = 0, largest = { file: '', bytes: 0, loadMs: 0, firstFrameMs: 0, playMs: 0, imageBytes: 0, frameBytes: 0 };
    const started = performance.now();
    for (const root of roots) {
      for (const file of characterFiles(root)) {
        const bytes = new Uint8Array(readFileSync(file));
        const t0 = performance.now();
        let source: CharacterSource;
        try {
          source = CharacterSource.fromBytes(bytes, file);
        } catch (e) {
          const code = (e as CharacterRuntimeError).code ?? 'defect';
          refused.set(code, (refused.get(code) ?? 0) + 1);
          expect(code).not.toBe('defect');
          continue;
        }
        const loadMs = performance.now() - t0;
        loaded++;
        const clock = new ManualClock();
        const host = new AgentHost(clock);
        const agent = host.create(source, { visibility: 'visible', idle: false });
        // Loading decodes no image and composes no frame.
        expect(agent.resources.statistics.imageDecodes).toBe(0);
        expect(agent.resources.statistics.compositions).toBe(0);
        const t1 = performance.now();
        for (const name of agent.animations) agent.play(name);
        let firstFrameMs = -1;
        for (let t = 0; t < 2_000 && (agent.activeRequest || agent.queuedRequests.length > 0); t++) {
          clock.advance(50);
          host.advance();
          if (agent.currentFrame.hasImage) {
            agent.composeFrame();
            if (firstFrameMs < 0) firstFrameMs = performance.now() - t1;
          }
        }
        const stats = agent.resources.statistics;
        expect(stats.images.bytes).toBeLessThanOrEqual(stats.images.budgetBytes);
        expect(stats.frames.bytes).toBeLessThanOrEqual(stats.frames.budgetBytes);
        if (bytes.length > largest.bytes)
          largest = { file, bytes: bytes.length, loadMs, firstFrameMs, playMs: performance.now() - t1, imageBytes: stats.images.peakBytes, frameBytes: stats.frames.peakBytes };
        host.dispose();
        expect(agent.resources.statistics.images.entries).toBe(0);
      }
    }
    console.log(JSON.stringify({ loaded, refused: Object.fromEntries(refused), seconds: (performance.now() - started) / 1000, largest }, null, 1));
    expect(loaded).toBeGreaterThan(0);
  }, 600_000);
});
