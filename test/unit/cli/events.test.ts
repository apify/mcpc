/**
 * Unit tests for the options and output of the events commands
 */

import { buildEventsRequest } from '../../../src/cli/commands/events.js';
import {
  formatEvent,
  formatEventExamples,
  formatEventTypes,
  shellQuote,
} from '../../../src/cli/output.js';
import type { EventDescriptor } from '../../../src/lib/types.js';

const build: EventDescriptor = {
  name: 'build.finished',
  description: 'A build has finished.',
  delivery: ['poll', 'push'],
  inputSchema: {
    type: 'object',
    properties: { branch: { type: 'string' }, status: { type: 'string' } },
    required: ['branch'],
  },
  payloadSchema: { type: 'object', properties: { buildId: { type: 'string' } } },
};

describe('buildEventsRequest', () => {
  it('sends only what was given', () => {
    expect(buildEventsRequest('build', { outputMode: 'json' })).toEqual({ name: 'build' });
    expect(
      buildEventsRequest('build', {
        outputMode: 'json',
        args: ['branch:=main'],
        cursor: 'c_1',
        maxAge: '1h',
      })
    ).toEqual({
      name: 'build',
      arguments: { branch: 'main' },
      cursor: 'c_1',
      maxAgeMs: 3_600_000,
    });
  });

  it('reads a --max-age without a unit as seconds', () => {
    const options = { outputMode: 'json', cursor: 'c', maxAge: '1.5' } as const;
    expect(buildEventsRequest('build', options).maxAgeMs).toBe(1500);
  });

  it.each([
    [{ maxAge: '5m' }, /needs --cursor/],
    [{ maxAge: 'soon', cursor: 'c' }, /Invalid --max-age value: "soon"/],
    [{ cursor: '' }, /--cursor is empty/],
  ])('rejects %j', (options, message) => {
    expect(() => buildEventsRequest('build', { outputMode: 'json', ...options })).toThrow(message);
  });
});

describe('events output', () => {
  it('lists event types without saying how they are delivered, unless mcpc cannot', () => {
    const hook = { ...build, name: 'hook', delivery: ['webhook'] } as EventDescriptor;
    const output = formatEventTypes([build, hook], { sessionName: '@ci' });
    expect(output).toContain('Events (2):');
    expect(output).toContain('* `build.finished (branch:str, status?:str)`\n');
    expect(output).toMatch(/`hook .*` \[webhook only/);
    expect(output).toContain('mcpc @ci events-get <name>');
  });

  it('shows all details with full', () => {
    const output = formatEventTypes([build], { full: true });
    expect(output).toContain('Event: `build.finished`');
    expect(output).toContain('Payload:\n* `buildId`: string');
    expect(output).toContain('A build has finished.');
  });

  it('suggests commands with example arguments', () => {
    const output = formatEventExamples(build, '@ci');
    expect(output).toContain('mcpc @ci events-stream build.finished branch:=');
    expect(output).toContain('mcpc @ci events-poll build.finished branch:=');
  });

  it('prints one line per event, with the date unless it is today', () => {
    const event = { eventId: 'e', name: 'build', data: { text: 'a\nb' } };
    const now = formatEvent({ ...event, timestamp: new Date().toISOString() });
    expect(now).toMatch(/^\d\d:\d\d:\d\d {2}\{"text":"a\\nb"\}$/);
    const old = formatEvent({ ...event, timestamp: '2020-05-05T12:00:00Z' });
    expect(old).toMatch(/^2020-05-0\d \d\d:\d\d:\d\d {2}\{/);
  });

  it('quotes values for the shell', () => {
    expect(shellQuote('branch:=main')).toBe('branch:=main');
    expect(shellQuote('$(id)')).toBe("'$(id)'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});
