import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { bumpPromptCount } from '../../src/core/liveState.js';
import { parseSessionId, sessionStartContext, userPromptContext } from '../../src/cli/hook.js';
import type { Annotation, RegistryEntry } from '../../src/core/types.js';

const ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const payload = JSON.stringify({ session_id: ID, hook_event_name: 'SessionStart', source: 'startup' });
const ann = (o: Partial<Annotation> = {}): Annotation => ({ sessionId: ID, flags: [], labels: [], done: false, hidden: false, deleted: false, ...o });
const none = { annotation: () => null, all: () => new Map<string, Annotation>(), registry: () => null };

describe('parseSessionId', () => {
  it('reads session_id and survives junk', () => {
    expect(parseSessionId(payload)).toBe(ID);
    expect(parseSessionId('not json')).toBeNull();
    expect(parseSessionId('{}')).toBeNull();
  });
});

describe('sessionStartContext', () => {
  it('says nothing at all when there is no session id', () => {
    expect(sessionStartContext('not json', none)).toBe('');
  });

  it('nudges an unnamed session to name itself', () => {
    expect(sessionStartContext(payload, none)).toContain('has no Agentctl name');
  });

  it('hands a named session its own name instead of the nudge', () => {
    const out = sessionStartContext(payload, { ...none, annotation: () => ann({ name: 'billing spike' }) });
    expect(out).toContain('"billing spike"');
    expect(out).not.toContain('has no Agentctl name');
  });

  it('surfaces flags, notes, done state and a due reminder', () => {
    const out = sessionStartContext(payload, {
      ...none,
      annotation: () => ann({ flags: ['todo'], note: 'waiting on Dor', done: true, remindAt: '2020-01-01T00:00:00Z' }),
      now: new Date('2026-08-29T12:00:00Z'),
    });
    expect(out).toContain('#todo');
    expect(out).toContain('waiting on Dor');
    expect(out).toContain('agentctl done --undo');
    // a done session never nags about its reminder
    expect(out).not.toContain('reminder is due');
  });

  it('reports reminders that came due on OTHER sessions', () => {
    const other = ann({ sessionId: 'bbbb', name: 'the other one', remindAt: '2020-01-01T00:00:00Z' });
    const out = sessionStartContext(payload, {
      annotation: () => null,
      all: () => new Map([['bbbb', other]]),
      transcripts: () => new Set(['bbbb']),
      now: new Date('2026-08-29T12:00:00Z'),
    });
    expect(out).toContain('1 other session(s)');
    expect(out).toContain('the other one');
    expect(out).toContain('`agentctl resume bbbb`');
    expect(out).toContain('agentctl annotations --due');
  });

  it('offers `done`, not `resume`, for a due reminder whose transcript is gone', () => {
    const other = ann({ sessionId: 'bbbb', name: 'orphan', remindAt: '2020-01-01T00:00:00Z' });
    const out = sessionStartContext(payload, {
      annotation: () => null,
      all: () => new Map([['bbbb', other]]),
      transcripts: () => new Set(),
      now: new Date('2026-08-29T12:00:00Z'),
    });
    expect(out).toContain('transcript gone');
    expect(out).toContain('`agentctl done bbbb`');
    expect(out).not.toContain('`agentctl resume bbbb`');
  });

  it('leaves naming to the prompt hook when Claude Code tracks /rename', () => {
    const registry = (): RegistryEntry => ({ kind: 'interactive', nameSource: 'derived', name: 'agentctl-44' });
    expect(sessionStartContext(payload, { ...none, registry })).not.toContain('has no Agentctl name');
    const early = (): RegistryEntry => ({ kind: 'interactive' });
    expect(sessionStartContext(payload, { ...none, registry: early })).not.toContain('has no Agentctl name');
  });

  it('always ends with the tool list so the model knows the commands', () => {
    const last = sessionStartContext(payload, none).trimEnd().split('\n').at(-1)!;
    expect(last).toContain('agentctl name/note/label/flag/remind/due/done');
    expect(last).toContain('agentctl-sessions');
  });

  it('points at the branch issue key when the session has no labels yet', () => {
    const out = sessionStartContext(payload, { ...none, branch: () => 'feature/RD-12345-thing' });
    expect(out).toContain('RD-12345');
    expect(out).toContain('agentctl label RD-12345');
  });

  it('says nothing about the branch once labels exist', () => {
    const out = sessionStartContext(payload, {
      ...none,
      annotation: () => ann({ labels: ['RD-999'] }),
      branch: () => 'feature/RD-12345-thing',
    });
    expect(out).toContain('RD-999');
    expect(out).not.toContain('RD-12345');
  });

  it('flags an overdue session and reports a future due date plainly', () => {
    const now = new Date('2026-08-29T12:00:00Z');
    const overdue = sessionStartContext(payload, {
      ...none, annotation: () => ann({ dueAt: '2020-01-01T00:00:00Z' }), now,
    });
    expect(overdue).toContain('past its due date');
    const upcoming = sessionStartContext(payload, {
      ...none, annotation: () => ann({ dueAt: '2030-01-01T00:00:00Z' }), now,
    });
    expect(upcoming).toContain('Due 2030-01-01');
    expect(upcoming).not.toContain('past its due date');
  });
});

describe('userPromptContext', () => {
  const prompt = JSON.stringify({ session_id: ID, hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  const reg = (o: Partial<RegistryEntry> = {}) => (): RegistryEntry =>
    ({ kind: 'interactive', nameSource: 'derived', name: 'agentctl-44', ...o });
  const run = (deps: Parameters<typeof userPromptContext>[1]) => {
    const renamed: [string, string][] = [];
    const out = userPromptContext(prompt, { annotation: () => null, setName: (i, n) => { renamed.push([i, n]); }, ...deps });
    return { out, renamed };
  };

  it('stays silent on the first prompt of an unnamed session', () => {
    expect(run({ registry: reg(), bump: () => 1 }).out).toBe('');
  });

  it('asks for a /rename from the second prompt on', () => {
    const { out, renamed } = run({ registry: reg(), bump: () => 2, env: {} });
    expect(out).toContain('agentctl name "<name>"');
    expect(out).toContain('Rename: **/rename <name>**');
    expect(out).not.toContain('ghostex');
    expect(out.trimEnd().split('\n')).toHaveLength(1);
    expect(renamed).toEqual([]);
  });

  it('inside Ghostex has the model rename itself first, asking only as fallback', () => {
    const { out } = run({ registry: reg(), bump: () => 2, env: { GHOSTEX_GLOBAL_SESSION_REF: 'S1:P1:G1' } });
    expect(out).toContain('ghostex rename-command "$GHOSTEX_GLOBAL_SESSION_REF" "<name>" && agentctl name "<name>"');
    expect(out).toContain('FIRST tool call');
    expect(out).toContain('Renamed: **<name>**');
    expect(out).toContain('If the command fails, run `agentctl name "<name>"`');
    expect(out.trimEnd().split('\n')).toHaveLength(1);
  });

  it('says nothing once the user has renamed it', () => {
    const { out } = run({
      registry: reg({ nameSource: 'user', name: 'pr-412-review' }),
      annotation: () => ann({ name: 'pr-412-review' }),
      bump: () => 5,
    });
    expect(out).toBe('');
  });

  it('counts prompts before Claude Code sets nameSource, and asks from the second', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentctl-prompts-'));
    const bump = (i: string) => bumpPromptCount(i, dir);
    // The registry gets nameSource only around prompt 5 (seen with Claude Code 2.1.x).
    const outs = [1, 2, 3, 4, 5].map(n =>
      run({ registry: reg(n < 5 ? { nameSource: undefined } : {}), bump, env: {} }).out);
    expect(outs[0]).toBe('');
    expect(outs.slice(1).every(o => o.includes('agentctl name "<name>"'))).toBe(true);
    expect(bumpPromptCount(ID, dir)).toBe(6);
  });

  it('treats a colliding chosen name as named: silent, and synced', () => {
    const { out, renamed } = run({ registry: reg({ nameSource: 'collision', name: 'pr-412-review' }), bump: () => 5 });
    expect(out).toBe('');
    expect(renamed).toEqual([[ID, 'pr-412-review']]);
  });

  it('treats Claude Code\'s own auto title as no name: asks, and never copies it', () => {
    const { out, renamed } = run({ registry: reg({ nameSource: 'auto', name: 'Task management tool' }), bump: () => 2, env: {} });
    expect(out).toContain('agentctl name "<name>"');
    expect(renamed).toEqual([]);
  });

  it('syncs the Agentctl name to the /rename name, only when it differs', () => {
    const named = reg({ nameSource: 'user', name: 'pr-412-review' });
    expect(run({ registry: named, annotation: () => ann({ name: 'old words' }) }).renamed).toEqual([[ID, 'pr-412-review']]);
    expect(run({ registry: named }).renamed).toEqual([[ID, 'pr-412-review']]);
    expect(run({ registry: named, annotation: () => ann({ name: 'pr-412-review' }) }).renamed).toEqual([]);
  });

  it('exits silently without a registry entry, for non-interactive sessions, or on junk input', () => {
    expect(run({ registry: () => null, bump: () => 9 }).out).toBe('');
    expect(run({ registry: reg({ kind: 'sdk-cli' }), bump: () => 9 }).out).toBe('');
    expect(userPromptContext('not json', { registry: reg(), bump: () => 9 })).toBe('');
    expect(userPromptContext(JSON.stringify({ session_id: '../etc' }), { registry: reg(), bump: () => 9 })).toBe('');
  });
});
