import { StringDecoder } from 'node:string_decoder';

/**
 * Largest single IPC message (one newline-delimited JSON frame) either end accepts,
 * in UTF-16 code units as counted by `String.length`. Both ends refuse to *send* a
 * larger frame and answer with an ordinary error instead, so the receive-side cap,
 * which drops the connection, is only a memory backstop.
 *
 * Sized for tools that return images inline as base64 (#513). Deliberately not
 * configurable: the bridge outlives the command that spawned it, so an environment
 * variable set on a later command would change only one end.
 */
export const MAX_IPC_MESSAGE_CHARS = 100 * 1024 * 1024;

/** Human-readable "<what> is too large" text shared by both ends of the socket. */
export function ipcMessageTooLargeText(what: string, chars: number): string {
  const megabytes = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${what} is too large for mcpc: ${megabytes(chars)}, limit ${megabytes(MAX_IPC_MESSAGE_CHARS)}`;
}

/**
 * Incrementally decodes UTF-8 IPC chunks and extracts newline-delimited frames.
 *
 * Buffer boundaries do not necessarily align with UTF-8 code points. Keeping one
 * decoder per connection prevents a split multibyte character from being replaced
 * before the complete JSON frame is assembled.
 */
export class IpcLineBuffer {
  private decoder = new StringDecoder('utf8');
  private lines: string[] = [];
  private partial = '';

  /**
   * Only the new chunk is searched for newlines. Searching everything received so
   * far would make V8 flatten the whole string on every chunk, which is quadratic:
   * close to a minute for a 100 MB frame.
   */
  append(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const [head = '', ...rest] = text.split('\n');
    this.partial += head;
    for (const part of rest) {
      this.lines.push(this.partial);
      this.partial = part;
    }
  }

  /**
   * True when the frame still being assembled is over the cap. Complete frames
   * waiting for `drainLines()` do not count against a single frame's limit.
   */
  get overflowed(): boolean {
    return this.partial.length > MAX_IPC_MESSAGE_CHARS;
  }

  drainLines(): string[] {
    const lines = this.lines;
    this.lines = [];
    return lines;
  }

  clear(): void {
    this.decoder = new StringDecoder('utf8');
    this.lines = [];
    this.partial = '';
  }
}
