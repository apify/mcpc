import { createHash } from 'crypto';
import { format } from 'util';
import { getResource } from '../../../src/cli/commands/resources.js';
import { getSkill } from '../../../src/cli/commands/skills.js';
import { withMcpClient } from '../../../src/cli/helpers.js';
import type { IMcpClient } from '../../../src/lib/types.js';

vi.mock('../../../src/cli/helpers.js', () => ({ withMcpClient: vi.fn() }));

// Use a supporting skill file so empty text and arbitrary line endings are valid.
const uri = 'skill://notes/files/note.txt';
const cases = [
  ['empty text', ''],
  ['no final newline', 'A project note'],
  ['one final newline', 'A project note\n'],
  ['multiple final newlines', 'A project note\n\n'],
  ['CRLF', 'first\r\nsecond\r\n'],
  ['UTF-8', 'Caf\u00e9 \u2014 \ud83c\udfb8'],
] as const;

describe.each(['resources-read', 'skills-get'])('%s --raw', (command) => {
  it.each(cases)('preserves the exact bytes of %s', async (_label, text) => {
    const bytes = Buffer.from(text, 'utf-8');
    const client = {
      readResource: vi.fn().mockResolvedValue({ contents: [{ uri, text }] }),
      getSkill: vi.fn().mockResolvedValue({
        skill: {
          uri: 'skill://notes/SKILL.md',
          frontmatter: { name: 'notes', description: 'Project notes' },
          resources: [
            {
              uri,
              size: bytes.length,
              digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            },
          ],
        },
      }),
    } as unknown as IMcpClient;
    vi.mocked(withMcpClient).mockImplementation(async (_target, _options, callback) =>
      callback(client as never, {} as never)
    );
    const chunks: Buffer[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(Buffer.from(chunk));
      return true;
    });
    const log = vi.spyOn(console, 'log').mockImplementation((...args) => {
      chunks.push(Buffer.from(`${format(...args)}\n`));
    });
    try {
      if (command === 'resources-read') {
        await getResource('@notes', uri, { outputMode: 'human', raw: true });
      } else {
        await getSkill('@notes', 'skill://notes/SKILL.md', 'files/note.txt', {
          outputMode: 'human',
          raw: true,
        });
      }
      expect(Buffer.concat(chunks)).toEqual(bytes);
    } finally {
      write.mockRestore();
      log.mockRestore();
    }
  });
});
