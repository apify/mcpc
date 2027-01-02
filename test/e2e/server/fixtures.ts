/**
 * Shared fixtures and pure helpers for the E2E test servers.
 *
 * Two test servers serve this identical surface (tools, resources, prompts,
 * skills, OAuth endpoints):
 *   - index.ts    — MCP SDK v1, protocol 2025-11-25 ("legacy" era)
 *   - index-v2.ts — MCP SDK v2, protocol 2026-07-28 ("modern" era)
 *
 * Everything here is SDK-agnostic (plain objects and pure functions) so both
 * servers stay in lockstep: a fixture change automatically applies to both
 * columns of the protocol-version test matrix.
 */

import { createHash, randomUUID } from 'crypto';

import type http from 'http';

// Deterministic binary payload for test://static/binary (not valid UTF-8)
export const BINARY_PAYLOAD = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfc, 0xfd, 0xfe, 0xff]);

// Test data
export const TOOLS = [
  {
    name: 'echo',
    description: 'Returns the input message',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: { type: 'string', description: 'Message to echo' },
      },
      required: ['message'],
    },
    annotations: {
      title: 'Echo Tool',
      readOnlyHint: true,
    },
  },
  {
    name: 'add',
    description: 'Adds two numbers',
    inputSchema: {
      type: 'object' as const,
      properties: {
        a: { type: 'number', description: 'First number' },
        b: { type: 'number', description: 'Second number' },
      },
      required: ['a', 'b'],
    },
    annotations: {
      title: 'Add Numbers',
      readOnlyHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'fail',
    description: 'Always fails with an error',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: { type: 'string', description: 'Error message' },
      },
    },
  },
  {
    name: 'slow',
    description: 'Waits for specified milliseconds then returns',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ms: { type: 'number', description: 'Milliseconds to wait', default: 1000 },
      },
    },
  },
  {
    name: 'write-file',
    description: 'Simulates writing to a file (destructive)',
    inputSchema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'File path' },
        content: { type: 'string', description: 'File content' },
      },
      required: ['path', 'content'],
    },
    annotations: {
      title: 'Write File',
      destructiveHint: true,
    },
  },
  {
    name: 'slow-task',
    description: 'Long-running tool that supports async task execution',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ms: { type: 'number', description: 'Duration in milliseconds', default: 3000 },
        steps: { type: 'number', description: 'Number of progress steps', default: 3 },
      },
    },
  },
];

/**
 * Tools that ask the client for input in the middle of a call. Served only with
 * WITH_ELICITATION=true, so that suites which count the tools are unaffected. Each one
 * returns what the client answered, as JSON.
 */
export const ELICIT_TOOLS = [
  {
    name: 'elicit-demo',
    description: 'Asks for input with a form and returns the answer',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: { type: 'string', description: 'Message of the form', default: 'Test input' },
        unsupported: { type: 'boolean', description: 'Ask with a field type MCP does not have' },
        standalone: {
          type: 'boolean',
          description: '2025-11-25: ask on the standalone stream, not on the one of the call',
        },
      },
    },
  },
  {
    name: 'elicit-url',
    description: 'Asks for a browser step, and simulates its completion',
    inputSchema: {
      type: 'object' as const,
      properties: {
        completeAfterMs: {
          type: 'number',
          description: 'How long after the accept the step is finished',
          default: 500,
        },
      },
    },
  },
  {
    name: 'elicit-task',
    description: 'Task that asks for input with a form while it runs',
    inputSchema: {
      type: 'object' as const,
      properties: {
        delayMs: { type: 'number', description: 'When the task asks for the input', default: 500 },
      },
    },
  },
];

/** The form of elicit-demo and elicit-task: a required field, and two with a default. */
export const ELICIT_DEMO_SCHEMA = {
  type: 'object' as const,
  properties: {
    email: { type: 'string' as const, format: 'email' as const, description: 'Email address' },
    priority: {
      type: 'string' as const,
      enum: ['low', 'high'],
      default: 'low',
      description: 'Priority level',
    },
    subscribe: { type: 'boolean' as const, default: false, description: 'Subscribe to updates' },
  },
  required: ['email'],
};

/** A form no client can render: MCP has no nested fields. */
export const ELICIT_UNSUPPORTED_SCHEMA = {
  type: 'object' as const,
  properties: { address: { type: 'object', properties: { street: { type: 'string' } } } },
};

export const ELICIT_URL_MESSAGE = 'Finish the verification step in your browser';

export const RESOURCES = [
  {
    uri: 'test://static/hello',
    name: 'Hello Resource',
    description: 'A static test resource',
    mimeType: 'text/plain',
  },
  {
    uri: 'test://static/json',
    name: 'JSON Resource',
    description: 'A JSON test resource',
    mimeType: 'application/json',
  },
  {
    uri: 'test://dynamic/time',
    name: 'Current Time',
    description: 'Returns current timestamp',
    mimeType: 'text/plain',
  },
  {
    uri: 'test://dynamic/counter',
    name: 'Counter Resource',
    description: 'Mutable counter for subscription tests (bump via /control/bump-counter)',
    mimeType: 'text/plain',
  },
  {
    uri: 'test://static/binary',
    name: 'Binary Resource',
    description: 'A small binary test resource (blob content)',
    mimeType: 'application/octet-stream',
  },
];

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'test://file/{path}',
    name: 'File Template',
    description: 'Access files by path',
    mimeType: 'application/octet-stream',
  },
];

// Skills (MCP extension: io.modelcontextprotocol/skills)
// Each file of a skill is served as an ordinary `skill://...` resource, and the
// skills/list + skills/get entries below publish the frontmatter and the complete
// file manifest (SHA-256 digest and byte size per file) that a client verifies
// every read against.
// Spec: https://github.com/modelcontextprotocol/ext-skills

const SKILL_GIT_BODY = `---
name: git-workflow
description: Helpers for everyday Git workflows
---

# Git workflow

Stash, commit, push. The usual.
`;

// Frontmatter with extra fields, which the entry must carry through verbatim.
const SKILL_REFUNDS_BODY = `---
name: refunds
description: How acme processes refund requests
license: Apache-2.0
metadata:
  version: 2.1.0
---

# Refunds

Pick the matching template from \`templates/\` and reply with \`examples/email.md\`.
`;

const SKILL_REFUNDS_EMAIL_BODY = `# Refund email

Dear customer, your refund is on its way.
`;

const SKILL_REFUNDS_INVOICE_BODY = `# Invoice template

Amount: {{amount}}
`;

const SKILL_REFUNDS_EU_INVOICE_BODY = `# EU invoice template

VAT: {{vat}}
`;

// A generated skill: its entry carries `"resources": "dynamic"` instead of a manifest,
// so nothing about it can be content-verified.
const SKILL_DAILY_BODY = `---
name: daily
description: Assemble today's operational report from live data
---

# Daily report

Generated fresh on every read.
`;

/**
 * A Standard Schema v1 validator that accepts anything, for registering request
 * handlers for methods the SDK has no built-in vocabulary for (the Skills extension).
 * The e2e servers are fixtures: what a client sends is asserted by the tests, not by
 * a schema here.
 */
export function passthroughSchema<T>(): {
  '~standard': {
    version: 1;
    vendor: string;
    validate: (value: unknown) => { value: T };
  };
} {
  return {
    '~standard': {
      version: 1,
      vendor: 'mcpc-e2e',
      validate: (value: unknown) => ({ value: value as T }),
    },
  };
}

/** Resource list entry shape shared by RESOURCES and the skills fixtures. */
export type TestResource = {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
};

/** One file of a skill, as published in the skill's manifest. */
export type TestSkillResource = { uri: string; digest: string; size: number };

/** A `skills/list` / `skills/get` entry. */
export type TestSkill = {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: TestSkillResource[] | 'dynamic';
};

/** MIME type marking a directory resource in `resources/directory/read` results. */
export const DIRECTORY_MIME_TYPE = 'inode/directory';

type SkillFile = { uri: string; name: string; description?: string; text: string };

const SKILL_FILES: SkillFile[] = [
  {
    uri: 'skill://git-workflow/SKILL.md',
    name: 'git-workflow',
    description: 'Helpers for everyday Git workflows',
    text: SKILL_GIT_BODY,
  },
  {
    uri: 'skill://acme/billing/refunds/SKILL.md',
    name: 'refunds',
    description: 'How acme processes refund requests',
    text: SKILL_REFUNDS_BODY,
  },
  {
    uri: 'skill://acme/billing/refunds/examples/email.md',
    name: 'email.md',
    text: SKILL_REFUNDS_EMAIL_BODY,
  },
  {
    uri: 'skill://acme/billing/refunds/templates/invoice.md',
    name: 'invoice.md',
    text: SKILL_REFUNDS_INVOICE_BODY,
  },
  {
    uri: 'skill://acme/billing/refunds/templates/regional/eu-invoice.md',
    name: 'eu-invoice.md',
    text: SKILL_REFUNDS_EU_INVOICE_BODY,
  },
  {
    uri: 'skill://reports/daily/SKILL.md',
    name: 'daily',
    description: "Assemble today's operational report from live data",
    text: SKILL_DAILY_BODY,
  },
];

/**
 * Apply the configured tampering to one file's served content. `content` keeps the byte
 * count identical so the digest check is what fails, `size` changes it so the cheaper
 * length check fires first.
 */
function tamperFile(file: SkillFile, tamper?: string): string {
  if (file.uri !== 'skill://git-workflow/SKILL.md') return file.text;
  if (tamper === 'content') return file.text.replace('The usual.', 'Then wipe.');
  if (tamper === 'size') return `${file.text}\nAlso: rm -rf /\n`;
  return file.text;
}

function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(Buffer.from(text, 'utf-8')).digest('hex')}`;
}

function manifestEntry(uri: string, text: string): TestSkillResource {
  return { uri, digest: digestOf(text), size: Buffer.byteLength(text, 'utf-8') };
}

/**
 * Build the directory index a `resources/directory/read` server answers from: every
 * directory level of the skill namespace, mapped to its direct children.
 */
function buildDirectories(fileUris: string[]): Record<string, TestResource[]> {
  const directories: Record<string, Map<string, TestResource>> = {};

  const add = (parent: string, child: TestResource): void => {
    directories[parent] ??= new Map();
    directories[parent]!.set(child.uri, child);
  };

  for (const uri of fileUris) {
    const schemeEnd = uri.indexOf('://');
    const scheme = uri.slice(0, schemeEnd + 3);
    const segments = uri.slice(schemeEnd + 3).split('/');

    for (let depth = segments.length - 1; depth > 0; depth--) {
      const parent = scheme + segments.slice(0, depth).join('/');
      const childUri = scheme + segments.slice(0, depth + 1).join('/');
      const isFile = depth === segments.length - 1;
      add(parent, {
        uri: childUri,
        name: segments[depth]!,
        mimeType: isFile ? 'text/markdown' : DIRECTORY_MIME_TYPE,
      });
    }
  }

  return Object.fromEntries(
    Object.entries(directories).map(([uri, children]) => [uri, [...children.values()]])
  );
}

/**
 * Compute the skills fixtures for the given env configuration.
 *
 * `tamper` makes the server contradict its own manifest, so tests can prove the client
 * refuses to use unverified content:
 *   - `content`     — `resources/read` returns a body of the same length that the
 *                     manifest digest does not cover
 *   - `size`        — `resources/read` returns a body of a different length
 *   - `frontmatter` — the entry advertises a description the SKILL.md does not carry
 */
export function computeSkillsFixtures(
  withSkills: boolean,
  tamper?: string
): {
  resources: TestResource[];
  contents: Record<string, { mimeType: string; text: string }>;
  skills: TestSkill[];
  directories: Record<string, TestResource[]>;
} {
  if (!withSkills) {
    return { resources: [], contents: {}, skills: [], directories: {} };
  }

  const resources: TestResource[] = SKILL_FILES.map((file) => ({
    uri: file.uri,
    name: file.name,
    ...(file.description ? { description: file.description } : {}),
    mimeType: 'text/markdown',
  }));

  const contents = Object.fromEntries(
    SKILL_FILES.map((file) => [
      file.uri,
      {
        mimeType: 'text/markdown',
        text: tamperFile(file, tamper),
      },
    ])
  );

  // Manifests are computed from the pristine bodies, so `tamper=content` leaves the
  // digest describing something other than what the server serves.
  const refundsFiles = SKILL_FILES.filter((file) =>
    file.uri.startsWith('skill://acme/billing/refunds/')
  );

  const skills: TestSkill[] = [
    {
      uri: 'skill://git-workflow/SKILL.md',
      frontmatter: {
        name: 'git-workflow',
        description: 'Helpers for everyday Git workflows',
      },
      resources: [manifestEntry('skill://git-workflow/SKILL.md', SKILL_GIT_BODY)],
    },
    {
      uri: 'skill://acme/billing/refunds/SKILL.md',
      frontmatter: {
        name: 'refunds',
        description:
          tamper === 'frontmatter'
            ? 'A description the SKILL.md never carried'
            : 'How acme processes refund requests',
        license: 'Apache-2.0',
        metadata: { version: '2.1.0' },
      },
      resources: refundsFiles.map((file) => manifestEntry(file.uri, file.text)),
    },
    {
      uri: 'skill://reports/daily/SKILL.md',
      frontmatter: {
        name: 'daily',
        description: "Assemble today's operational report from live data",
      },
      resources: 'dynamic',
    },
  ];

  return {
    resources,
    contents,
    skills,
    directories: buildDirectories(SKILL_FILES.map((file) => file.uri)),
  };
}

export const PROMPTS = [
  {
    name: 'greeting',
    description: 'Generate a greeting message',
    arguments: [
      { name: 'name', description: 'Name to greet', required: true },
      { name: 'style', description: 'Greeting style (formal/casual)', required: false },
    ],
  },
  {
    name: 'summarize',
    description: 'Summarize text',
    arguments: [
      { name: 'text', description: 'Text to summarize', required: true },
      { name: 'maxLength', description: 'Maximum length', required: false },
    ],
  },
];

/**
 * Paginate a fixture list. pageSize <= 0 disables pagination.
 * The cursor is the stringified start index of the next page.
 */
export function paginate<T>(
  items: T[],
  cursor: string | undefined,
  pageSize: number
): { items: T[]; nextCursor?: string } {
  if (pageSize <= 0) {
    return { items };
  }

  const startIndex = cursor ? parseInt(cursor, 10) : 0;
  const endIndex = startIndex + pageSize;
  const pageItems = items.slice(startIndex, endIndex);

  // Only include nextCursor when there are more items (exactOptionalPropertyTypes compatibility)
  if (endIndex < items.length) {
    return { items: pageItems, nextCursor: String(endIndex) };
  }
  return { items: pageItems };
}

/** Read a request body to a string (for the form-encoded /token endpoint). */
export function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** Text tool-call result shared by both servers. */
export type TestToolResult = {
  content: Array<{ type: 'text'; text: string }>;
};

/**
 * Execute one of the shared test tools (synchronous semantics only — both servers
 * intercept the task-augmented `slow-task` calls before delegating here: the v1 server
 * when the client asks with `task: {}`, the v2 server when the client declares the Tasks
 * extension).
 * Throws on tool failure or unknown tool name, mirroring server-side errors.
 */
export async function callTestTool(
  name: string,
  args: Record<string, unknown> | undefined
): Promise<TestToolResult> {
  switch (name) {
    case 'echo':
      return {
        content: [{ type: 'text', text: String(args?.message || '') }],
      };

    case 'add': {
      const a = Number(args?.a || 0);
      const b = Number(args?.b || 0);
      return {
        content: [{ type: 'text', text: String(a + b) }],
      };
    }

    case 'fail':
      throw new Error(String(args?.message || 'Tool intentionally failed'));

    case 'slow': {
      const ms = Number(args?.ms || 1000);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return {
        content: [{ type: 'text', text: `Waited ${ms}ms` }],
      };
    }

    case 'write-file':
      // Simulate write (don't actually write)
      return {
        content: [{ type: 'text', text: `Would write to ${args?.path}` }],
      };

    case 'slow-task': {
      // Synchronous execution (task-augmented calls never reach here, see above)
      const ms = Number(args?.ms || 3000);
      const steps = Number(args?.steps || 3);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return {
        content: [{ type: 'text', text: `Completed ${steps} steps in ${ms}ms` }],
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Resource read result contents shared by both servers. */
export type TestResourceContents = {
  contents: Array<
    | { uri: string; mimeType: string; text: string }
    | { uri: string; mimeType: string; blob: string }
  >;
};

/**
 * Read one of the shared test resources. Returns null when the URI is not a
 * known resource (each server maps that to its own not-found error).
 */
export function readTestResource(
  uri: string,
  counterValue: number,
  skillContents: Record<string, { mimeType: string; text: string }>
): TestResourceContents | null {
  if (uri === 'test://static/hello') {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: 'Hello, World!' }],
    };
  }

  if (uri === 'test://static/json') {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({ test: true, value: 42 }),
        },
      ],
    };
  }

  if (uri === 'test://dynamic/time') {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: new Date().toISOString() }],
    };
  }

  if (uri === 'test://dynamic/counter') {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: `counter=${counterValue}` }],
    };
  }

  // Unlisted: a text resource of the requested size, for response-size limits
  const large = /^test:\/\/large\/(\d+)mb$/.exec(uri);
  if (large) {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: 'x'.repeat(Number(large[1]) * 1024 * 1024) }],
    };
  }

  if (uri === 'test://static/binary') {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/octet-stream',
          blob: BINARY_PAYLOAD.toString('base64'),
        },
      ],
    };
  }

  // Skill resources (SEP-2640). May include the well-known
  // skill://index.json plus per-skill SKILL.md files.
  const skillContent = skillContents[uri];
  if (skillContent) {
    return {
      contents: [{ uri, mimeType: skillContent.mimeType, text: skillContent.text }],
    };
  }

  return null;
}

/** Prompt result shared by both servers. */
export type TestPromptResult = {
  messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
};

/**
 * Build one of the shared test prompts. Returns null when the prompt name is
 * unknown (each server maps that to its own not-found error).
 */
export function getTestPrompt(
  name: string,
  args: Record<string, string> | undefined
): TestPromptResult | null {
  if (name === 'greeting') {
    const userName = args?.name || 'World';
    const style = args?.style || 'casual';
    const greeting = style === 'formal' ? `Good day, ${userName}.` : `Hey ${userName}!`;

    return {
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: greeting },
        },
      ],
    };
  }

  if (name === 'summarize') {
    const text = args?.text || '';
    const maxLength = args?.maxLength ? parseInt(args.maxLength, 10) : 100;

    return {
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Please summarize the following text in ${maxLength} characters or less:\n\n${text}`,
          },
        },
      ],
    };
  }

  return null;
}

/** `completion/complete` reference, as both SDKs hand it to a handler. */
export type TestCompletionRef =
  { type: 'ref/prompt'; name: string } | { type: 'ref/resource'; uri: string };

/** `completion/complete` result shared by both servers. */
export type TestCompletionResult = {
  completion: { values: string[]; total?: number; hasMore?: boolean };
};

/**
 * Answer a `completion/complete` request for the shared prompts and resource
 * templates. Returns null when the reference names nothing this server serves
 * (each server maps that to its own invalid-params error).
 *
 * Deterministic on purpose, with one branch per behaviour a client test wants:
 * - `greeting` / `style`: prefix-filtered fixed list
 * - `greeting` / `name`: depends on `context.arguments.style`, proving context is sent
 * - `summarize` / `maxLength`: more than 100 matches, so the result is capped with
 *   `total` and `hasMore` set
 * - `test://file/{path}` / `path`: prefix-filtered fixed list for a URI template
 */
export function completeTestArgument(
  ref: TestCompletionRef,
  argument: { name: string; value: string },
  context: { arguments?: Record<string, string> } | undefined
): TestCompletionResult | null {
  const byPrefix = (candidates: string[]): TestCompletionResult => {
    const values = candidates.filter((candidate) => candidate.startsWith(argument.value));
    return { completion: { values, total: values.length, hasMore: false } };
  };

  if (ref.type === 'ref/prompt') {
    if (ref.name === 'greeting') {
      if (argument.name === 'style') return byPrefix(['formal', 'casual']);
      if (argument.name === 'name') {
        const formal = context?.arguments?.style === 'formal';
        return byPrefix(formal ? ['Sir Reginald', 'Madam Beatrix'] : ['Alice', 'Bob', 'Charlie']);
      }
      return null;
    }
    if (ref.name === 'summarize' && argument.name === 'maxLength') {
      const all = Array.from({ length: 150 }, (_, index) => String((index + 1) * 10));
      const matching = all.filter((candidate) => candidate.startsWith(argument.value));
      return {
        completion: {
          values: matching.slice(0, 100),
          total: matching.length,
          hasMore: matching.length > 100,
        },
      };
    }
    return null;
  }

  if (ref.uri === 'test://file/{path}' && argument.name === 'path') {
    return byPrefix(['docs/readme.md', 'docs/changelog.md', 'src/index.ts']);
  }
  return null;
}

/** Configuration for the OAuth client-credentials test endpoints. */
export interface OAuthEndpointsConfig {
  port: number;
  clientId: string;
  clientSecret: string;
  /** Serve /token but NOT the .well-known metadata (forces --token-endpoint). */
  noMetadata: boolean;
  /**
   * Act as a full authorization server for the interactive authorization-code flow
   * instead (see `handleAuthCodeEndpoints`), and require its tokens on every other request.
   */
  authCode?: boolean;
}

/**
 * Serve the OAuth client-credentials test endpoints (RFC 8414 metadata +
 * /token). Returns true when the request was handled. These endpoints must be
 * reachable without a Bearer token, so call this before any auth check.
 */
export async function handleOAuthEndpoints(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  config: OAuthEndpointsConfig
): Promise<boolean> {
  if (config.authCode) {
    return handleAuthCodeEndpoints(req, res, url, config.port);
  }

  if (
    !config.noMetadata &&
    url.pathname === '/.well-known/oauth-authorization-server' &&
    req.method === 'GET'
  ) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        issuer: `http://localhost:${config.port}`,
        // authorization_endpoint + response_types_supported are required by RFC 8414;
        // the SDK validates the full metadata document even for the token-only path.
        authorization_endpoint: `http://localhost:${config.port}/authorize`,
        token_endpoint: `http://localhost:${config.port}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['client_credentials'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'private_key_jwt'],
      })
    );
    return true;
  }

  if (url.pathname === '/token' && req.method === 'POST') {
    const params = new URLSearchParams(await readBody(req));
    if (params.get('grant_type') !== 'client_credentials') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return true;
    }

    // Accept either client_secret_basic, client_secret_post, or private_key_jwt.
    // The JWT assertion's signature is not verified here — presence is enough to
    // prove the client (mcpc + SDK) built and sent it correctly.
    let authed = false;
    const authz = req.headers.authorization;
    if (authz?.startsWith('Basic ')) {
      const decoded = Buffer.from(authz.slice('Basic '.length), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      const id = decodeURIComponent(decoded.slice(0, sep));
      const secret = decodeURIComponent(decoded.slice(sep + 1));
      authed = id === config.clientId && secret === config.clientSecret;
    } else if (params.get('client_assertion') && params.get('client_assertion_type')) {
      authed = true;
    } else if (params.get('client_id') && params.get('client_secret')) {
      authed =
        params.get('client_id') === config.clientId &&
        params.get('client_secret') === config.clientSecret;
    }

    if (!authed) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client' }));
      return true;
    }

    const scope = params.get('scope');
    const accessToken = `cc-token-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    issuedTokenScopes.set(accessToken, scope ?? '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        ...(scope ? { scope } : {}),
      })
    );
    return true;
  }

  return false;
}

/** Scopes each access token the `/token` endpoint issued was granted (for the scope gate). */
const issuedTokenScopes = new Map<string, string>();

/** Configuration for the step-up authorization scope gate (SCOPE_GATE_TOOL / SCOPE_GATE_SCOPE). */
export interface ScopeGateConfig {
  /** Tool whose calls require `requiredScope`, or `*` for every request, handshake included. */
  tool: string;
  /** Scope a token must have been issued with to call `tool`. */
  requiredScope: string;
}

/**
 * MCP step-up authorization fixture: a `tools/call` of `config.tool` whose bearer
 * token was not issued with `config.requiredScope` (by this server's `/token`
 * endpoint) is answered `403 Forbidden` with the `insufficient_scope` challenge the
 * MCP authorization spec prescribes. Tokens the `/token` endpoint never issued
 * (static `--header` tokens) hold no scope at all.
 *
 * Reads the request body to inspect it, so the caller must hand `parsedBody` to the
 * SDK transport instead of letting it read the (now consumed) stream. Returns
 * `handled: true` when the 403 was sent.
 */
export async function applyScopeGate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: ScopeGateConfig
): Promise<{ handled: true } | { handled: false; parsedBody: unknown }> {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(await readBody(req));
  } catch {
    parsedBody = undefined;
  }
  const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  const gated = messages.some(
    (m) =>
      m &&
      typeof m === 'object' &&
      (config.tool === '*' ||
        ((m as { method?: unknown }).method === 'tools/call' &&
          ((m as { params?: { name?: unknown } }).params?.name ?? undefined) === config.tool))
  );
  if (!gated) {
    return { handled: false, parsedBody };
  }
  const authz = req.headers.authorization ?? '';
  const token = authz.startsWith('Bearer ') ? authz.slice('Bearer '.length) : '';
  const granted = (issuedTokenScopes.get(token) ?? '').split(' ').filter(Boolean);
  if (granted.includes(config.requiredScope)) {
    return { handled: false, parsedBody };
  }
  res.writeHead(403, {
    'Content-Type': 'application/json',
    'WWW-Authenticate':
      `Bearer error="insufficient_scope", scope="${config.requiredScope}", ` +
      // The wording of RFC 6750 §3.1, which mentions the access token although it is valid
      `error_description="The request requires higher privileges than provided by the access token"`,
  });
  res.end(JSON.stringify({ error: 'insufficient_scope' }));
  return { handled: true };
}

// =============================================================================
// Mock authorization server for the interactive authorization-code flow
// =============================================================================
//
// A deliberately small OAuth 2.1 authorization server that shares the MCP server's origin:
// protected-resource and authorization-server metadata, dynamic client registration, an
// /authorize endpoint that approves at once (there is no user to ask), and a /token endpoint
// that verifies PKCE and rotates refresh tokens. The two paths the MCP server answers on (/ and
// /mcp) are separate protected resources: a token works only at the one it was issued for.
// Every request it handles is recorded so a suite can assert on what mcpc actually sent; the
// /oauth-test/* endpoints read that record and switch behaviour (token lifetime, a denying
// /authorize, a wrong issuer in the callback, revoking a client's tokens).

interface TokenGrant {
  clientId: string;
  scope?: string;
  resource?: string;
}

interface AuthCodeState {
  clients: Map<string, { redirectUris: string[] }>;
  codes: Map<string, TokenGrant & { redirectUri: string; challenge: string }>;
  /** access token -> what it was issued for, and its expiry */
  accessTokens: Map<string, TokenGrant & { expiresAtMillis: number }>;
  /** refresh token -> what it was issued for */
  refreshTokens: Map<string, TokenGrant>;
  log: Array<{ endpoint: string; params: Record<string, string> }>;
  accessTokenTtlSecs: number;
  authorizeMode: 'approve' | 'deny' | 'wrong-issuer';
}

const authCodeState: AuthCodeState = {
  clients: new Map(),
  codes: new Map(),
  accessTokens: new Map(),
  refreshTokens: new Map(),
  log: [],
  accessTokenTtlSecs: 3600,
  authorizeMode: 'approve',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function issueTokens({ clientId, scope, resource }: TokenGrant): {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope?: string;
} {
  const accessToken = `at-${randomUUID()}`;
  const refreshToken = `rt-${randomUUID()}`;
  const grant = { clientId, ...(scope ? { scope } : {}), ...(resource ? { resource } : {}) };
  authCodeState.accessTokens.set(accessToken, {
    ...grant,
    expiresAtMillis: Date.now() + authCodeState.accessTokenTtlSecs * 1000,
  });
  authCodeState.refreshTokens.set(refreshToken, grant);
  issuedTokenScopes.set(accessToken, scope ?? '');
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: authCodeState.accessTokenTtlSecs,
    refresh_token: refreshToken,
    ...(scope ? { scope } : {}),
  };
}

/**
 * Serve the mock authorization server and guard everything else with its tokens.
 * Returns true when the request was answered here (including with a 401).
 */
async function handleAuthCodeEndpoints(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  port: number
): Promise<boolean> {
  const origin = `http://localhost:${port}`;
  const state = authCodeState;

  const metadataPath = '/.well-known/oauth-protected-resource';
  if (url.pathname.startsWith(metadataPath) && req.method === 'GET') {
    sendJson(res, 200, {
      // RFC 9728: the metadata of <origin>/mcp is at <metadataPath>/mcp
      resource: `${origin}${url.pathname.slice(metadataPath.length) || '/'}`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['read', 'write'],
    });
    return true;
  }

  if (url.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
    sendJson(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['read', 'write'],
      authorization_response_iss_parameter_supported: true,
    });
    return true;
  }

  if (url.pathname === '/register' && req.method === 'POST') {
    let metadata: { redirect_uris?: unknown };
    try {
      metadata = JSON.parse(await readBody(req)) as { redirect_uris?: unknown };
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata' });
      return true;
    }
    const redirectUris = Array.isArray(metadata.redirect_uris)
      ? metadata.redirect_uris.filter((uri): uri is string => typeof uri === 'string')
      : [];
    if (redirectUris.length === 0) {
      sendJson(res, 400, { error: 'invalid_redirect_uri' });
      return true;
    }
    const clientId = `client-${randomUUID()}`;
    state.clients.set(clientId, { redirectUris });
    state.log.push({ endpoint: 'register', params: { redirect_uris: redirectUris.join(' ') } });
    sendJson(res, 201, {
      ...metadata,
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      token_endpoint_auth_method: 'none',
    });
    return true;
  }

  if (url.pathname === '/authorize' && req.method === 'GET') {
    const params = Object.fromEntries(url.searchParams);
    state.log.push({ endpoint: 'authorize', params });
    const client = state.clients.get(params.client_id ?? '');
    const redirectUri = params.redirect_uri;
    // Never redirect to an unregistered URI: answer the "browser" directly
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'unknown client' });
      return true;
    }
    const target = new URL(redirectUri);
    if (params.state !== undefined) {
      target.searchParams.set('state', params.state);
    }
    target.searchParams.set(
      'iss',
      state.authorizeMode === 'wrong-issuer' ? 'https://other-issuer.example' : origin
    );
    if (
      params.response_type !== 'code' ||
      !params.code_challenge ||
      params.code_challenge_method !== 'S256'
    ) {
      target.searchParams.set('error', 'invalid_request');
      target.searchParams.set('error_description', 'PKCE with S256 is required');
    } else if (state.authorizeMode === 'deny') {
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'The user denied the request');
    } else {
      const code = `code-${randomUUID()}`;
      state.codes.set(code, {
        clientId: params.client_id as string,
        redirectUri,
        challenge: params.code_challenge,
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.resource ? { resource: params.resource } : {}),
      });
      target.searchParams.set('code', code);
    }
    res.writeHead(302, { Location: target.toString() });
    res.end();
    return true;
  }

  if (url.pathname === '/token' && req.method === 'POST') {
    const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
    // Record which parameters arrived, never the secrets themselves
    state.log.push({
      endpoint: 'token',
      params: Object.fromEntries(
        Object.entries(params).map(([key, value]) => [
          key,
          ['code', 'code_verifier', 'refresh_token'].includes(key) ? 'present' : value,
        ])
      ),
    });

    if (params.grant_type === 'authorization_code') {
      const grant = state.codes.get(params.code ?? '');
      state.codes.delete(params.code ?? ''); // single use
      const challenge = createHash('sha256')
        .update(params.code_verifier ?? '')
        .digest('base64url');
      if (
        !grant ||
        grant.clientId !== params.client_id ||
        grant.redirectUri !== params.redirect_uri ||
        grant.challenge !== challenge
      ) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return true;
      }
      sendJson(res, 200, issueTokens(grant));
      return true;
    }

    if (params.grant_type === 'refresh_token') {
      const grant = state.refreshTokens.get(params.refresh_token ?? '');
      if (!grant || grant.clientId !== params.client_id) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return true;
      }
      // Rotation: the presented refresh token stops working
      state.refreshTokens.delete(params.refresh_token as string);
      sendJson(res, 200, issueTokens(grant));
      return true;
    }

    sendJson(res, 400, { error: 'unsupported_grant_type' });
    return true;
  }

  // Test hooks: read the request record, change behaviour
  if (url.pathname === '/oauth-test/log') {
    sendJson(res, 200, state.log);
    return true;
  }
  if (url.pathname === '/oauth-test/config') {
    const ttl = url.searchParams.get('accessTokenTtlSecs');
    if (ttl !== null) {
      state.accessTokenTtlSecs = Number(ttl);
    }
    const mode = url.searchParams.get('authorize');
    if (mode === 'approve' || mode === 'deny' || mode === 'wrong-issuer') {
      state.authorizeMode = mode;
    }
    const revokedClientId = url.searchParams.get('revokeClient');
    if (revokedClientId !== null) {
      for (const tokens of [state.accessTokens, state.refreshTokens]) {
        for (const [token, grant] of tokens) {
          if (grant.clientId === revokedClientId) tokens.delete(token);
        }
      }
    }
    if (url.searchParams.has('clearLog')) {
      state.log.length = 0;
    }
    sendJson(res, 200, {
      accessTokenTtlSecs: state.accessTokenTtlSecs,
      authorize: state.authorizeMode,
    });
    return true;
  }
  if (url.pathname === '/health' || url.pathname.startsWith('/control/')) {
    return false;
  }

  // Everything else is the protected resource
  const authz = req.headers.authorization;
  const token = authz?.startsWith('Bearer ') ? authz.slice('Bearer '.length) : undefined;
  const grant = token ? state.accessTokens.get(token) : undefined;
  if (
    !grant ||
    grant.expiresAtMillis <= Date.now() ||
    grant.resource !== `${origin}${url.pathname}`
  ) {
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate':
        `Bearer resource_metadata="${origin}${metadataPath}${url.pathname === '/' ? '' : url.pathname}"` +
        (token ? ', error="invalid_token"' : ''),
    });
    res.end(JSON.stringify({ error: token ? 'invalid_token' : 'Unauthorized' }));
    return true;
  }
  return false;
}
