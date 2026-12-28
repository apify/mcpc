import { refusedRequestReason } from '../../../src/core/raw-request.js';

describe('refusedRequestReason', () => {
  it.each(['acme/search', 'tools/list', 'server/discover', 'tasks/get', 'ping', 'constructor'])(
    'allows %s',
    (method) => {
      expect(refusedRequestReason(method)).toBeUndefined();
    }
  );

  it.each([
    ['tools/call', 'mcpc @test tools-call'],
    ['tasks/cancel', 'mcpc @test tasks-cancel'],
    ['resources/subscribe', 'mcpc @test resources-subscribe'],
    ['resources/unsubscribe', 'mcpc @test resources-unsubscribe'],
    ['logging/setLevel', 'mcpc @test logging-set-level'],
    ['initialize', 'mcpc @test restart'],
    ['subscriptions/listen', 'mcpc @test resources-subscribe'],
  ])('refuses %s and names the command to use', (method, command) => {
    const reason = refusedRequestReason(method, '@test');
    expect(reason).toContain(method);
    expect(reason).toContain(command);
  });

  it.each(['tasks/update', 'notifications/cancelled', 'notifications/acme/custom'])(
    'refuses %s',
    (method) => {
      expect(refusedRequestReason(method)).toBeDefined();
    }
  );

  it('cannot be bypassed with a different letter case', () => {
    expect(refusedRequestReason('Tools/Call')).toBeDefined();
    expect(refusedRequestReason('NOTIFICATIONS/cancelled')).toBeDefined();
  });

  it.each(['', ' tools/call', 'tools/call ', 'tools/call\n', 'a b', 'vyhledávání'])(
    'refuses the malformed method name %j',
    (method) => {
      expect(refusedRequestReason(method)).toContain('Invalid method name');
    }
  );
});
