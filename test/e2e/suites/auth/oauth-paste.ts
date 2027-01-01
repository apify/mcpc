// Drive the Windows paste prompt without opening a browser or needing a POSIX FIFO.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { handleOAuthEndpoints } from '../../server/fixtures.js';

const profile = process.argv[2];
const home = process.env.MCPC_HOME_DIR;
assert(home && (profile === 'pasted' || profile === 'forged'));

// Share the mock authorization server with both MCP protocol eras. Keep it in
// this process so that it closes with the test, including on assertion failure.
let tokenRequests = 0;
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', origin);
  if (url.pathname === '/token') tokenRequests++;
  const handled = await handleOAuthEndpoints(req, res, url, {
    port,
    authCode: true,
    clientId: '',
    clientSecret: '',
    noMetadata: false,
  });
  if (!handled) res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
const { port } = address;
const origin = `http://localhost:${port}`;

// Without child-process and native-addon permissions, mcpc cannot launch
// rundll32 or touch the OS keychain. It uses the suite's isolated file store.
const login = spawn(
  process.execPath,
  [
    process.allowedNodeEnvironmentFlags.has('--permission')
      ? '--permission'
      : '--experimental-permission',
    '--allow-fs-read=*',
    `--allow-fs-write=${home}`,
    'dist/cli/index.js',
    'login',
    origin,
    '--profile',
    profile,
  ],
  // Do not inherit proxy settings or NODE_OPTIONS that could grant permissions.
  { timeout: 20_000, env: { MCPC_HOME_DIR: home } }
);
try {
  const closed = once(login, 'close');
  let stdout = '';
  login.stdout.on('data', (chunk) => (stdout += chunk));
  let authorizationUrl: URL | undefined;
  let browserFailed = false;
  let prompt = false;
  let rejected = false;
  for await (const line of createInterface({ input: login.stderr })) {
    if (line.startsWith('Authorization URL: ')) {
      authorizationUrl = new URL(line.slice('Authorization URL: '.length));
    }
    if (line.includes('Could not open browser')) browserFailed = true;
    if (line.includes('does not belong to this login')) rejected = true;
    if (!line.includes('Paste the callback URL')) continue;
    prompt = true;
    assert(authorizationUrl?.origin === origin, 'expected the local authorization URL');
    const response = await fetch(authorizationUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const location = response.headers.get('location');
    assert(location);
    const callback = new URL(location);
    assert(callback.searchParams.has('code') && callback.searchParams.has('state'));
    if (profile === 'forged') callback.searchParams.set('state', 'wrong');
    // Deliberately leave the writer open. Login must still exit on its own.
    login.stdin.write(`${callback}\n`);
  }
  const [code, signal] = await closed;
  assert.equal(signal, null, 'login did not exit on its own');
  assert(browserFailed, 'login should fail to open the browser');
  assert(prompt, 'login should prompt for a callback URL');
  if (profile === 'forged') {
    assert.notEqual(code, 0);
    assert(rejected, 'login should reject a mismatched state');
    assert.equal(tokenRequests, 0, 'a mismatched callback must not be redeemed');
  } else {
    assert.equal(code, 0);
    assert(stdout.includes('Authentication successful'));
    assert.equal(tokenRequests, 1);
  }
  // A rejected login in an empty home may never create profiles.json.
  const contents = await readFile(join(home, 'profiles.json'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (profile === 'forged' && error.code === 'ENOENT') return undefined;
      throw error;
    }
  );
  const saved =
    contents === undefined
      ? undefined
      : JSON.parse(contents).profiles[`localhost:${port}`]?.[profile];
  if (profile === 'forged') assert(!saved, 'no profile should be saved');
  else assert.equal(saved?.authType, 'oauth');
} finally {
  if (login.exitCode === null) login.kill();
  server.close();
}
