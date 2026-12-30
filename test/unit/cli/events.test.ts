/**
 * Unit tests for the options and output of the events commands
 */

import { buildEventsRequest, buildSubscribeRequest } from '../../../src/cli/commands/events.js';
import {
  formatEvent,
  formatEventExamples,
  formatEventTypes,
  formatExpiry,
  formatServerDetails,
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
    [{ maxAge: '0', cursor: 'c' }, /Invalid --max-age value: "0"/],
    [{ cursor: '' }, /--cursor is empty/],
  ])('rejects %j', (options, message) => {
    expect(() => buildEventsRequest('build', { outputMode: 'json', ...options })).toThrow(message);
  });
});

describe('buildSubscribeRequest', () => {
  const secret = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  const url = 'https://example.com/hook';

  it('sends only what was given', () => {
    const options = { outputMode: 'json', secret } as const;
    expect(buildSubscribeRequest('build', url, options)).toEqual({ name: 'build', url, secret });
    expect(
      buildSubscribeRequest('build', url, { ...options, args: ['branch:=main'], ttl: '1h' })
    ).toEqual({ name: 'build', url, secret, arguments: { branch: 'main' }, ttlMs: 3_600_000 });
    expect(buildSubscribeRequest('build', url, { ...options, ttl: 'none' }).ttlMs).toBeNull();
  });

  it('accepts plain HTTP on this computer only', () => {
    const options = { outputMode: 'json', secret } as const;
    expect(buildSubscribeRequest('build', 'http://localhost:1/a', options).url).toBe(
      'http://localhost:1/a'
    );
    for (const bad of ['http://example.com', 'example.com/hook', 'ftp://localhost/']) {
      expect(() => buildSubscribeRequest('build', bad, options)).toThrow(/Invalid webhook URL/);
    }
  });

  it.each([
    [{}, /Missing --secret/],
    [{ secret: 'hunter2' }, /Invalid --secret/],
    [{ secret: 'whsec_c2hvcnQ=' }, /Invalid --secret/],
    [{ secret, ttl: 'never' }, /Invalid --ttl value: "never"/],
    [{ secret, ttl: '0' }, /Invalid --ttl value/],
    [{ secret, ttl: '9999d' }, /Invalid --ttl value: "9999d"\. Must be at most 3650d/],
    [{ secret, maxAge: '5m' }, /needs --cursor/],
  ])('rejects %j', (options, message) => {
    expect(() => buildSubscribeRequest('build', url, { outputMode: 'json', ...options })).toThrow(
      message
    );
  });

  it('never prints a secret it rejects', () => {
    const call = (): unknown =>
      buildSubscribeRequest('build', url, { outputMode: 'json', secret: 'whsec_hunter2' });
    expect(call).toThrow(expect.not.stringContaining('hunter2'));
  });
});

describe('events output', () => {
  it('marks the event types that a webhook can get', () => {
    const hook = { ...build, name: 'hook', delivery: ['webhook'] } as EventDescriptor;
    const both = { ...build, name: 'both', delivery: ['poll', 'webhook'] } as EventDescriptor;
    const output = formatEventTypes([build, hook, both], { sessionName: '@ci' });
    expect(output).toContain('Events (3):');
    expect(output).toContain('* `build.finished (branch:str, status?:str)`\n');
    expect(output).toMatch(/`hook .*` \[webhook only\]\n/);
    expect(output).toMatch(/`both .*` \[webhook\]\n/);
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
    expect(output).not.toContain('events-subscribe');
  });

  it('suggests only events-subscribe for a webhook-only event type', () => {
    const output = formatEventExamples({ ...build, delivery: ['webhook'] }, '@ci');
    expect(output).toContain('mcpc @ci events-subscribe build.finished https://');
    expect(output).not.toContain('events-poll');
  });

  it('shows when a subscription expires', () => {
    const inMinutes = (n: number): string => new Date(Date.now() + n * 60_000).toISOString();
    expect(formatExpiry(null)).toBe('never expires');
    expect(formatExpiry(inMinutes(5))).toBe('expires in 5m');
    expect(formatExpiry(inMinutes(180))).toBe('expires in 3h');
    expect(formatExpiry(inMinutes(3 * 24 * 60))).toBe('expires in 3 days');
    expect(formatExpiry(inMinutes(-5))).toBe('expired 5m ago');
  });

  it('lists the subscriptions of a session with arguments that can be pasted back', () => {
    const entry = {
      name: 'build',
      arguments: { branch: 'a b', id: '5', n: 5 },
      url: 'https://example.com/hook',
      id: 'sub_1',
      subscribedAt: '2026-01-01T00:00:00Z',
      refreshBefore: null,
    };
    const details = { capabilities: {}, protocolVersion: '2026-07-28' };
    const output = formatServerDetails(details, '@ci', [], [], undefined, [entry]);
    expect(output).toContain(
      `* \`build 'branch:=a b' 'id:="5"' n:=5\` → https://example.com/hook (never expires)`
    );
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
