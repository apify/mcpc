/**
 * Unit tests for the rules of elicitation: which forms can be asked, what is a valid answer,
 * and what server text may reach the terminal.
 */

import {
  MAX_ELICIT_FIELDS,
  classifyField,
  describeField,
  elicitationErrorHint,
  getEnumOptions,
  getFieldDefault,
  getSchemaIssues,
  parseFieldInput,
  sanitizeForTerminal,
  toSafeHttpUrl,
  validateElicitationContent,
  validateFieldValue,
} from '../../../src/lib/elicitation.js';
import type { ElicitRequestedSchema, PrimitiveSchemaDefinition } from '../../../src/lib/types.js';

/** Servers may send anything, so the tests do too. */
const field = (def: unknown): PrimitiveSchemaDefinition => def as PrimitiveSchemaDefinition;
const form = (schema: unknown): ElicitRequestedSchema => schema as ElicitRequestedSchema;

const COLORS = ['red', 'green'];
const TITLED = [
  { const: 'r', title: 'Red' },
  { const: 'g', title: 'Green' },
];

describe('classifyField', () => {
  it.each([
    [{ type: 'string' }, 'string'],
    [{ type: 'string', format: 'email' }, 'string'],
    [{ type: 'number' }, 'number'],
    [{ type: 'integer' }, 'integer'],
    [{ type: 'boolean' }, 'boolean'],
    [{ type: 'string', enum: COLORS }, 'enum'],
    [{ type: 'string', enum: COLORS, enumNames: ['Red', 'Green'] }, 'enum'],
    [{ type: 'string', oneOf: TITLED }, 'enum'],
    [{ type: 'array', items: { type: 'string', enum: COLORS } }, 'multiselect'],
    [{ type: 'array', items: { anyOf: TITLED } }, 'multiselect'],
    [{ type: 'array', items: { type: 'string' } }, 'unknown'],
    [{ type: 'array' }, 'unknown'],
    [{ type: 'object', properties: {} }, 'unknown'],
    [{ type: ['string', 'null'] }, 'unknown'],
    [{}, 'unknown'],
    [null, 'unknown'],
    ['string', 'unknown'],
  ])('%j is %s', (def, kind) => {
    expect(classifyField(field(def))).toBe(kind);
  });
});

describe('getEnumOptions', () => {
  it.each([
    [{ type: 'string', enum: COLORS }, [{ value: 'red' }, { value: 'green' }]],
    [
      { type: 'string', enum: COLORS, enumNames: ['Red'] },
      [{ value: 'red', label: 'Red' }, { value: 'green' }],
    ],
    [
      { type: 'string', oneOf: TITLED },
      [
        { value: 'r', label: 'Red' },
        { value: 'g', label: 'Green' },
      ],
    ],
    [
      { type: 'array', items: { anyOf: TITLED } },
      [
        { value: 'r', label: 'Red' },
        { value: 'g', label: 'Green' },
      ],
    ],
    [{ type: 'string', oneOf: [{ const: 1 }] }, null],
    [{ type: 'string' }, null],
  ])('%j', (def, options) => {
    expect(getEnumOptions(field(def))).toEqual(options);
  });
});

describe('getFieldDefault', () => {
  it.each([
    [{ type: 'string', default: 'a' }, 'a'],
    [{ type: 'number', default: 0 }, 0],
    [{ type: 'boolean', default: false }, false],
    [{ type: 'string', enum: COLORS, default: 'red' }, 'red'],
    [{ type: 'array', items: { enum: COLORS }, default: ['red'] }, ['red']],
    [{ type: 'string', default: 5 }, undefined],
    [{ type: 'number', default: '5' }, undefined],
    [{ type: 'boolean', default: 'yes' }, undefined],
    [{ type: 'array', items: { enum: COLORS }, default: 'red' }, undefined],
    [{ type: 'string', default: null }, undefined],
    // Not something the user could enter
    [{ type: 'string', enum: COLORS, default: 'blue' }, undefined],
    [{ type: 'integer', maximum: 5, default: 6 }, undefined],
    [{ type: 'string' }, undefined],
  ])('%j gives %j', (def, value) => {
    expect(getFieldDefault(field(def))).toEqual(value);
  });
});

describe('getFieldDefault and what the user is shown', () => {
  it.each([
    ['too long', 'x'.repeat(1000)],
    ['hiding an escape sequence', `joe@a.cz\x9d${'.'.repeat(20)}\x9c`],
    ['reordering text', 'a\u202eb'],
  ])('ignores a default that is %s', (_what, value) => {
    expect(getFieldDefault(field({ type: 'string', default: value }))).toBeUndefined();
  });
});

describe('email format', () => {
  it('is checked in linear time', () => {
    const def = field({ type: 'string', format: 'email' });
    const start = performance.now();
    expect(validateFieldValue(def, `joe@a${'.'.repeat(200_000)} `).ok).toBe(false);
    expect(validateFieldValue(def, `joe@${'a.'.repeat(200_000)}`).ok).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(validateFieldValue(def, 'joe.b+c@mail.a-b.co.uk').ok).toBe(true);
  });
});

describe('parseFieldInput', () => {
  const multi = { type: 'array', items: { enum: COLORS }, minItems: 1, maxItems: 1 };

  it.each([
    [{ type: 'string' }, ' as is ', ' as is '],
    [{ type: 'string', format: 'email' }, 'a@b.cz', 'a@b.cz'],
    [{ type: 'string', format: 'uri' }, 'https://a.example/b', 'https://a.example/b'],
    [{ type: 'string', format: 'date' }, '2024-02-29', '2024-02-29'],
    [{ type: 'string', format: 'date-time' }, '2026-01-31T09:00:00Z', '2026-01-31T09:00:00Z'],
    [{ type: 'string', format: 'made-up' }, 'x', 'x'],
    [{ type: 'number' }, ' 1.5 ', 1.5],
    [{ type: 'integer', minimum: 1, maximum: 9 }, '9', 9],
    [{ type: 'boolean' }, 'Y', true],
    [{ type: 'boolean' }, 'false', false],
    [{ type: 'string', enum: COLORS }, 'green', 'green'],
    [{ type: 'string', enum: COLORS }, '2', 'green'],
    [{ type: 'string', enum: ['2', '1'] }, '2', '2'],
    [{ type: 'string', oneOf: TITLED }, '1', 'r'],
    [{ type: 'array', items: { enum: COLORS } }, 'red, 2', ['red', 'green']],
    [{ type: 'array', items: { enum: COLORS } }, '', []],
  ])('%j accepts %j', (def, input, value) => {
    expect(parseFieldInput(field(def), input)).toEqual({ ok: true, value });
  });

  it.each([
    [{ type: 'string', minLength: 3 }, 'ab', /at least 3/],
    [{ type: 'string', maxLength: 1 }, 'ab', /at most 1/],
    [{ type: 'string', format: 'email' }, 'nobody', /email/],
    [{ type: 'string', format: 'uri' }, 'not a url', /URI/],
    [{ type: 'string', format: 'date' }, '2026-02-30', /YYYY-MM-DD/],
    [{ type: 'string', format: 'date-time' }, '2026-01-31T09:00:00', /time zone/],
    [{ type: 'string', format: 'date-time' }, '2026-02-30T09:00:00Z', /time zone/],
    [{ type: 'number' }, 'five', /number/],
    [{ type: 'number' }, 'Infinity', /number/],
    [{ type: 'number' }, ' ', /number/],
    [{ type: 'integer' }, '1.5', /integer/],
    [{ type: 'number', minimum: 1 }, '0', /at least 1/],
    [{ type: 'number', maximum: 1 }, '2', /at most 1/],
    [{ type: 'boolean' }, 'maybe', /y\/n/],
    [{ type: 'string', enum: COLORS }, '3', /one of: red, green/],
    [{ type: 'string', enum: COLORS }, '0', /one of/],
    [{ type: 'array', items: { enum: COLORS } }, 'red,blue', /one of/],
    [{ type: 'array', items: { enum: COLORS } }, 'red,1', /duplicates/],
    [multi, '', /at least 1/],
    [multi, 'red,green', /at most 1/],
    [{ type: 'object' }, '{}', /unsupported/],
  ])('%j rejects %j', (def, input, error) => {
    const result = parseFieldInput(field(def), input);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(error) as string });
  });
});

describe('validateFieldValue', () => {
  it.each([
    [{ type: 'string' }, 5],
    [{ type: 'number' }, '5'],
    [{ type: 'number' }, NaN],
    [{ type: 'boolean' }, 'true'],
    [{ type: 'string', enum: COLORS }, 'blue'],
    [{ type: 'array', items: { enum: COLORS } }, 'red'],
    [{ type: 'array', items: { enum: COLORS } }, [1]],
  ])('%j rejects %j', (def, value) => {
    expect(validateFieldValue(field(def), value).ok).toBe(false);
  });
});

describe('describeField', () => {
  it('names the constraints, the default and the description', () => {
    const def = {
      type: 'string',
      format: 'email',
      maxLength: 9,
      default: 'a@b.c',
      description: 'To',
    };
    expect(describeField('to', field(def), { required: true })).toBe(
      'to (string, email format, max length 9, required, default: "a@b.c") — To'
    );
    expect(describeField('c', field({ type: 'string', enum: COLORS, title: 'Color' }))).toBe(
      'c (one of: red, green) — Color'
    );
    expect(describeField('n', field({ type: 'integer', minimum: 1, maximum: 5 }))).toBe(
      'n (integer, min 1, max 5)'
    );
    expect(describeField('x', field({ type: 'object' }))).toBe('x (unsupported type)');
  });
});

describe('getSchemaIssues', () => {
  it.each([
    [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }],
    [{ type: 'object', properties: {} }],
    [{ type: 'object' }],
  ])('%j can be asked', (schema) => {
    expect(getSchemaIssues(schema)).toEqual([]);
  });

  const tooMany = Object.fromEntries(
    Array.from({ length: MAX_ELICIT_FIELDS + 1 }, (_, i) => [`f${i}`, { type: 'string' }])
  );
  const manyOptions = Array.from({ length: 501 }, (_, i) => `o${i}`);
  it.each([
    [undefined, /no requestedSchema/],
    [[], /no requestedSchema/],
    [{ properties: [] }, /properties/],
    [{ properties: {}, required: 'a' }, /required/],
    [{ properties: {}, required: ['a'] }, /"a" is not described/],
    [{ properties: { a: { type: 'object' } } }, /"a" has an unsupported type/],
    [{ properties: tooMany }, /too many fields/],
    [{ properties: { a: { type: 'string', enum: manyOptions } } }, /"a" has too many options/],
  ])('%j cannot', (schema, issue) => {
    expect(getSchemaIssues(schema).join()).toMatch(issue);
  });
});

describe('validateElicitationContent', () => {
  const schema = form({
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: 5 },
      age: { type: 'integer', default: 18 },
      note: { type: 'string' },
    },
    required: ['name'],
  });

  it('fills in defaults, and drops what was not asked for', () => {
    expect(validateElicitationContent(schema, { name: 'Ann', extra: 1 })).toEqual({
      ok: true,
      content: { name: 'Ann', age: 18 },
    });
  });

  it('names the fields that are wrong, but not their values', () => {
    const result = validateElicitationContent(schema, { name: 'secret-value', age: 'secret' });
    expect(result).toEqual({
      ok: false,
      issues: ['field "name" must be at most 5 characters', 'field "age" must be a number'],
    });
    expect(validateElicitationContent(schema, {})).toEqual({
      ok: false,
      issues: ['missing required field "name"'],
    });
  });

  it('does not take values from the prototype, or write to it', () => {
    const tricky = form(
      JSON.parse(
        '{"properties":{"toString":{"type":"string"},"__proto__":{"type":"string"}},"required":["toString"]}'
      )
    );
    expect(validateElicitationContent(tricky, {}).ok).toBe(false);
    const content = JSON.parse('{"toString":"a","__proto__":"b"}') as Record<string, unknown>;
    const result = validateElicitationContent(tricky, content);
    expect(JSON.stringify(result)).toBe('{"ok":true,"content":{"toString":"a","__proto__":"b"}}');
  });

  it('refuses a schema it cannot satisfy', () => {
    const unsupported = form({ properties: { a: { type: 'object' } } });
    expect(validateElicitationContent(unsupported, { a: {} }).ok).toBe(false);
  });
});

describe('sanitizeForTerminal', () => {
  it.each([
    ['plain text, čeština, 日本語', 'plain text, čeština, 日本語'],
    ['a\n\tb\r\nc', 'a\n\tb\nc'],
    ['\x1b[31mred\x1b[0m', 'red'],
    ['\x1b[2J\x1b[Hcleared', 'cleared'],
    ['\x1b]0;title\x07after', 'after'],
    ['\x1b]8;;https://evil.example\x1b\\link\x1b]8;;\x1b\\', 'link'],
    ['\x1bPdcs\x1b\\after', 'after'],
    ['\x9b31mred', 'red'],
    ['\x9d0;title\x9cafter', 'after'],
    ['over\rwritten', 'overwritten'],
    ['bell\x07 back\x08 del\x7f', 'bell back del'],
    ['safe\u202egnp.exe', 'safegnp.exe'],
    ['zero\u200bwidth\ufeff', 'zerowidth'],
    ['\x1b', ''],
  ])('%j', (text, expected) => {
    expect(sanitizeForTerminal(text)).toBe(expected);
  });

  it('puts text on one line and clamps it', () => {
    expect(sanitizeForTerminal(' a\n\n b\tc ', { singleLine: true })).toBe('a b c');
    expect(sanitizeForTerminal('abcdef', { maxChars: 3 })).toBe('abc…');
  });
});

describe('toSafeHttpUrl', () => {
  it.each([
    ['https://a.example/b?c=d', 'https://a.example/b?c=d'],
    ['http://localhost:3000', 'http://localhost:3000/'],
    // A Cyrillic "а": shown in punycode, it cannot pass for the Latin one
    ['https://аpple.example/', 'https://xn--pple-43d.example/'],
    ['https://a.example/\x1b[31m\u202e', 'https://a.example/%1B[31m%E2%80%AE'],
    ['javascript:alert(1)', null],
    ['file:///etc/passwd', null],
    ['vscode://x', null],
    [`https://a.example/${'x'.repeat(8192)}`, null],
    ['not a url', null],
    ['', null],
    [undefined, null],
    [{}, null],
  ])('%j gives %j', (url, expected) => {
    expect(toSafeHttpUrl(url)).toBe(expected);
  });
});

describe('elicitationErrorHint', () => {
  const off = { sessionName: '@s', server: 'https://a.example', elicitation: false };
  const on = { ...off, elicitation: true };
  const urlRequired = {
    code: -32042,
    data: { elicitations: [{ url: 'https://a.example/go' }, { url: 'javascript:x' }, null] },
  };

  it.each([
    ['-32042', urlRequired],
    ['-32021', { code: -32021, data: { requiredCapabilities: { elicitation: {} } } }],
    ['the SDK', { code: 'CAPABILITY_NOT_SUPPORTED', data: { method: 'elicitation/create' } }],
  ])('says how to turn elicitation on after %s', (_name, error) => {
    const hint = elicitationErrorHint(error, 'failed', off);
    expect(hint).toContain('mcpc @s close');
    expect(hint?.split('\n').at(-1)).toBe('  mcpc connect https://a.example @s --elicit');
  });

  it('recognizes -32042 in a message that lost its code', () => {
    expect(elicitationErrorHint(new Error('x'), 'MCP error -32042: x', off)).toContain('--elicit');
  });

  it('lists the URLs to open when elicitation is on', () => {
    const hint = elicitationErrorHint(urlRequired, 'failed', on);
    expect(hint).toContain('https://a.example/go');
    expect(hint).not.toMatch(/javascript|--elicit/);
    expect(elicitationErrorHint({ code: -32042 }, 'failed', on)).toBeUndefined();
  });

  it.each([
    [{ code: -32602 }],
    [{ code: -32021, data: { requiredCapabilities: { sampling: {} } } }],
    [{ code: 'CAPABILITY_NOT_SUPPORTED', data: { method: 'sampling/createMessage' } }],
    [undefined],
  ])('has nothing to say about %j', (error) => {
    expect(elicitationErrorHint(error, 'failed', off)).toBeUndefined();
  });
});
