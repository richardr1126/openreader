// Written by the app's Vitest suite from the MCP server's own tool list.
import tools from '../../generated/mcp-tools.json';

type Flag = { type: string; description: string };

/** The command reference for one MCP tool. */
export function McpTools({ name }: { name: string }) {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`Unknown MCP tool: ${name}`);

  return (
    <div className="not-prose my-6 divide-y overflow-hidden rounded-xl border bg-fd-card">
      {tool.cli.commands.map((command) => {
        const flags = Object.entries(command.flags as Record<string, Flag>);
        return (
          <div key={command.name} className="p-4">
            <code className="text-sm font-semibold break-words text-fd-foreground">{command.usage}</code>
            <p className="mt-1.5 text-sm text-fd-muted-foreground">{command.summary}</p>
            {flags.length > 0 && (
              <dl className="mt-3 space-y-2 border-s-2 ps-3 text-sm">
                {flags.map(([flag, { type, description }]) => (
                  <div key={flag}>
                    <dt>
                      <code className="text-fd-primary">--{flag}</code>{' '}
                      <span className="text-xs text-fd-muted-foreground">{type}</span>
                    </dt>
                    <dd className="text-fd-muted-foreground">{description}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        );
      })}
    </div>
  );
}
