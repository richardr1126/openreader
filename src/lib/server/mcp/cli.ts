/**
 * A small command line for the MCP tools, in the style of `gh <noun> <verb>`.
 * Each tool owns the commands one OAuth scope allows, so a client's permission
 * prompt still names what the call can do.
 *
 * A command declares its arguments and flags once. Parsing, validation, help
 * and the types `run` receives all come from that declaration, so a command
 * never re-reads or casts raw tokens. Rules that the shared v1 request parsers
 * already own, such as an audiobook's speed range, stay there.
 */

export class CliUsageError extends Error {
  constructor(message: string, readonly usage?: string) {
    super(usage ? `${message}\nUsage: ${usage}` : message);
    this.name = 'CliUsageError';
  }
}

type FlagType = 'string' | 'number' | 'integer';

export type FlagSpec = {
  type: FlagType;
  description: string;
  /** For a string flag: turns the value into what `run` receives, throwing a CliUsageError when it is invalid. */
  parse?: (raw: string) => unknown;
};

type FlagValue<Spec extends FlagSpec> = Spec extends { parse: (raw: string) => infer Parsed } ? Parsed
  : Spec['type'] extends 'string' ? string : number;

type FlagSpecs = Record<string, FlagSpec>;

/** A trailing `...` takes every remaining word, joined by spaces, so an unquoted phrase still reads as one argument. */
type ArgName<Spec extends string> = Spec extends `${infer Name}...` ? Name : Spec;

export type CommandInput<Args extends readonly string[], Flags extends FlagSpecs> = {
  args: { [Spec in Args[number] as ArgName<Spec>]: string };
  /** Flags are always optional; a missing flag is undefined. */
  flags: { [Name in keyof Flags]?: FlagValue<Flags[Name]> };
};

export type CommandDefinition<Context, Args extends readonly string[], Flags extends FlagSpecs> = {
  /** Words that name the command, such as `['docs', 'list']`. */
  name: readonly [string, string];
  /** Positional arguments, each required, in order. Only the last may end in `...`. */
  args?: Args;
  flags?: Flags;
  summary: string;
  run: (input: CommandInput<Args, Flags>, context: Context) => Promise<unknown>;
};

/** A command with its input types erased, so one tool can hold commands of different shapes. */
export type CliCommand<Context> = {
  name: readonly [string, string];
  args: readonly string[];
  flags: FlagSpecs;
  summary: string;
  run: (input: { args: Record<string, string>; flags: Record<string, unknown> }, context: Context) => Promise<unknown>;
};

/**
 * Declares a command for tools that run with `Context`. The two calls let
 * `Context` be named once while the arguments and flags are inferred.
 */
export function commandsFor<Context>() {
  return function command<const Args extends readonly string[] = [], const Flags extends FlagSpecs = Record<never, FlagSpec>>(
    definition: CommandDefinition<Context, Args, Flags>,
  ): CliCommand<Context> {
    const args = definition.args ?? [];
    const label = definition.name.join(' ');
    if (args.slice(0, -1).some(arg => arg.endsWith('...'))) throw new Error(`Only the last argument of "${label}" may take the rest of the line.`);
    if (Object.values(definition.flags ?? {}).some(flag => flag.parse && flag.type !== 'string')) throw new Error(`Only string flags of "${label}" may parse their value.`);
    return { name: definition.name, args, flags: definition.flags ?? {}, summary: definition.summary,
      run: definition.run as CliCommand<Context>['run'] };
  };
}

/** Splits a command line the way a shell would, with quotes and backslash escapes. */
export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | '\'' | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
      // As in a shell, a backslash inside double quotes escapes only a quote or another backslash.
      else if (char === '\\' && quote === '"' && (line[index + 1] === '"' || line[index + 1] === '\\')) current += line[++index];
      else current += char;
    } else if (char === '"' || char === '\'') {
      quote = char;
      started = true;
    } else if (char === '\\' && index + 1 < line.length) {
      current += line[++index];
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) throw new CliUsageError(`Unclosed ${quote} quote.`);
  if (started) tokens.push(current);
  return tokens;
}

const argName = (spec: string) => (spec.endsWith('...') ? spec.slice(0, -3) : spec);

export function usage(command: CliCommand<unknown>): string {
  const flags = Object.entries(command.flags).map(([name, flag]) => `[--${name} <${flag.type === 'string' ? 'value' : 'n'}>]`);
  return [...command.name, ...command.args.map(arg => `<${arg}>`), ...flags].join(' ');
}

/** The help text for a tool, or for one of its commands. */
export function helpText<Context>(tool: string, commands: CliCommand<Context>[], topic: string[] = []): string {
  const matching = topic.length ? commands.filter(command => topic.every((word, index) => command.name[index] === word)) : commands;
  if (topic.length && matching.length === 0) throw new CliUsageError(`No ${tool} command is called "${topic.join(' ')}". Run "help" for the list.`);
  return matching.map((command) => {
    const flags = Object.entries(command.flags).map(([name, flag]) => `\n    --${name}  ${flag.description}`).join('');
    return `${usage(command as CliCommand<unknown>)}\n    ${command.summary}${flags}`;
  }).join('\n');
}

/** One command as a client reads it from a tool's `_meta.cli`. */
export type CliCommandMeta = {
  name: string;
  usage: string;
  summary: string;
  args: string[];
  flags: Record<string, { type: FlagType; description: string }>;
};

/**
 * The `_meta.cli` a tool carries, so a client can tell which commands it runs
 * without reading its description: each command's words, usage, arguments and
 * flags. `input` names the tool's own argument that takes a command's text,
 * as a shell would take it on stdin.
 */
export function cliMeta<Context>(commands: CliCommand<Context>[], input?: string) {
  return {
    cli: {
      commands: commands.map((command): CliCommandMeta => ({
        name: command.name.join(' '),
        usage: usage(command as CliCommand<unknown>),
        summary: command.summary,
        args: [...command.args],
        flags: Object.fromEntries(Object.entries(command.flags).map(([name, { type, description }]) => [name, { type, description }])),
      })),
      ...(input ? { input } : {}),
    },
  };
}

function flagValue(name: string, flag: FlagSpec, raw: string, command: CliCommand<unknown>): unknown {
  if (flag.type === 'string') return flag.parse ? flag.parse(raw) : raw;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || (flag.type === 'integer' && !Number.isInteger(value))) {
    throw new CliUsageError(`--${name} must be ${flag.type === 'integer' ? 'a whole number' : 'a number'}.`, usage(command));
  }
  return value;
}

export type ParsedCommand<Context> =
  | { help: string }
  | { command: CliCommand<Context>; args: Record<string, string>; flags: Record<string, unknown> };

/**
 * Finds the command a line names and reads its arguments. A leading tool name
 * is ignored, so `openreader docs list` and `docs list` are the same.
 */
export function parseCommand<Context>(tool: string, commands: CliCommand<Context>[], line: string): ParsedCommand<Context> {
  const tokens = tokenize(line);
  if (tokens[0] === tool) tokens.shift();
  if (tokens.length === 0 || tokens[0] === 'help' || tokens[0] === '--help') return { help: helpText(tool, commands, tokens.slice(1)) };
  const command = commands.find(({ name }) => name[0] === tokens[0] && name[1] === tokens[1]);
  if (!command) {
    const known = commands.filter(({ name }) => name[0] === tokens[0]).map(({ name }) => name.join(' '));
    throw new CliUsageError(known.length
      ? `Unknown command "${tokens.slice(0, 2).join(' ')}". ${tool} has: ${known.join(', ')}.`
      : `Unknown command "${tokens[0]}". Run "help" for the commands ${tool} has.`);
  }
  const erased = command as CliCommand<unknown>;
  const rest = tokens.slice(2);
  const positional: string[] = [];
  const flags: Record<string, unknown> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    // Everything after "--" is an argument, so a name may start with a dash.
    if (token === '--') {
      positional.push(...rest.slice(index + 1));
      break;
    }
    if (token === '--help' || token === '-h') return { help: helpText(tool, commands, [...command.name]) };
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    const flag = Object.hasOwn(command.flags, name) ? command.flags[name] : undefined;
    if (!flag) throw new CliUsageError(`Unknown flag --${name}.`, usage(erased));
    const next = rest[index + 1];
    // Another of this command's flags next means this one was left empty; --name=--x passes it on purpose.
    const nextName = next?.startsWith('--') ? next.slice(2).split('=')[0] : null;
    if (inline === undefined && (next === undefined || (nextName !== null && Object.hasOwn(command.flags, nextName)))) {
      throw new CliUsageError(`--${name} needs a value.`, usage(erased));
    }
    const raw = inline ?? rest[++index];
    flags[name] = flagValue(name, flag, raw, erased);
  }
  const specs = command.args;
  const variadic = specs.at(-1)?.endsWith('...') ?? false;
  if (positional.length < specs.length) throw new CliUsageError(`Missing <${argName(specs[positional.length])}>.`, usage(erased));
  if (!variadic && positional.length > specs.length) throw new CliUsageError(`Unexpected argument "${positional[specs.length]}".`, usage(erased));
  const args = Object.fromEntries(specs.map((spec, index) => [argName(spec),
    index === specs.length - 1 && variadic ? positional.slice(index).join(' ') : positional[index]]));
  return { command, args, flags };
}
