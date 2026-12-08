#!/usr/bin/env bun
import {
  EdgarPulseError,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  buildOpenApiDocument,
  handleMcpRequest,
  isEdgarPulseToolName,
  runTool,
  type EdgarPulseToolName,
  type ToolExecutionOptions,
} from "../../../packages/core/src/index.ts";

const TOOL_ALIASES: Record<string, EdgarPulseToolName> = {
  filings: "lookup_company_filings",
  financials: "extract_xbrl_financials",
  "8k": "screen_recent_8k_events",
  lei: "verify_lei_entity",
};

export interface CliIo extends ToolExecutionOptions {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readFile: (path: string) => Promise<string>;
  stdinLines?: () => AsyncIterable<string> | Iterable<string>;
}

const USAGE_TEXT = `EdgarPulse MCP CLI v${SERVER_INFO.version}

Usage:
  edgarpulse run <tool> (--json '<json>' | --input <file.json>) [--pretty]
  edgarpulse mcp-stdio
  edgarpulse list-tools
  edgarpulse openapi [--server <url>]

Tools:
  lookup_company_filings  (alias: filings)
  extract_xbrl_financials (alias: financials)
  screen_recent_8k_events (alias: 8k)
  verify_lei_entity       (alias: lei)

Exit codes:
  0  Receipt status pass
  1  Receipt status fail or partial
  2  Usage, input, or upstream error
`;

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  const usageError = (message: string): number => {
    io.stderr(`Error: ${message}\n`);
    return 2;
  };

  if (!command || command === "-h" || command === "--help" || command === "help") {
    io.stdout(USAGE_TEXT);
    return 0;
  }
  if (command === "list-tools") {
    io.stdout(`${JSON.stringify(TOOL_DEFINITIONS, null, 2)}\n`);
    return 0;
  }
  if (command === "openapi") {
    if (rest.length > 0 && (rest[0] !== "--server" || !rest[1] || rest.length > 2)) {
      return usageError("openapi accepts only --server <url>.");
    }
    io.stdout(`${JSON.stringify(buildOpenApiDocument(rest[1] ?? "http://localhost:8787"), null, 2)}\n`);
    return 0;
  }
  if (command === "mcp-stdio") {
    await processMcpStdioLines((io.stdinLines ?? readStdinLines)(), (line) => io.stdout(`${line}\n`), io);
    return 0;
  }
  if (command !== "run") {
    return usageError(`unknown command '${command}'. Run 'edgarpulse --help' for usage.`);
  }

  const rawTool = rest[0];
  if (!rawTool) return usageError("missing tool name.");
  const alias = Object.hasOwn(TOOL_ALIASES, rawTool) ? TOOL_ALIASES[rawTool] : undefined;
  const toolName = isEdgarPulseToolName(rawTool) ? rawTool : alias;
  if (!toolName) return usageError(`unknown tool '${rawTool}'.`);

  let inputPath: string | undefined;
  let inlineJson: string | undefined;
  let pretty = false;
  for (let i = 1; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--pretty") {
      pretty = true;
    } else if (flag === "--input" || flag === "--json") {
      const value = rest[++i];
      if (value === undefined) return usageError(`${flag} requires a value.`);
      if (flag === "--input") inputPath = value;
      else inlineJson = value;
    } else {
      return usageError(`unrecognized flag '${flag}'.`);
    }
  }
  if ((inputPath === undefined) === (inlineJson === undefined)) {
    return usageError("specify exactly one of --input <file.json> or --json '<json>'.");
  }

  let args: unknown;
  try {
    args = JSON.parse(inputPath !== undefined ? await io.readFile(inputPath) : inlineJson!);
  } catch (error) {
    return usageError(`could not read input JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const receipt = await runTool(toolName, args, io);
    io.stdout(`${JSON.stringify(receipt, null, pretty ? 2 : 0)}\n`);
    return receipt.status === "pass" ? 0 : 1;
  } catch (error) {
    if (error instanceof EdgarPulseError) {
      io.stderr(`Error [${error.code}]: ${error.message}\n`);
      return 2;
    }
    io.stderr(`Unexpected error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

export async function processMcpStdioLines(
  lines: AsyncIterable<string> | Iterable<string>,
  writeLine: (line: string) => void,
  options: ToolExecutionOptions = {},
): Promise<void> {
  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeLine(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: line is not valid JSON" } }),
      );
      continue;
    }

    const response = await handleMcpRequest(parsed, {
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      timeoutMs: options.timeoutMs,
    });
    if (response !== null) {
      writeLine(JSON.stringify(response));
    }
  }
}

async function* readStdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = Bun.stdin.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        yield buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (buffer.trim()) yield buffer;
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readFile: (path) => Bun.file(path).text(),
  });
}
