/**
 * Unit tests for the session command support check behind `mcpc @session --help`
 */

import { isSessionCommandSupported } from '../../../src/cli/session-commands.js';
import { KNOWN_SESSION_COMMANDS } from '../../../src/cli/parser.js';
import {
  EVENTS_EXTENSION_KEY,
  SKILLS_EXTENSION_KEY,
  TASKS_EXTENSION_KEY,
} from '../../../src/core/extensions.js';
import type { ServerDetails } from '../../../src/lib/types.js';

const ALWAYS = ['help', 'close', 'restart', 'ping', 'request', 'logs', 'grep'];
const EVENTS = [
  'events-get',
  'events-list',
  'events-poll',
  'events-stream',
  'events-subscribe',
  'events-unsubscribe',
];
const TASKS = ['tasks-list', 'tasks-get', 'tasks-result', 'tasks-cancel'];

function supported(protocolVersion: string, capabilities: ServerDetails['capabilities']): string[] {
  return KNOWN_SESSION_COMMANDS.filter((name) =>
    isSessionCommandSupported(name, { protocolVersion, capabilities })
  )
    .filter((name) => !ALWAYS.includes(name))
    .sort();
}

describe('isSessionCommandSupported', () => {
  it('keeps commands that need nothing from the server', () => {
    for (const name of ALWAYS) {
      expect(isSessionCommandSupported(name, { capabilities: {} })).toBe(true);
    }
    expect(supported('2025-11-25', {})).toEqual([]);
  });

  it('gates each command group on its capability', () => {
    expect(supported('2025-11-25', { tools: {} })).toEqual([
      'tools-call',
      'tools-get',
      'tools-list',
    ]);
    expect(supported('2025-11-25', { resources: {} })).toEqual([
      'resources-list',
      'resources-read',
      'resources-templates-list',
    ]);
    expect(supported('2025-11-25', { resources: { subscribe: true } })).toContain(
      'resources-unsubscribe'
    );
    expect(supported('2025-11-25', { prompts: {}, completions: {} })).toEqual([
      'completion-complete',
      'prompts-get',
      'prompts-list',
    ]);
  });

  it('gates era-specific commands on the protocol version', () => {
    const capabilities = { logging: {}, tasks: {} };
    expect(supported('2025-11-25', capabilities)).toEqual(['logging-set-level', ...TASKS].sort());
    expect(supported('2026-07-28', capabilities)).toEqual(['server-discover']);
  });

  it('offers extension commands only on 2026-07-28 connections', () => {
    const capabilities = {
      extensions: {
        [EVENTS_EXTENSION_KEY]: {},
        [SKILLS_EXTENSION_KEY]: {},
        [TASKS_EXTENSION_KEY]: {},
      },
    };
    expect(supported('2025-11-25', capabilities)).toEqual([]);
    expect(supported('2026-07-28', capabilities)).toEqual(
      ['server-discover', 'skills-get', 'skills-list', ...EVENTS, ...TASKS].sort()
    );
    expect(
      supported('2026-07-28', { extensions: { [SKILLS_EXTENSION_KEY]: { directoryRead: true } } })
    ).toContain('resources-directory-read');
  });
});
