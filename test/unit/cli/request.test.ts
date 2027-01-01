import { sendRequest, requestHint } from '../../../src/cli/commands/request.js';

const OPTIONS = { outputMode: 'human' as const };

describe('sendRequest argument checks', () => {
  it('refuses an unsafe method, naming the session', async () => {
    await expect(sendRequest('@test', 'tools/call', { ...OPTIONS, args: [] })).rejects.toThrow(
      'mcpc @test tools-call'
    );
  });

  it('explains how to split a whole JSON-RPC message', async () => {
    const message = '{"jsonrpc":"2.0","id":1,"method":"acme/search","params":{}}';
    await expect(sendRequest('@test', message, OPTIONS)).rejects.toThrow(
      'mcpc @test request acme/search'
    );
    await expect(
      sendRequest('@test', 'acme/search', { ...OPTIONS, args: [message] })
    ).rejects.toThrow('mcpc @test request acme/search');
  });
});

describe('requestHint', () => {
  it('points at the dedicated command when there is one', () => {
    expect(requestHint('@test', 'tools/list', {})).toContain('mcpc @test tools-list');
    expect(requestHint('@test', 'resources/directory/read', {})).toContain(
      'mcpc @test resources-directory-read'
    );
  });

  it('mentions further pages without echoing the server-supplied cursor', () => {
    const hint = requestHint('@test', 'acme/list', { nextCursor: '$(evil)' });
    expect(hint).toContain('cursor:=');
    expect(hint).not.toContain('evil');
  });

  it('is silent when there is nothing to suggest', () => {
    expect(requestHint('@test', 'acme/search', { hits: [] })).toBeUndefined();
  });
});
