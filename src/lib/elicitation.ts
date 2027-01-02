/**
 * What an elicitation may ask for and what counts as a valid answer: field classification,
 * input parsing, content validation, and sanitizing server text for the terminal.
 *
 * Pure functions, no I/O. Elicitation reaches mcpc in two forms (a server-initiated
 * `elicitation/create` up to 2025-11-25, an `input_required` result on 2026-07-28), but the
 * request and the answer are the same, so both use this module; and so do both processes,
 * the CLI to check what the user types and the bridge to check it again before it is sent.
 */

import type {
  ElicitContentValue,
  ElicitRequestedSchema,
  PrimitiveSchemaDefinition,
} from './types.js';

/** Cap on the number of fields a form elicitation may request (abuse guard). */
export const MAX_ELICIT_FIELDS = 20;

/** Cap on the length of the server's message. */
export const MAX_ELICIT_MESSAGE_CHARS = 2000;

/** Cap on the length of a default value, as JSON. */
const MAX_ELICIT_DEFAULT_CHARS = 1000;

/** Cap on the number of options of one field. */
const MAX_ELICIT_OPTIONS = 500;

/** Cap on the length of a URL to show or open. */
const MAX_URL_CHARS = 8192;

/** How a field should be collected/validated. */
export type ElicitFieldKind =
  'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multiselect' | 'unknown';

/** One selectable option of an enum / multi-select field. */
export interface ElicitEnumOption {
  value: string;
  /** Human-readable label when the server provided one (titled enums / enumNames). */
  label?: string;
}

/** Result of parsing or validating a single field value. */
export type ElicitFieldResult =
  { ok: true; value: ElicitContentValue } | { ok: false; error: string };

/**
 * Loose view of a primitive schema definition. Payloads cross IPC as plain
 * JSON and servers may deviate from the spec, so classification never trusts
 * the declared type blindly.
 */
interface LooseFieldDef {
  type?: unknown;
  title?: unknown;
  description?: unknown;
  enum?: unknown;
  enumNames?: unknown;
  oneOf?: unknown;
  items?: unknown;
  minItems?: unknown;
  maxItems?: unknown;
  minLength?: unknown;
  maxLength?: unknown;
  format?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  default?: unknown;
}

const asLoose = (def: PrimitiveSchemaDefinition): LooseFieldDef => (isRecord(def) ? def : {});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** Extract `{const, title}` option lists (titled enums). */
function parseConstTitleOptions(value: unknown): ElicitEnumOption[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const options: ElicitEnumOption[] = [];
  for (const entry of value) {
    const constValue = (entry as { const?: unknown })?.const;
    if (typeof constValue !== 'string') return null;
    const title = (entry as { title?: unknown })?.title;
    options.push({
      value: constValue,
      ...(typeof title === 'string' && title ? { label: title } : {}),
    });
  }
  return options;
}

/**
 * Classify how a field should be collected. Unknown shapes yield 'unknown',
 * which makes the whole form unsatisfiable (callers must decline).
 */
export function classifyField(def: PrimitiveSchemaDefinition): ElicitFieldKind {
  const loose = asLoose(def);
  if (loose.type === 'boolean') return 'boolean';
  if (loose.type === 'number') return 'number';
  if (loose.type === 'integer') return 'integer';
  if (loose.type === 'string') {
    if (isStringArray(loose.enum) && loose.enum.length > 0) return 'enum';
    if (parseConstTitleOptions(loose.oneOf)) return 'enum';
    return 'string';
  }
  if (loose.type === 'array' && getEnumOptions(def)) return 'multiselect';
  return 'unknown';
}

/**
 * Selectable options of an enum or multi-select field, covering all spec
 * variants: untitled (`enum`), legacy titled (`enum` + `enumNames`), titled
 * (`oneOf: [{const, title}]`), and the array `items` forms of each.
 * Returns null when the field has no option list.
 */
export function getEnumOptions(def: PrimitiveSchemaDefinition): ElicitEnumOption[] | null {
  const loose = asLoose(def);

  // Multi-select: options live under items.enum / items.anyOf
  if (loose.type === 'array') {
    const items = loose.items as LooseFieldDef | undefined;
    if (!items) return null;
    if (isStringArray(items.enum) && items.enum.length > 0) {
      return items.enum.map((value) => ({ value }));
    }
    return parseConstTitleOptions((items as { anyOf?: unknown }).anyOf);
  }

  // Single-select: enum (optionally with legacy enumNames labels) or oneOf
  if (isStringArray(loose.enum) && loose.enum.length > 0) {
    const names = isStringArray(loose.enumNames) ? loose.enumNames : null;
    return loose.enum.map((value, i) => ({
      value,
      ...(names?.[i] ? { label: names[i] } : {}),
    }));
  }
  return parseConstTitleOptions(loose.oneOf);
}

/**
 * The field's default value, when it is one the user could have entered. It is sent when the
 * user just presses Enter, so it also has to be exactly what they are shown: short, and
 * without characters that the terminal hides.
 */
export function getFieldDefault(def: PrimitiveSchemaDefinition): ElicitContentValue | undefined {
  const value = asLoose(def).default;
  if (value === undefined || value === null) return undefined;
  const shown = JSON.stringify(value);
  if (shown.length > MAX_ELICIT_DEFAULT_CHARS || sanitizeForTerminal(shown) !== shown) {
    return undefined;
  }
  const checked = validateFieldValue(def, value);
  return checked.ok ? checked.value : undefined;
}

/**
 * One-line description of a field for prompts and decline notices, e.g.
 * `email (string, email format, required) — Where to send the report`.
 * Never includes any submitted value.
 */
export function describeField(
  name: string,
  def: PrimitiveSchemaDefinition,
  options?: { required?: boolean }
): string {
  const loose = asLoose(def);
  const kind = classifyField(def);
  const attrs: string[] = [];

  switch (kind) {
    case 'enum': {
      const values = (getEnumOptions(def) ?? []).map((o) => o.value);
      attrs.push(`one of: ${values.join(', ')}`);
      break;
    }
    case 'multiselect': {
      const values = (getEnumOptions(def) ?? []).map((o) => o.value);
      attrs.push(`any of: ${values.join(', ')}`);
      if (typeof loose.minItems === 'number') attrs.push(`min ${loose.minItems}`);
      if (typeof loose.maxItems === 'number') attrs.push(`max ${loose.maxItems}`);
      break;
    }
    case 'string': {
      attrs.push('string');
      if (typeof loose.format === 'string') attrs.push(`${loose.format} format`);
      if (typeof loose.minLength === 'number') attrs.push(`min length ${loose.minLength}`);
      if (typeof loose.maxLength === 'number') attrs.push(`max length ${loose.maxLength}`);
      break;
    }
    case 'number':
    case 'integer': {
      attrs.push(kind);
      if (typeof loose.minimum === 'number') attrs.push(`min ${loose.minimum}`);
      if (typeof loose.maximum === 'number') attrs.push(`max ${loose.maximum}`);
      break;
    }
    case 'boolean':
      attrs.push('boolean');
      break;
    default:
      attrs.push('unsupported type');
  }

  if (options?.required) attrs.push('required');
  const defaultValue = getFieldDefault(def);
  if (defaultValue !== undefined) attrs.push(`default: ${JSON.stringify(defaultValue)}`);

  const title = typeof loose.title === 'string' && loose.title !== name ? loose.title : undefined;
  const description = typeof loose.description === 'string' ? loose.description : undefined;
  const doc = description || title;

  return `${name} (${attrs.join(', ')})${doc ? ` — ${doc}` : ''}`;
}

// Each character fits only one part of the pattern, so that matching takes linear time
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

/** Whether a `YYYY-MM-DD` string names a day that exists (`Date` rolls February 30 over). */
function isRealDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !isNaN(time) && new Date(time).toISOString().startsWith(value);
}

function validateStringFormat(format: string, value: string): string | null {
  switch (format) {
    case 'email':
      return EMAIL_PATTERN.test(value) ? null : 'must be a valid email address';
    case 'uri':
      try {
        new URL(value);
        return null;
      } catch {
        return 'must be a valid URI';
      }
    case 'date':
      return DATE_PATTERN.test(value) && isRealDate(value) ? null : 'must be a date (YYYY-MM-DD)';
    case 'date-time': {
      const day = DATE_TIME_PATTERN.exec(value)?.[1];
      return day && isRealDate(day) && !isNaN(Date.parse(value))
        ? null
        : 'must be a date and time with a time zone, like 2026-01-31T09:00:00Z';
    }
    default:
      return null; // Unknown format — accept (formats are advisory)
  }
}

/**
 * Validate an already-typed value against a field definition.
 * Error messages describe the constraint, never echo the value.
 */
export function validateFieldValue(
  def: PrimitiveSchemaDefinition,
  value: unknown
): ElicitFieldResult {
  const loose = asLoose(def);
  const kind = classifyField(def);

  switch (kind) {
    case 'string': {
      if (typeof value !== 'string') return { ok: false, error: 'must be a string' };
      if (typeof loose.minLength === 'number' && value.length < loose.minLength) {
        return { ok: false, error: `must be at least ${loose.minLength} characters` };
      }
      if (typeof loose.maxLength === 'number' && value.length > loose.maxLength) {
        return { ok: false, error: `must be at most ${loose.maxLength} characters` };
      }
      if (typeof loose.format === 'string') {
        const formatError = validateStringFormat(loose.format, value);
        if (formatError) return { ok: false, error: formatError };
      }
      return { ok: true, value };
    }

    case 'enum': {
      if (typeof value !== 'string') return { ok: false, error: 'must be a string' };
      const options = getEnumOptions(def) ?? [];
      if (!options.some((o) => o.value === value)) {
        return { ok: false, error: `must be one of: ${options.map((o) => o.value).join(', ')}` };
      }
      return { ok: true, value };
    }

    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !isFinite(value)) {
        return { ok: false, error: 'must be a number' };
      }
      if (kind === 'integer' && !Number.isInteger(value)) {
        return { ok: false, error: 'must be an integer' };
      }
      if (typeof loose.minimum === 'number' && value < loose.minimum) {
        return { ok: false, error: `must be at least ${loose.minimum}` };
      }
      if (typeof loose.maximum === 'number' && value > loose.maximum) {
        return { ok: false, error: `must be at most ${loose.maximum}` };
      }
      return { ok: true, value };
    }

    case 'boolean': {
      if (typeof value !== 'boolean') return { ok: false, error: 'must be a boolean' };
      return { ok: true, value };
    }

    case 'multiselect': {
      if (!isStringArray(value)) return { ok: false, error: 'must be a list of strings' };
      const options = getEnumOptions(def) ?? [];
      const allowed = new Set(options.map((o) => o.value));
      const invalid = value.filter((v) => !allowed.has(v));
      if (invalid.length > 0) {
        return { ok: false, error: `must only contain: ${options.map((o) => o.value).join(', ')}` };
      }
      if (new Set(value).size !== value.length) {
        return { ok: false, error: 'must not contain duplicates' };
      }
      if (typeof loose.minItems === 'number' && value.length < loose.minItems) {
        return { ok: false, error: `must select at least ${loose.minItems}` };
      }
      if (typeof loose.maxItems === 'number' && value.length > loose.maxItems) {
        return { ok: false, error: `must select at most ${loose.maxItems}` };
      }
      return { ok: true, value };
    }

    default:
      return { ok: false, error: 'unsupported field type' };
  }
}

/**
 * Parse raw interactive input (one line of text) into a typed field value.
 * Enum inputs accept either the value itself or a 1-based option number;
 * multi-select inputs are comma-separated. Booleans accept y/yes/true/n/no/false.
 */
export function parseFieldInput(def: PrimitiveSchemaDefinition, raw: string): ElicitFieldResult {
  const kind = classifyField(def);
  const trimmed = raw.trim();

  const resolveOption = (input: string): string | null => {
    const options = getEnumOptions(def) ?? [];
    const byValue = options.find((o) => o.value === input);
    if (byValue) return byValue.value;
    const index = /^\d+$/.test(input) ? parseInt(input, 10) : NaN;
    if (index >= 1 && index <= options.length) return options[index - 1]!.value;
    return null;
  };

  switch (kind) {
    case 'string':
      // Deliberately not trimmed — leading/trailing spaces may be intentional
      return validateFieldValue(def, raw);

    case 'enum': {
      const value = resolveOption(trimmed);
      if (value === null) {
        const options = getEnumOptions(def) ?? [];
        return {
          ok: false,
          error: `must be one of: ${options.map((o) => o.value).join(', ')} (or a number 1-${options.length})`,
        };
      }
      return validateFieldValue(def, value);
    }

    case 'number':
    case 'integer': {
      if (trimmed === '') return { ok: false, error: 'must be a number' };
      const value = Number(trimmed);
      if (isNaN(value)) return { ok: false, error: 'must be a number' };
      return validateFieldValue(def, value);
    }

    case 'boolean': {
      const lowered = trimmed.toLowerCase();
      if (['y', 'yes', 'true', '1'].includes(lowered)) return validateFieldValue(def, true);
      if (['n', 'no', 'false', '0'].includes(lowered)) return validateFieldValue(def, false);
      return { ok: false, error: 'must be y/n' };
    }

    case 'multiselect': {
      if (trimmed === '') return validateFieldValue(def, []);
      const parts = trimmed.split(',').map((p) => p.trim());
      const values: string[] = [];
      for (const part of parts) {
        const value = resolveOption(part);
        if (value === null) {
          const options = getEnumOptions(def) ?? [];
          return {
            ok: false,
            error: `each entry must be one of: ${options.map((o) => o.value).join(', ')} (or a number 1-${options.length}); separate with commas`,
          };
        }
        values.push(value);
      }
      return validateFieldValue(def, values);
    }

    default:
      return { ok: false, error: 'unsupported field type' };
  }
}

/** Result of validating a full elicitation content object against its schema. */
export type ElicitContentResult =
  { ok: true; content: Record<string, ElicitContentValue> } | { ok: false; issues: string[] };

/**
 * Check whether a requested schema is one mcpc can satisfy at all:
 * a sane number of fields and options, no field of unknown type, no required field left
 * undescribed.
 * An empty array means the form can be filled in. A form without fields is valid: it is a
 * plain confirmation.
 */
export function getSchemaIssues(schema: unknown): string[] {
  if (!isRecord(schema)) return ['no requestedSchema'];
  const { properties = {}, required = [] } = schema;
  if (!isRecord(properties)) return ['"properties" is not an object'];
  if (!isStringArray(required)) return ['"required" is not a list of field names'];

  const names = Object.keys(properties);
  if (names.length > MAX_ELICIT_FIELDS) {
    return [`too many fields (${names.length} > ${MAX_ELICIT_FIELDS})`];
  }
  return [
    ...names
      .filter((name) => classifyField(properties[name] as PrimitiveSchemaDefinition) === 'unknown')
      .map((name) => `field "${name}" has an unsupported type`),
    ...names
      .filter((name) => {
        const options = getEnumOptions(properties[name] as PrimitiveSchemaDefinition);
        return options !== null && options.length > MAX_ELICIT_OPTIONS;
      })
      .map((name) => `field "${name}" has too many options`),
    ...required
      .filter((name) => !names.includes(name))
      .map((name) => `required field "${name}" is not described`),
  ];
}

/**
 * Validate a full accepted-content object against the requested schema:
 * required fields must be present (defaults are applied for missing fields
 * that declare one), every present value must satisfy its field definition,
 * and keys that were never requested are dropped.
 *
 * Issues reference field names and constraints only — never submitted values,
 * so results are safe to log.
 */
export function validateElicitationContent(
  schema: ElicitRequestedSchema,
  content: Record<string, unknown>
): ElicitContentResult {
  const schemaIssues = getSchemaIssues(schema);
  if (schemaIssues.length > 0) return { ok: false, issues: schemaIssues };

  const issues: string[] = [];
  const result: Record<string, ElicitContentValue> = Object.create(null) as Record<
    string,
    ElicitContentValue
  >;
  const required = new Set(schema.required ?? []);

  for (const [name, def] of Object.entries(schema.properties ?? {})) {
    let value: unknown = Object.hasOwn(content, name) ? content[name] : undefined;
    if (value === undefined) {
      const defaultValue = getFieldDefault(def);
      if (defaultValue !== undefined) {
        value = defaultValue;
      } else if (required.has(name)) {
        issues.push(`missing required field "${name}"`);
        continue;
      } else {
        continue; // Optional field without value — omit
      }
    }
    const validated = validateFieldValue(def, value);
    if (!validated.ok) {
      issues.push(`field "${name}" ${validated.error}`);
      continue;
    }
    result[name] = validated.value;
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, content: result };
}

// ANSI escape sequences: CSI (colors, cursor movement) and the string sequences OSC, DCS,
// SOS, PM and APC (window title, hyperlinks), each dropped with its payload.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
// C0 controls except \t and \n (so also a stray \x1b and \r), DEL, and the C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Bidirectional overrides and isolates: they reorder the text around them, so a URL or a
// label could be displayed as something it is not. Zero-width characters hide the same way.
const INVISIBLE_PATTERN = /[\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Make server-controlled text safe to print: strip escape sequences, control characters
 * (keeping \n and \t) and invisible characters that reorder text, and clamp the length.
 * MUST be applied to every server-provided string before it is displayed or logged.
 */
export function sanitizeForTerminal(
  text: string,
  options?: { maxChars?: number; singleLine?: boolean }
): string {
  let result = text
    .replace(/\r\n/g, '\n')
    .replace(ANSI_PATTERN, '')
    .replace(CONTROL_PATTERN, '')
    .replace(INVISIBLE_PATTERN, '');
  if (options?.singleLine) {
    result = result.replace(/\s+/g, ' ').trim();
  }
  const maxChars = options?.maxChars;
  if (maxChars !== undefined && result.length > maxChars) {
    result = `${result.slice(0, maxChars)}…`;
  }
  return result;
}

/**
 * The canonical form of a server-provided URL when it may be shown to the user or opened in a
 * browser, or null for anything but http/https (`javascript:`, `file:`, app schemes) and for
 * one that is too long. The
 * canonical form is pure ASCII (punycode host, percent-encoded path), so it can neither carry
 * terminal escapes nor pass one host off as another.
 */
export function toSafeHttpUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const { protocol, href } = new URL(url);
    const isSafe = (protocol === 'https:' || protocol === 'http:') && href.length <= MAX_URL_CHARS;
    return isSafe ? href : null;
  } catch {
    return null;
  }
}

/** JSON-RPC error: the request needs a browser step first (`data.elicitations` has the URLs). */
const URL_ELICITATION_REQUIRED = -32042;
/** JSON-RPC error: the request needs a capability the client did not declare (2026-07-28). */
const MISSING_CLIENT_CAPABILITY = -32021;
/** The SDK's error code for an input request the client has no handler for. */
const SDK_CAPABILITY_NOT_SUPPORTED = 'CAPABILITY_NOT_SUPPORTED';

/**
 * What to tell the user when a request failed because the server wanted to ask for input, or
 * undefined when that is not why it failed. `error` is the original JSON-RPC or SDK error;
 * `message` the text it was reported with.
 */
export function elicitationErrorHint(
  error: unknown,
  message: string,
  session: { sessionName: string; server?: string | undefined; elicitation: boolean }
): string | undefined {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: unknown };
  const details = isRecord(data) ? data : {};
  const isUrlRequired = code === URL_ELICITATION_REQUIRED || message.includes('-32042');

  if (session.elicitation) {
    if (!isUrlRequired) return undefined;
    const urls = (Array.isArray(details.elicitations) ? details.elicitations : [])
      .map((entry) => toSafeHttpUrl((entry as { url?: unknown } | null)?.url))
      .filter((url) => url !== null)
      .slice(0, MAX_ELICIT_FIELDS);
    if (urls.length === 0) return undefined;
    return (
      `The server needs a browser step first. Open this, then run the command again:\n` +
      urls.map((url) => `  ${url}`).join('\n')
    );
  }

  const isCapabilityMissing =
    code === MISSING_CLIENT_CAPABILITY &&
    isRecord(details.requiredCapabilities) &&
    'elicitation' in details.requiredCapabilities;
  const isUnhandledRequest =
    code === SDK_CAPABILITY_NOT_SUPPORTED && details.method === 'elicitation/create';
  if (!isUrlRequired && !isCapabilityMissing && !isUnhandledRequest) return undefined;
  return (
    `The server wants to ask you for input (elicitation), which is off for this session. ` +
    `To turn it on, connect again with --elicit:\n` +
    `  mcpc ${session.sessionName} close\n` +
    `  mcpc connect ${session.server ?? '<server>'} ${session.sessionName} --elicit`
  );
}
