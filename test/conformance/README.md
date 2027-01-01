# MCP conformance tests

These tests run the reference [`@modelcontextprotocol/conformance`](https://github.com/modelcontextprotocol/conformance)
suite against mcpc. The framework starts a purpose-built server per scenario,
runs `client.mjs` (the adapter) against it, and records checks based on what the
server observed on the wire. It tests mcpc as a real user drives it — the
adapter only ever invokes the `mcpc` binary.

Run one scenario locally:

```bash
pnpm run build
pnpm exec conformance client \
  --command "node test/conformance/client.mjs" \
  --scenario auth/client-credentials-basic \
  --timeout 180000
```

List everything the framework offers with
`pnpm exec conformance list --client`.

In CI the scenarios run via `.github/workflows/conformance.yml`, which the
release workflow depends on — a conformance regression blocks a release.

## Keeping these in sync

**Conformance scenarios are part of the test surface, like the e2e suites.**
When a change touches protocol behaviour, the OAuth flows, or transport
handling, check whether a scenario covers it and update the adapter in the same
PR — the same rule that applies to `test/e2e`. Two failure modes to avoid:

- A deliberate behaviour change breaks the adapter, and the break is only
  discovered when a release is gated (this happened in #329/#331).
- A new feature ships with a scenario already available upstream and nobody
  wires it up.

The conformance package is pinned in `package.json`, so a new upstream version
cannot break a release on its own. When upgrading it, run every scenario (CI on
pull requests does not run them), then re-run `list --client` and check for
newly added scenarios.

## Covered

| Scenario | What it pins down |
| --- | --- |
| `initialize` | Handshake, then the list-style commands against a minimal server |
| `tools_call` | `tools-list`/`tools-get`/`tools-call` argument-parsing paths; `--task` is refused when the server has no `tasks` capability |
| `elicitation-sep1034-client-defaults` | Form elicitation on 2025-11-25: a user who presses Enter at every field sends the defaults, with the right types |
| `sep-2322-client-request-state` | Elicitation on 2026-07-28: an `input_required` result is answered by repeating the call, `requestState` comes back exactly when it was sent, and other calls carry none of it. A result without `resultType` is not repeated either, but the SDK reports it as invalid instead of taking it for `complete` |
| `auth/client-credentials-basic` | `login --grant client-credentials` with `client_secret_basic`, incl. RFC 9728 discovery of an authorization server on another origin |
| `auth/client-credentials-jwt` | The same via `private_key_jwt` (`--client-key`), signed with ES256 |
| `auth/metadata-default`, `auth/metadata-var1`, `auth/metadata-var2` | Interactive `login` (authorization code + PKCE): discovery of protected-resource and authorization-server metadata at the default and path-based locations |
| `auth/scope-from-scopes-supported`, `auth/scope-omitted-when-undefined` | Which `scope` the authorization request carries |
| `auth/token-endpoint-auth-basic`, `-post`, `-none` | The token-endpoint client authentication method the server registered |
| `auth/pre-registration` | `login --client-id --client-secret` against a server without dynamic registration |
| `auth/2025-03-26-oauth-endpoint-fallback` | Default endpoints when a 2025-03-26 server publishes no metadata |
| `auth/resource-mismatch` | `login` refuses when the protected resource metadata names another server |
| `auth/offline-access-scope`, `auth/offline-access-not-supported` | `offline_access` is requested only when the server supports it |
| `dns-rebinding-protection` | Server scenario, run through `mcpc connect --proxy` by `server.mjs` (see below): the proxy rejects non-loopback `Host`/`Origin` headers and accepts loopback ones |

`sse-retry` is implemented but excluded from default runs: it surfaces a known
mcpc SSE-reconnect timing issue. Run it explicitly with
`gh workflow run conformance.yml -f scenario=sse-retry`.

## Not covered yet

The interactive scenarios above need nobody at a browser: the adapter puts a
stand-in for the platform's browser launcher (`xdg-open`, `open`) first on
`PATH`, and it follows the authorization redirect to mcpc's loopback callback.
`mcpc login` itself runs unchanged, with stdin detached so it skips the "Press
Enter" prompt. (Not on Windows, where the browser is opened through `rundll32`.)

These interactive `auth/*` scenarios do not pass yet and are left out of CI;
each is a gap in mcpc, not in the adapter:

| Scenario | What happens |
| --- | --- |
| `auth/metadata-var3` | Discovery misses the authorization server metadata, so registration goes to `/register` on the wrong origin (404) |
| `auth/2025-03-26-oauth-metadata-backcompat` | Login stops on an issuer mismatch (`/` expected, `/oauth` advertised) |
| `auth/scope-from-www-authenticate` | `login` does not request the scope named in the server's `WWW-Authenticate` challenge |
| `auth/scope-step-up`, `auth/scope-retry-limit` | A 403 `insufficient_scope` is reported, never followed by a second authorization (mcpc only authorizes in `login`) |
| `auth/basic-cimd` | All checks pass, with one warning: the URL-based client ID is not used although the server advertises CIMD support |

`auth/cross-app-access-complete-flow` (SEP-990) has not been tried with the
stand-in browser yet.

The elicitation scenarios need somebody at the keyboard: mcpc never accepts a
form without a terminal. The adapter runs the command in a pty and types the
answers when the prompts appear, with the driver of the e2e suites
(`test/e2e/lib/run-in-terminal.py`, needs Python 3 and does not run on Windows).
URL mode has no scenario upstream; `test/e2e/suites/sessions/elicitation*.test.sh`
covers it in both eras.

Completions (`completion/complete`, the `completion-complete` command) have no
client-side scenario upstream: the suite's `completion-complete` scenario
exercises servers, not clients. The e2e suites cover the client against both
test servers instead.

The `io.modelcontextprotocol/skills` extension has no client scenario upstream
yet. It is exercised by `test/e2e/suites/basic/skills.test.sh` (against the
2026-07-28 test server) in the meantime; wire up a scenario here as soon as one
appears in `list --client`.

The same goes for the `io.modelcontextprotocol/tasks` extension (MCP 2026-07-28):
no client scenario upstream yet. `test/e2e/suites/sessions/tasks-extension.test.sh`
covers it against the 2026-07-28 test server (server-directed task creation, the
`tasks/get` poll loop and its inlined result, the `Mcp-Name` routing header,
cooperative cancellation, `input_required`), and `sessions/async-tasks.test.sh`
runs the shared command surface in both eras. The `tools_call` scenario's
`--task` refusal above stays a 2025-11-25 check: the conformance server neither
advertises the `tasks` capability nor declares the extension.

Note that most of the framework's client scenarios speak protocol `2025-11-25`, so
these runs exercise mcpc's legacy fallback path rather than the `2026-07-28` era it
negotiates by default. `sep-2322-client-request-state` is the exception.

## Proxy server conformance

Run the first server-side scenario from #334 against a real `mcpc connect --proxy` chain:

```bash
pnpm run build
node test/conformance/server.mjs
```

The runner starts the existing local e2e server, connects an isolated named session, and binds its proxy to `127.0.0.1`. The reference `dns-rebinding-protection` scenario checks rejection of invalid Host/Origin headers and acceptance of valid localhost requests. Readiness and commands are bounded; session and server cleanup run on success, failure and interruption. No remote MCP service or credentials are required.

The server lane runs by default in the reusable conformance workflow, so it also gates releases. It passes `--spec-version 2025-11-25`, the only revision the proxy serves; without it the suite tests the latest one. Remaining server scenarios need fixtures and are not covered yet.
