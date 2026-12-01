import { expect, test, vi } from 'vitest';
import { CliUsageError, commandsFor, helpText, parseCommand } from '@/lib/server/mcp/cli';

const command = commandsFor<null>();
const run = vi.fn(async () => null);
const commands = [
  command({ name: ['docs', 'search'], args: ['doc', 'query...'], summary: 'Search.', run,
    flags: { limit: { type: 'integer', description: 'How many.' } } }),
  command({ name: ['audiobook', 'create'], args: ['doc'], summary: 'Create.', run,
    flags: { voice: { type: 'string', description: 'Voice.', parse: (raw: string) => {
      if (!raw.includes('/')) throw new CliUsageError('--voice needs provider/model/voice.');
      return raw.split('/');
    } } } }),
];

const parse = (line: string) => parseCommand('openreader', commands, line);

test('a trailing ... argument takes the rest of the line, so an unquoted phrase is one argument', () => {
  expect(parse('docs search doc dune messiah --limit 3')).toMatchObject({ args: { doc: 'doc', query: 'dune messiah' }, flags: { limit: 3 } });
  expect(parse('docs search doc "dune  messiah"')).toMatchObject({ args: { query: 'dune  messiah' } });
  expect(() => parse('docs search doc')).toThrow('Missing <query>.');
  expect(helpText('openreader', commands, ['docs', 'search'])).toContain('docs search <doc> <query...> [--limit <n>]');
});

test('a flag parser runs during parsing, before the command, and its error is a usage error', () => {
  expect(parse('audiobook create doc --voice kokoro/kokoro/af_sky')).toMatchObject({ flags: { voice: ['kokoro', 'kokoro', 'af_sky'] } });
  expect(() => parse('audiobook create doc --voice af_sky')).toThrow(CliUsageError);
  expect(run).not.toHaveBeenCalled();
});

test('a flag left empty never takes the next flag as its value, and a negative number is still a value', () => {
  expect(() => parse('docs search doc dune --limit --limit 2')).toThrow('--limit needs a value.');
  expect(() => parse('docs search doc dune --limit -2')).not.toThrow('needs a value');
  expect(parse('audiobook create doc --voice=--a/b/c')).toMatchObject({ flags: { voice: ['--a', 'b', 'c'] } });
});

test('only declared flags are read, including names that exist on every object', () => {
  expect(() => parse('docs search doc x --constructor 1')).toThrow('Unknown flag --constructor.');
  expect(() => parse('docs search doc x --limit 1.5')).toThrow('--limit must be a whole number.');
});

test('a definition that cannot be parsed is rejected when it is declared', () => {
  expect(() => command({ name: ['a', 'b'], args: ['rest...', 'last'], summary: '', run })).toThrow('Only the last argument');
  expect(() => command({ name: ['a', 'b'], summary: '', run, flags: { n: { type: 'number', description: '', parse: Number } } })).toThrow('Only string flags');
});
