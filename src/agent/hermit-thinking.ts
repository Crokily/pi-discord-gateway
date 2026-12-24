import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ThinkingLevel } from '../types.js';

// Pi's CLI table only exposes a reasoning boolean, not thinkingLevelMap.
export function hermitLevels(ref: string): readonly ThinkingLevel[] | undefined {
  if (!ref.startsWith('hermit-shell/')) return undefined;
  const id = ref.slice('hermit-shell/'.length);
  if (/^claude-(haiku|sonnet|opus)-4-5$/.test(id))
    return ['off', 'minimal', 'low', 'medium', 'high'];
  if (/^claude-(sonnet|opus)-4-6$/.test(id)) return ['off', 'low', 'medium', 'high', 'max'];
  if (/^claude-((sonnet|opus)-5-[56]|fable-5-2)$/.test(id))
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  return [];
}

// Pi reports the same level for implicit and explicit medium. Keep the intent
// local to this child across guarded settings changes and resident reattach.
export function publishThinking(root: string, level?: string): void {
  const path = join(root, 'thinking-level');
  writeFileSync(`${path}.new`, level ?? 'unset', { mode: 0o600 });
  renameSync(`${path}.new`, path);
}
