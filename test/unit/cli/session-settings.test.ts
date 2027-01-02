/**
 * Tests for comparing a running session with the settings of a `connect` command
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionData } from '../../../src/lib/types.js';

const stored = vi.hoisted(() => ({
  headers: undefined as Record<string, string> | undefined,
  env: undefined as Record<string, string> | undefined,
  proxyToken: undefined as string | undefined,
}));

vi.mock('../../../src/lib/auth/keychain.js', () => ({
  readKeychainSessionHeaders: () => Promise.resolve(stored.headers),
  readKeychainSessionEnv: () => Promise.resolve(stored.env),
  readKeychainProxyBearerToken: () => Promise.resolve(stored.proxyToken),
}));

const { listSettingChanges } = await import('../../../src/cli/session-settings.js');

const url = 'https://mcp.example.com';

function session(data: Partial<SessionData> = {}): SessionData {
  return { name: '@demo', server: { url }, createdAt: '2026-01-01T00:00:00Z', ...data };
}

beforeEach(() => {
  stored.headers = stored.env = stored.proxyToken = undefined;
});

describe('listSettingChanges', () => {
  it('finds nothing when both have no settings', async () => {
    expect(await listSettingChanges(session(), { server: { url } })).toEqual([]);
  });

  it('finds nothing when every setting is the same', async () => {
    stored.headers = { 'X-Key': 'secret' };
    stored.proxyToken = 'token';
    const proxy = { host: '127.0.0.1', port: 8080 };
    const changes = await listSettingChanges(
      session({
        server: {
          url,
          headers: { 'X-Key': '<redacted>' },
          timeout: 60,
          protocolVersion: '2025-11-25',
        },
        profileName: 'work',
        proxy,
        x402: 'auto',
        x402BudgetUsd: 5,
        insecure: true,
        elicitation: true,
      }),
      {
        // Header names are case-insensitive
        server: {
          url,
          headers: { 'x-key': 'secret' },
          timeout: 60,
          protocolVersion: '2025-11-25',
        },
        profile: 'work',
        proxy: { ...proxy },
        proxyBearerToken: 'token',
        x402: 'auto',
        x402BudgetUsd: 5,
        insecure: true,
        elicitation: true,
      }
    );
    expect(changes).toEqual([]);
  });

  it('lists the settings that the command leaves out', async () => {
    const changes = await listSettingChanges(
      session({
        server: { url, timeout: 60, protocolVersion: '2025-11-25' },
        profileName: 'default',
        proxy: { host: '127.0.0.1', port: 8080 },
        x402: 'auto',
        insecure: true,
        elicitation: true,
      }),
      { server: { url }, noProfile: true }
    );
    expect(changes).toEqual([
      '--profile: default → off',
      '--protocol-version: 2025-11-25 → off',
      '--timeout: 60s → off',
      '--proxy: 127.0.0.1:8080 → off',
      '--x402: auto → off',
      '--x402-budget: $10 → off',
      '--insecure: on → off',
      '--elicit: on → off',
    ]);
  });

  it('lists the settings that the command adds or changes', async () => {
    const changes = await listSettingChanges(
      session({ x402: 'auto', x402BudgetUsd: 10, proxy: { host: '127.0.0.1', port: 8080 } }),
      {
        server: { url, timeout: 60 },
        x402: 'exact',
        x402BudgetUsd: 20,
        proxy: { host: '127.0.0.1', port: 8081 },
        elicitation: true,
      }
    );
    expect(changes).toEqual([
      '--timeout: off → 60s',
      '--proxy: 127.0.0.1:8080 → 127.0.0.1:8081',
      '--x402: auto → exact',
      '--x402-budget: $10 → $20',
      '--elicit: off → on',
    ]);
  });

  it('takes a session without a stored x402 budget for one with the default', async () => {
    expect(
      await listSettingChanges(session({ x402: 'auto' }), {
        server: { url },
        x402: 'auto',
        x402BudgetUsd: 10,
      })
    ).toEqual([]);
  });

  it('compares secrets by value without ever showing one', async () => {
    stored.headers = { Authorization: 'Bearer old-secret', 'X-Gone': 'gone-secret' };
    stored.proxyToken = 'old-token';
    const changes = await listSettingChanges(
      session({
        server: { url, headers: { Authorization: '<redacted>', 'X-Gone': '<redacted>' } },
        proxy: { host: '127.0.0.1', port: 8080 },
      }),
      {
        server: { url, headers: { Authorization: 'Bearer new-secret', 'X-New': 'added-secret' } },
        proxy: { host: '127.0.0.1', port: 8080 },
        proxyBearerToken: 'new-token',
      }
    );
    expect(changes).toEqual([
      '--proxy-bearer-token: different value',
      'header authorization: different value',
      'header x-gone: set → off',
      'header x-new: off → set',
    ]);
  });

  it('compares the env of a stdio server', async () => {
    const server = { command: 'node', args: ['server.js'] };
    stored.env = { TOKEN: 'old-secret', SAME: '1' };
    expect(
      await listSettingChanges(
        session({ server: { ...server, env: { TOKEN: '<redacted>', SAME: '<redacted>' } } }),
        { server: { ...server, env: { TOKEN: 'new-secret', SAME: '1' } } }
      )
    ).toEqual(['env TOKEN: different value']);
  });

  describe('profile', () => {
    it.each([
      // Without a flag, connect takes the default profile if there is one
      ['default', {}, []],
      [undefined, {}, []],
      ['work', {}, ['--profile: work → default']],
      ['work', { profile: 'work' }, []],
      [undefined, { profile: 'work' }, ['--profile: off → work']],
      ['default', { noProfile: true }, ['--profile: default → off']],
      // An x402 payment stands in for the login
      ['default', { x402: 'auto' }, ['--profile: default → off']],
    ])('session with %s, command with %j', async (profileName, flags, expected) => {
      const changes = await listSettingChanges(
        session({ profileName, x402: flags.x402 as never }),
        {
          server: { url },
          ...flags,
        }
      );
      expect(changes).toEqual(expected);
    });

    it('expects none when the command sends its own Authorization header', async () => {
      const changes = await listSettingChanges(session({ profileName: 'default' }), {
        server: { url, headers: { authorization: 'Bearer secret' } },
      });
      expect(changes).toEqual(['--profile: default → off', 'header authorization: off → set']);
    });
  });
});
