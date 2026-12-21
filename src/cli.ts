#!/usr/bin/env node
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  addStatus,
  callRemoteMcpTool,
  CURRENT_SCHEMA_VERSION,
  createTodo,
  convertNextSteps,
  currentWithOpenWork,
  databasePath,
  openWork,
  listTodos,
  updateTodo,
  at,
  history,
  importLedger,
  exportLedger,
  changeCompletion,
  type CompletionEvent,
  type CurrentStatusEntry,
  type OpenWorkItem,
  type ProjectMetadata,
  type Source,
  type StatusEntry,
  type Todo,
  listProjects,
  openLedger,
  parsePositiveIntSetting,
  parseTime,
  type ProjectOverview,
  type ProjectStatus,
  setProjectMetadata,
  sources,
  startServer,
  startMcpHttpServer,
  statuses,
  runMcpRemote,
  runMcpStdio,
  validateMcpToken,
  validateRemoteUrl,
  ValidationError,
} from "./index.js";

type Flags = Record<string, string | string[] | boolean>;
const booleanFlags = new Set([
  "json",
  "clear-description",
  "clear-notes",
  "clear-content",
  "clear-start-at",
  "clear-due-at",
  "open",
  "no-open",
  "help",
  "version",
  "replace-next",
  "all",
  "stdio",
  "http",
  "init",
]);
const repeats = new Set([
  "next",
  "next-todo",
  "blocker",
  "decision",
  "tag",
  "completes",
  "done-todo",
  "cancel-todo",
]);

function parse(argv: string[]): { command: string[]; flags: Flags } {
  const command: string[] = [];
  const flags: Flags = Object.create(null) as Flags;
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const token =
      raw === "-h"
        ? "--help"
        : raw === "-v" || raw === "-V"
          ? "--version"
          : raw;
    if (!token.startsWith("--")) {
      command.push(token);
      continue;
    }
    const key = token.slice(2);
    if (booleanFlags.has(key)) {
      if (flags[key] !== undefined)
        throw new ValidationError(`--${key} may only be supplied once`);
      flags[key] = true;
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--"))
      throw new ValidationError(`--${key} requires a value`);
    if (repeats.has(key))
      flags[key] = [...((flags[key] as string[] | undefined) ?? []), value];
    else if (flags[key] !== undefined)
      throw new ValidationError(`--${key} may only be supplied once`);
    else flags[key] = value;
  }
  return { command, flags };
}

const allowedFlags = new Map<string, ReadonlySet<string>>([
  [
    "add",
    new Set([
      "project",
      "status",
      "summary",
      "description",
      "notes",
      "progress",
      "blocker",
      "next",
      "next-todo",
      "replace-next",
      "done-todo",
      "cancel-todo",
      "decision",
      "tag",
      "at",
      "source",
      "external-ref",
      "completes",
      "json",
    ]),
  ],
  [
    "todo-add",
    new Set([
      "title",
      "project",
      "entry",
      "content",
      "start-at",
      "due-at",
      "json",
    ]),
  ],
  ["todos", new Set(["project", "status", "json"])],
  ["next", new Set(["project", "json"])],
  ["todo-convert", new Set(["entry", "index", "project", "all", "json"])],
  [
    "todo-update",
    new Set([
      "uid",
      "status",
      "project",
      "title",
      "content",
      "start-at",
      "due-at",
      "clear-content",
      "clear-start-at",
      "clear-due-at",
      "json",
    ]),
  ],
  ["complete", new Set(["entry", "by", "reason", "source", "json"])],
  ["revoke-completion", new Set(["entry", "by", "reason", "source", "json"])],
  ["import", new Set(["file", "json"])],
  ["current", new Set(["project", "json"])],
  ["projects", new Set(["query", "json"])],
  ["list", new Set(["query", "json"])],
  [
    "set-project",
    new Set([
      "project",
      "display-name",
      "description",
      "notes",
      "clear-description",
      "clear-notes",
      "json",
    ]),
  ],
  [
    "history",
    new Set(["project", "since", "until", "limit", "offset", "json"]),
  ],
  ["at", new Set(["project", "at", "json"])],
  ["export", new Set(["project", "format"])],
  ["migrate", new Set(["json"])],
  ["mcp", new Set(["stdio", "http", "remote", "host", "port", "init", "json"])],
  ["serve", new Set(["port", "host", "open", "no-open", "json"])],
]);

const commandHelp: Record<string, [string, string]> = {
  next: ["List all open work, pinned first", "[--project <name>] [--json]"],
  "todo-convert": [
    "Convert legacy next steps without appending a snapshot",
    "--entry <id-or-uid> --index <n> | --project <name> | --all [--json]",
  ],
  "todo-add": [
    "Create an independent or linked Todo",
    "--title <text> [--project <name>] [--entry <uid>] [--content <text>] [--start-at <iso-time>] [--due-at <iso-time>] [--json]",
  ],
  todos: [
    "List Todos",
    "[--project <name>] [--status open|completed|cancelled] [--json]",
  ],
  "todo-update": [
    "Edit Todo wording, schedule, status, or project",
    "--uid <uuid> [--title <text>] [--content <text> | --clear-content] [--start-at <iso-time> | --clear-start-at] [--due-at <iso-time> | --clear-due-at] [--status open|completed|cancelled] [--project <name>] [--json]",
  ],
  add: [
    "Append a status snapshot",
    "--project <name> --summary <text> [--next <text> | --next-todo <uid>] [--replace-next] [--done-todo <uid>] [--cancel-todo <uid>] [options]",
  ],
  complete: [
    "Link a completed activity to its follow-up",
    "--entry <id-or-uid> --by <id-or-uid> [options]",
  ],
  "revoke-completion": [
    "Revoke an activity completion link",
    "--entry <id-or-uid> --by <id-or-uid> [options]",
  ],
  import: [
    "Import a JSON or JSONL ledger",
    "<file> [--json] | --file <path> [--json]",
  ],
  current: [
    "Show the latest status of each project",
    "[--project <name>] [--json]",
  ],
  projects: ["List or search projects", "[--query <text>] [--json]"],
  list: ["Alias for projects", "[--query <text>] [--json]"],
  "set-project": ["Update project metadata", "--project <name> [options]"],
  history: [
    "Show status history, newest first",
    "[--project <name>] [options]",
  ],
  at: [
    "Show a project's status at a time",
    "--project <name> --at <ISO-timestamp> [--json]",
  ],
  export: [
    "Export a portable ledger",
    "[--project <name>] [--format json|jsonl]",
  ],
  migrate: [
    "Apply pending schema migrations to an existing ledger",
    "[--json]",
  ],
  mcp: [
    "Start the MCP server (stdio/http) or remote stdio bridge",
    "[--stdio] [--init] | --http [--host <address>] [--port <number>] [--init] [--json] | --remote <url>",
  ],
  serve: [
    "Start the local web dashboard",
    "[--port <number>] [--host <address>] [--no-open] [--json]",
  ],
};

const readOnlyActions = new Set([
  "next",
  "current",
  "todos",
  "projects",
  "list",
  "history",
  "at",
  "export",
]);

function help(action?: string): string {
  if (action) {
    const [description, usage] = commandHelp[action];
    const options = [...allowedFlags.get(action)!].map(
      (key) =>
        `  --${key}${booleanFlags.has(key) ? "" : " <value>"}${repeats.has(key) ? " (repeatable)" : ""}`,
    );
    const todoHelp = [
      "todo-add",
      "todo-update",
      "todos",
      "next",
      "current",
    ].includes(action)
      ? "\nFull Todo metadata is available in --json; next/current/todos text appends [due <UTC>] when dated. startAt is an optional planned start, dueAt an optional deadline; both default to null (no inferred dates). Use explicit-zone ISO timestamps with seconds, no fractions; output is UTC. When both exist, start must not exceed due. Content is multiline plain text, at most 8000 code units; blank becomes null. Empty --content is an error; use --clear-content on update. Omitted update fields are unchanged; --clear-* clears a field and conflicts with its value flag. Edits preserve UID and pins. Values beginning with -- are not supported.\n"
      : "";
    return `Usage: pmgr ${action} ${usage}\n\n${description}\n\nOptions:\n${options.join("\n")}\n  -h, --help  Show this help\n${todoHelp}`;
  }
  return `Usage: pmgr <command> [options]
       pmgr status <command> [options]

Local-first project status ledger with append-only history and mutable Todos.

Commands:
${Object.entries(commandHelp)
  .map(([name, [description]]) => `  ${name.padEnd(20)}${description}`)
  .join("\n")}
  help [command]      Show general or command help
  version             Show the installed package version

Options:
  -h, --help          Show help (also supported after a command)
  -v, -V, --version   Show the installed package version

Environment:
  PMGR_DB_PATH        SQLite path (default: ~/.local/share/project-mgr/project-mgr.sqlite)
  PMGR_REMOTE_URL     Remote MCP HTTP endpoint (e.g., http://192.168.x.x:3100/mcp)
  PMGR_MCP_TOKEN      Bearer token for PMGR_REMOTE_URL or pmgr mcp
  PMGR_CONFIG_PATH    Config env file path (default: ~/.config/project-mgr/config.env)

Examples (write commands update the currently selected ledger):
  pmgr add --project demo --status active --summary "Work started"
  pmgr current --json
  pmgr help history
`;
}

function validateInvocation(command: string[], flags: Flags): string {
  const statusCommand = command[0] === "status";
  const action = command[statusCommand ? 1 : 0];
  const allowed =
    typeof action === "string" ? allowedFlags.get(action) : undefined;
  if (typeof action !== "string" || !allowed)
    throw new ValidationError(
      "usage: pmgr <add|next|todo-add|todos|todo-update|todo-convert|complete|revoke-completion|import|current|projects|list|set-project|history|at|export|migrate|mcp|serve> (or: pmgr status <action>)",
    );
  const positional = command.slice(statusCommand ? 2 : 1);
  if (action === "import") {
    if (positional.length > 1)
      throw new ValidationError("import accepts at most one file argument");
    if (positional.length === 1 && flags.file !== undefined)
      throw new ValidationError(
        "import file must be positional or --file, not both",
      );
  } else if (positional.length) {
    throw new ValidationError(`${action} does not accept positional arguments`);
  }
  for (const key of Object.keys(flags))
    if (!allowed.has(key))
      throw new ValidationError(`unknown flag for ${action}: --${key}`);
  if (action === "mcp") {
    const modeCount = [
      flags.stdio === true,
      flags.http === true,
      flags.remote !== undefined,
    ].filter(Boolean).length;
    if (modeCount > 1)
      throw new ValidationError(
        "mcp accepts at most one of --stdio, --http, or --remote",
      );
    if (flags.remote !== undefined && flags.init === true)
      throw new ValidationError("mcp --remote cannot be combined with --init");
    if (
      flags.http !== true &&
      (flags.host !== undefined ||
        flags.port !== undefined ||
        flags.json === true)
    )
      throw new ValidationError(
        "--host, --port, and --json are only supported with mcp --http",
      );
  }
  return action;
}

function stringFlag(
  flags: Flags,
  name: string,
  required = false,
): string | undefined {
  const value = flags[name];
  if (required && typeof value !== "string")
    throw new ValidationError(`--${name} is required`);
  return typeof value === "string" ? value : undefined;
}

function nullableTodoFlag(
  flags: Flags,
  name: string,
): string | null | undefined {
  if (flags[`clear-${name}`] === true) {
    if (flags[name] !== undefined)
      throw new ValidationError(
        `cannot specify both --${name} and --clear-${name}`,
      );
    return null;
  }
  return stringFlag(flags, name);
}

function listFlag(flags: Flags, name: string): string[] {
  return (flags[name] as string[] | undefined) ?? [];
}
function numberFlag(flags: Flags, name: string, fallback: number): number {
  const value = stringFlag(flags, name);
  if (!value) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0)
    throw new ValidationError(`--${name} must be a non-negative integer`);
  return number;
}

function output(
  value: unknown,
  json: boolean,
  write: (text: string) => void,
): void {
  if (json) write(`${JSON.stringify(value)}\n`);
  else if (Array.isArray(value)) {
    const rows = value
      .map(
        (entry) =>
          `${entry.project}\t${entry.effectiveStatus ?? entry.status}\t${entry.occurredAt}\t${entry.summary}${entry.completedBy ? ` (completed by #${entry.completedBy.id}; original: ${entry.status})` : ""}${entry.openWork ? entry.openWork.map((item: { title: string; pinned: boolean; dueAt?: string | null }) => `\n  - ${item.title}${item.pinned ? " [pinned]" : ""}${item.dueAt ? ` [due ${item.dueAt}]` : ""}`).join("") : ""}`,
      )
      .join("\n");
    write(`${rows || "No entries found."}\n`);
  } else write(`${JSON.stringify(value, null, 2)}\n`);
}

function formatProjectOverview(item: ProjectOverview): string {
  const lines = [`${item.project}\t${item.displayName}`];
  if (item.description) lines.push(`  Description: ${item.description}`);
  if (item.notes) lines.push(`  Notes: ${item.notes}`);
  if (item.latestStatus) {
    lines.push(
      `  Latest Status: ${item.latestStatus.status}\t${item.latestStatus.occurredAt}\t${item.latestStatus.summary}`,
    );
  } else {
    lines.push(`  Latest Status: (none)`);
  }
  return lines.join("\n");
}

function outputProjects(
  items: ProjectOverview[],
  json: boolean,
  write: (text: string) => void,
): void {
  if (json) write(`${JSON.stringify(items)}\n`);
  else if (items.length === 0) write("No projects found.\n");
  else write(`${items.map(formatProjectOverview).join("\n")}\n`);
}

function outputNext(
  items: OpenWorkItem[],
  json: boolean,
  write: (text: string) => void,
): void {
  if (json) output(items, true, write);
  else
    write(
      items.length
        ? items
            .map(
              (item) =>
                `${item.project ?? "-"}\t${item.kind === "todo" ? item.uid : `${item.entryUid}#${item.stepIndex}`}\t${item.pinned ? "pinned" : "-"}\t${item.title}${item.kind === "todo" && item.dueAt ? ` [due ${item.dueAt}]` : ""}`,
            )
            .join("\n") + "\n"
        : "No open work.\n",
    );
}

function outputConvertedTodos(
  todos: Todo[],
  json: boolean,
  write: (text: string) => void,
): void {
  if (json) output(todos, true, write);
  else
    write(
      todos
        .map(
          (todo) =>
            `${todo.uid}\t${todo.status}\t${todo.project}\t${todo.title}`,
        )
        .join("\n") + "\n",
    );
}

function outputTodos(
  todos: Todo[],
  json: boolean,
  write: (text: string) => void,
): void {
  if (json) output(todos, true, write);
  else
    write(
      todos
        .map(
          (t) =>
            `${t.uid}\t${t.status}\t${t.project ?? "-"}\t${t.title}${t.dueAt ? ` [due ${t.dueAt}]` : ""}`,
        )
        .join("\n") + "\n",
    );
}

const MAX_CONFIG_FILE_BYTES = 65_536;
const configAllowedKeys = new Set([
  "PMGR_REMOTE_URL",
  "PMGR_MCP_TOKEN",
  "PMGR_MCP_MAX_RESPONSE_BYTES",
  "PMGR_DB_PATH",
]);
const localOnlyActions = new Set(["import", "export", "migrate", "serve"]);

type CliConfigEntries = Partial<
  Record<
    | "PMGR_REMOTE_URL"
    | "PMGR_MCP_TOKEN"
    | "PMGR_MCP_MAX_RESPONSE_BYTES"
    | "PMGR_DB_PATH",
    string
  >
>;

type CliTarget =
  | { mode: "local"; dbPath?: string }
  | {
      mode: "remote";
      url: string;
      token: string | null;
      maxResponseBytes?: number;
    };

function defaultConfigPath(): string {
  return resolve(homedir(), ".config", "project-mgr", "config.env");
}

function readErrnoCode(error: unknown): string {
  const code =
    error && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && code ? code : "IO_ERROR";
}

export function readBoundedConfigBuffer(
  fd: number,
  configPath: string,
  readChunk: typeof readSync = readSync,
): Buffer {
  let stat: ReturnType<typeof fstatSync>;
  try {
    stat = fstatSync(fd);
  } catch (error) {
    throw new ValidationError(
      `Cannot read project-mgr config at ${configPath} (${readErrnoCode(error)})`,
    );
  }
  if (!stat.isFile()) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: not a regular file`,
    );
  }
  if (stat.size > MAX_CONFIG_FILE_BYTES) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: exceeds 64 KiB limit`,
    );
  }
  const buffer = Buffer.allocUnsafe(MAX_CONFIG_FILE_BYTES + 1);
  let total = 0;
  while (total <= MAX_CONFIG_FILE_BYTES) {
    let bytesRead: number;
    try {
      bytesRead = readChunk(
        fd,
        buffer,
        total,
        MAX_CONFIG_FILE_BYTES + 1 - total,
        null,
      );
    } catch (error) {
      throw new ValidationError(
        `Cannot read project-mgr config at ${configPath} (${readErrnoCode(error)})`,
      );
    }
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > MAX_CONFIG_FILE_BYTES) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: exceeds 64 KiB limit`,
    );
  }
  return buffer.subarray(0, total);
}

function parseConfigFileContent(
  rawBytes: Buffer,
  configPath: string,
): CliConfigEntries {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: invalid UTF-8`,
    );
  }
  const entries: CliConfigEntries = Object.create(null) as CliConfigEntries;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const lineNo = index + 1;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) {
      throw new ValidationError(
        `Invalid project-mgr config at ${configPath} line ${lineNo}: missing '='`,
      );
    }
    const key = line.slice(0, eqIndex).trim();
    if (!key) {
      throw new ValidationError(
        `Invalid project-mgr config at ${configPath} line ${lineNo}: empty key`,
      );
    }
    if (!configAllowedKeys.has(key)) {
      throw new ValidationError(
        `Invalid project-mgr config at ${configPath} line ${lineNo}: unknown key`,
      );
    }
    const typedKey = key as keyof CliConfigEntries;
    if (entries[typedKey] !== undefined) {
      throw new ValidationError(
        `Invalid project-mgr config at ${configPath} line ${lineNo}: duplicate key`,
      );
    }
    const rawValue = line.slice(eqIndex + 1).trim();
    let value: string;
    if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
      const quote = rawValue[0];
      if (rawValue.length < 2 || !rawValue.endsWith(quote)) {
        throw new ValidationError(
          `Invalid project-mgr config at ${configPath} line ${lineNo}: unclosed quote`,
        );
      }
      value = rawValue.slice(1, -1);
    } else {
      value = rawValue;
    }
    if (!value.trim()) {
      throw new ValidationError(
        `Invalid project-mgr config at ${configPath} line ${lineNo}: empty value`,
      );
    }
    entries[typedKey] = value;
  }

  if (
    entries.PMGR_DB_PATH !== undefined &&
    entries.PMGR_REMOTE_URL !== undefined
  ) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: cannot set both PMGR_DB_PATH and PMGR_REMOTE_URL`,
    );
  }
  if (
    entries.PMGR_REMOTE_URL === undefined &&
    (entries.PMGR_MCP_TOKEN !== undefined ||
      entries.PMGR_MCP_MAX_RESPONSE_BYTES !== undefined)
  ) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: PMGR_MCP_TOKEN and PMGR_MCP_MAX_RESPONSE_BYTES require PMGR_REMOTE_URL`,
    );
  }
  if (entries.PMGR_DB_PATH !== undefined && !isAbsolute(entries.PMGR_DB_PATH)) {
    throw new ValidationError(
      `Invalid project-mgr config at ${configPath}: PMGR_DB_PATH must be an absolute path`,
    );
  }
  return entries;
}

function loadConfigFile(
  configPath: string,
  required: boolean,
): CliConfigEntries | null {
  const openFlags =
    constants.O_RDONLY |
    /* c8 ignore next */ (constants.O_NONBLOCK ?? 0) |
    /* c8 ignore next */ (constants.O_NOCTTY ?? 0);
  let fd: number;
  try {
    fd = openSync(configPath, openFlags);
  } catch (error) {
    const code = readErrnoCode(error);
    if (!required && code === "ENOENT") {
      // A dangling config symlink is a broken configuration, not an absent
      // configuration. Falling back could direct a write to the local ledger.
      if (lstatSync(configPath, { throwIfNoEntry: false }) === undefined)
        return null;
    }
    throw new ValidationError(
      `Cannot read project-mgr config at ${configPath} (${code})`,
    );
  }
  try {
    const rawBytes = readBoundedConfigBuffer(fd, configPath);
    return parseConfigFileContent(rawBytes, configPath);
  } finally {
    closeSync(fd);
  }
}

function resolveCliTarget(): CliTarget {
  const envDbPath = process.env.PMGR_DB_PATH;
  const envRemoteUrl = process.env.PMGR_REMOTE_URL;
  if (envDbPath !== undefined && envRemoteUrl !== undefined) {
    throw new ValidationError(
      "cannot set both PMGR_DB_PATH and PMGR_REMOTE_URL",
    );
  }
  if (envDbPath !== undefined) {
    return { mode: "local" };
  }
  if (envRemoteUrl !== undefined) {
    if (!envRemoteUrl.trim()) {
      throw new ValidationError("PMGR_REMOTE_URL must be a non-empty string");
    }
    validateRemoteUrl(envRemoteUrl);
    const envToken = process.env.PMGR_MCP_TOKEN;
    const envMaxRaw = process.env.PMGR_MCP_MAX_RESPONSE_BYTES;
    return {
      mode: "remote",
      url: envRemoteUrl,
      token: envToken !== undefined ? validateMcpToken(envToken, false) : null,
      ...(envMaxRaw !== undefined
        ? {
            maxResponseBytes: parsePositiveIntSetting(
              envMaxRaw,
              "PMGR_MCP_MAX_RESPONSE_BYTES",
            ),
          }
        : {}),
    };
  }

  const envConfigPath = process.env.PMGR_CONFIG_PATH;
  if (envConfigPath !== undefined && !envConfigPath.trim()) {
    throw new ValidationError("PMGR_CONFIG_PATH must be a non-empty string");
  }
  const configPath =
    envConfigPath !== undefined ? resolve(envConfigPath) : defaultConfigPath();
  const config = loadConfigFile(configPath, envConfigPath !== undefined);
  if (!config) {
    return { mode: "local" };
  }
  if (config.PMGR_REMOTE_URL !== undefined) {
    validateRemoteUrl(config.PMGR_REMOTE_URL);
    return {
      mode: "remote",
      url: config.PMGR_REMOTE_URL,
      token:
        config.PMGR_MCP_TOKEN !== undefined
          ? validateMcpToken(config.PMGR_MCP_TOKEN, false)
          : null,
      ...(config.PMGR_MCP_MAX_RESPONSE_BYTES !== undefined
        ? {
            maxResponseBytes: parsePositiveIntSetting(
              config.PMGR_MCP_MAX_RESPONSE_BYTES,
              "PMGR_MCP_MAX_RESPONSE_BYTES",
            ),
          }
        : {}),
    };
  }
  if (config.PMGR_DB_PATH !== undefined) {
    return { mode: "local", dbPath: config.PMGR_DB_PATH };
  }
  return { mode: "local" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isStringList(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isTodoStatus(value: unknown): value is Todo["status"] {
  return value === "open" || value === "completed" || value === "cancelled";
}

function isSource(value: unknown): value is Source {
  return (
    typeof value === "string" && (sources as readonly string[]).includes(value)
  );
}

function isProjectStatus(value: unknown): value is ProjectStatus {
  return (
    typeof value === "string" && (statuses as readonly string[]).includes(value)
  );
}

function isStatusEntry(value: unknown): value is StatusEntry {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === "number" &&
    Number.isInteger(value.id) &&
    isNonEmptyString(value.uid) &&
    isNonEmptyString(value.project) &&
    isProjectStatus(value.status) &&
    isNonEmptyString(value.summary) &&
    isNonEmptyString(value.occurredAt) &&
    isNonEmptyString(value.recordedAt) &&
    isSource(value.source) &&
    isStringList(value.blockers) &&
    isStringList(value.nextSteps) &&
    isStringList(value.decisions) &&
    isStringList(value.tags) &&
    isOptionalString(value.progress) &&
    isOptionalString(value.externalRef) &&
    isOptionalString(value.nextStepsSourceUid) &&
    (value.nextTodoUids === undefined || isStringList(value.nextTodoUids)) &&
    (value.nextTodos === undefined ||
      (Array.isArray(value.nextTodos) &&
        value.nextTodos.every(
          (todo: unknown) =>
            isPlainObject(todo) &&
            isNonEmptyString(todo.uid) &&
            isNonEmptyString(todo.title) &&
            isTodoStatus(todo.status) &&
            isNullableString(todo.project),
        ))) &&
    (value.effectiveStatus === undefined ||
      isProjectStatus(value.effectiveStatus)) &&
    (value.isCurrent === undefined || typeof value.isCurrent === "boolean") &&
    (value.openWork === undefined ||
      (Array.isArray(value.openWork) &&
        value.openWork.every(isOpenWorkItem))) &&
    (value.completedBy === undefined ||
      (isPlainObject(value.completedBy) &&
        typeof value.completedBy.id === "number" &&
        Number.isInteger(value.completedBy.id) &&
        isNonEmptyString(value.completedBy.uid) &&
        isNonEmptyString(value.completedBy.summary) &&
        isNonEmptyString(value.completedBy.occurredAt) &&
        isNonEmptyString(value.completedBy.recordedAt)))
  );
}

function isOpenWorkItem(value: unknown): value is OpenWorkItem {
  if (!isPlainObject(value)) return false;
  if (!isNonEmptyString(value.title) || typeof value.pinned !== "boolean") {
    return false;
  }
  if (value.kind === "todo") {
    return (
      isNonEmptyString(value.uid) &&
      isNullableString(value.project) &&
      isNullableString(value.entryUid) &&
      isNullableString(value.startAt) &&
      isNullableString(value.dueAt) &&
      isNullableString(value.content) &&
      (value.pinned ? isIndex(value.pinIndex) : value.pinIndex === null) &&
      isNonEmptyString(value.createdAt)
    );
  }
  if (value.kind === "legacy-step") {
    return (
      isNonEmptyString(value.project) &&
      isNonEmptyString(value.entryUid) &&
      isIndex(value.stepIndex) &&
      value.pinned === true &&
      isIndex(value.pinIndex)
    );
  }
  return false;
}

function isCurrentStatusEntry(value: unknown): value is CurrentStatusEntry {
  if (!isStatusEntry(value) || !isProjectStatus(value.effectiveStatus)) {
    return false;
  }
  const openWorkValue = (value as Record<string, unknown>).openWork;
  return Array.isArray(openWorkValue) && openWorkValue.every(isOpenWorkItem);
}

function isProjectMetadata(value: unknown): value is ProjectMetadata {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.project) &&
    typeof value.displayName === "string" &&
    isNonEmptyString(value.createdAt) &&
    (value.description === undefined ||
      typeof value.description === "string") &&
    (value.notes === undefined || typeof value.notes === "string")
  );
}

function isProjectOverview(value: unknown): value is ProjectOverview {
  if (!isProjectMetadata(value)) return false;
  const latestStatus = (value as Record<string, unknown>).latestStatus;
  return latestStatus === undefined || isStatusEntry(latestStatus);
}

function isTodo(value: unknown): value is Todo {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.uid) &&
    isNonEmptyString(value.title) &&
    isTodoStatus(value.status) &&
    isNullableString(value.project) &&
    isNullableString(value.entryUid) &&
    (value.stepIndex === null || isIndex(value.stepIndex)) &&
    isNullableString(value.startAt) &&
    isNullableString(value.dueAt) &&
    isNullableString(value.content) &&
    isNonEmptyString(value.createdAt) &&
    isNullableString(value.completedAt)
  );
}

function isCompletionEvent(value: unknown): value is CompletionEvent {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.uid) &&
    isNonEmptyString(value.targetUid) &&
    isNonEmptyString(value.byUid) &&
    isNullableString(value.previousUid) &&
    (value.action === "complete" || value.action === "revoke") &&
    isNonEmptyString(value.recordedAt) &&
    isSource(value.source) &&
    isOptionalString(value.reason)
  );
}

function requireValid<T>(
  guard: (value: unknown) => value is T,
): (value: unknown) => T {
  return (value: unknown): T => {
    if (!guard(value)) {
      throw new ValidationError("invalid remote response");
    }
    return value;
  };
}

function requireValidArray<T>(
  guard: (value: unknown) => value is T,
): (value: unknown) => T[] {
  return (value: unknown): T[] => {
    if (!Array.isArray(value) || !value.every(guard)) {
      throw new ValidationError("invalid remote response");
    }
    return value;
  };
}

function definedArgs(
  entries: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

async function runRemoteAction(
  target: Extract<CliTarget, { mode: "remote" }>,
  action: string,
  flags: Flags,
  json: boolean,
  write: (text: string) => void,
): Promise<void> {
  if (localOnlyActions.has(action)) {
    throw new ValidationError(
      `${action} is a local-ledger command and cannot run in remote mode. Run it on the ledger host or set PMGR_DB_PATH to target a local SQLite database.`,
    );
  }
  const invoke = <T>(
    toolName: string,
    args: Record<string, unknown>,
    mutating: boolean,
    validateResult: (value: unknown) => T,
  ): Promise<T> =>
    callRemoteMcpTool({
      url: target.url,
      token: target.token,
      maxResponseBytes: target.maxResponseBytes,
      toolName,
      args: definedArgs(args),
      mutating,
      validateResult,
    });

  switch (action) {
    case "next": {
      const items = await invoke(
        "list_open_work",
        { project: stringFlag(flags, "project") },
        false,
        requireValidArray(isOpenWorkItem),
      );
      outputNext(items, json, write);
      break;
    }
    case "todo-convert": {
      const todos = await invoke(
        "convert_next_step",
        {
          entry: stringFlag(flags, "entry"),
          index:
            flags.index !== undefined
              ? numberFlag(flags, "index", 0)
              : undefined,
          project: stringFlag(flags, "project"),
          ...(flags.all === true ? { all: true } : {}),
        },
        true,
        requireValidArray(isTodo),
      );
      outputConvertedTodos(todos, json, write);
      break;
    }
    case "todo-add": {
      const todo = await invoke(
        "create_todo",
        {
          title: stringFlag(flags, "title", true),
          project: stringFlag(flags, "project"),
          entryUid: stringFlag(flags, "entry"),
          content: stringFlag(flags, "content"),
          startAt: stringFlag(flags, "start-at"),
          dueAt: stringFlag(flags, "due-at"),
        },
        true,
        requireValid(isTodo),
      );
      output(todo, json, write);
      break;
    }
    case "todos": {
      const status = stringFlag(flags, "status");
      if (
        status !== undefined &&
        status !== "open" &&
        status !== "completed" &&
        status !== "cancelled"
      ) {
        throw new ValidationError(
          "--status must be open, completed, or cancelled",
        );
      }
      const todos = await invoke(
        "list_todos",
        { project: stringFlag(flags, "project"), status },
        false,
        requireValidArray(isTodo),
      );
      outputTodos(todos, json, write);
      break;
    }
    case "todo-update": {
      const todo = await invoke(
        "update_todo",
        {
          uid: stringFlag(flags, "uid", true),
          title: stringFlag(flags, "title"),
          content: nullableTodoFlag(flags, "content"),
          startAt: nullableTodoFlag(flags, "start-at"),
          dueAt: nullableTodoFlag(flags, "due-at"),
          status: stringFlag(flags, "status"),
          project: stringFlag(flags, "project"),
        },
        true,
        requireValid(isTodo),
      );
      output(todo, json, write);
      break;
    }
    case "add": {
      const project = stringFlag(flags, "project", true) as string;
      const summary = stringFlag(flags, "summary", true) as string;
      if (flags.description !== undefined || flags.notes !== undefined) {
        throw new ValidationError(
          "--description and --notes are not supported on pmgr add in remote mode; use pmgr set-project instead",
        );
      }
      const next = listFlag(flags, "next");
      const nextTodo = listFlag(flags, "next-todo");
      if (next.length > 0 && nextTodo.length > 0) {
        throw new ValidationError("cannot combine --next and --next-todo");
      }
      const rawStatus = stringFlag(flags, "status");
      const status =
        rawStatus === undefined
          ? "completed"
          : rawStatus.trim().toLowerCase() === "done"
            ? "completed"
            : rawStatus;
      const entry = await invoke(
        "add_status",
        {
          project,
          status,
          summary,
          progress: stringFlag(flags, "progress"),
          blockers: listFlag(flags, "blocker"),
          nextSteps: nextTodo.length > 0 ? undefined : next,
          nextTodoUids: nextTodo.length > 0 ? nextTodo : undefined,
          nextMode: flags["replace-next"] === true ? "replace" : "carry",
          doneTodoUids: listFlag(flags, "done-todo"),
          cancelTodoUids: listFlag(flags, "cancel-todo"),
          decisions: listFlag(flags, "decision"),
          tags: listFlag(flags, "tag"),
          occurredAt: stringFlag(flags, "at"),
          source: stringFlag(flags, "source") ?? "human",
          externalRef: stringFlag(flags, "external-ref"),
          completes: listFlag(flags, "completes"),
        },
        true,
        (value: unknown): StatusEntry => {
          if (
            !isPlainObject(value) ||
            !isStatusEntry(value.entry) ||
            typeof value.inserted !== "boolean"
          ) {
            throw new ValidationError("invalid remote response");
          }
          return value.entry;
        },
      );
      output(entry, json, write);
      break;
    }
    case "complete":
    case "revoke-completion": {
      const entry = stringFlag(flags, "entry", true) as string;
      const by = stringFlag(flags, "by", true) as string;
      const reason =
        action === "revoke-completion"
          ? stringFlag(flags, "reason", true)
          : stringFlag(flags, "reason");
      const event = await invoke(
        action === "complete" ? "complete_entry" : "revoke_completion",
        {
          entry,
          by,
          reason,
          source: stringFlag(flags, "source") ?? "human",
        },
        true,
        requireValid(isCompletionEvent),
      );
      output(event, json, write);
      break;
    }
    case "current": {
      const entries = await invoke(
        "get_current",
        { project: stringFlag(flags, "project") },
        false,
        requireValidArray(isCurrentStatusEntry),
      );
      output(entries, json, write);
      break;
    }
    case "projects":
    case "list": {
      const projects = await invoke(
        "list_projects",
        { query: stringFlag(flags, "query") },
        false,
        requireValidArray(isProjectOverview),
      );
      outputProjects(projects, json, write);
      break;
    }
    case "set-project": {
      const project = stringFlag(flags, "project", true) as string;
      const displayName = stringFlag(flags, "display-name");
      let description: string | null | undefined = undefined;
      if (flags["clear-description"] === true) {
        if (flags.description !== undefined) {
          throw new ValidationError(
            "cannot specify both --description and --clear-description",
          );
        }
        description = null;
      } else if (flags.description !== undefined) {
        description = stringFlag(flags, "description");
      }
      let notes: string | null | undefined = undefined;
      if (flags["clear-notes"] === true) {
        if (flags.notes !== undefined) {
          throw new ValidationError(
            "cannot specify both --notes and --clear-notes",
          );
        }
        notes = null;
      } else if (flags.notes !== undefined) {
        notes = stringFlag(flags, "notes");
      }
      const metadata = await invoke(
        "set_project",
        { project, displayName, description, notes },
        true,
        requireValid(isProjectMetadata),
      );
      output(metadata, json, write);
      break;
    }
    case "history": {
      const sinceRaw = stringFlag(flags, "since");
      const untilRaw = stringFlag(flags, "until");
      const entries = await invoke(
        "get_history",
        {
          project: stringFlag(flags, "project"),
          since:
            sinceRaw !== undefined ? parseTime(sinceRaw, "since") : undefined,
          until:
            untilRaw !== undefined ? parseTime(untilRaw, "until") : undefined,
          limit: numberFlag(flags, "limit", 100),
          offset: numberFlag(flags, "offset", 0),
        },
        false,
        requireValidArray(isStatusEntry),
      );
      output(entries, json, write);
      break;
    }
    case "at": {
      const entry = await invoke(
        "get_status_at",
        {
          project: stringFlag(flags, "project", true),
          at: parseTime(stringFlag(flags, "at", true), "at"),
        },
        false,
        (value: unknown): StatusEntry | null => {
          if (value === null) return null;
          if (!isStatusEntry(value)) {
            throw new ValidationError("invalid remote response");
          }
          return value;
        },
      );
      output(entry, json, write);
      break;
    }
  }
}

function imported(file: string): unknown[] {
  if (!file) throw new ValidationError("import file is required");
  const content = readFileSync(file, "utf8").trim();
  if (!content) throw new ValidationError(`${basename(file)} is empty`);
  if (file.endsWith(".jsonl"))
    return content.split(/\r?\n/).map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new ValidationError(
          `${basename(file)} line ${index + 1} is not JSON`,
        );
      }
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    throw new ValidationError(`${basename(file)} is not JSON`);
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function run(
  argv: string[],
  write = process.stdout.write.bind(process.stdout),
): unknown {
  const { command, flags } = parse(argv);
  if (command[0] === "help") {
    command.shift();
    flags.help = true;
  }
  if (argv.length === 0 || flags.help === true) {
    delete flags.help;
    const action =
      command.length || Object.keys(flags).length
        ? validateInvocation(command, flags)
        : undefined;
    write(help(action));
    return;
  }
  if (flags.version === true || command[0] === "version") {
    if (
      Object.keys(flags).some((key) => key !== "version") ||
      (command.length > 0 && (command.length !== 1 || command[0] !== "version"))
    )
      throw new ValidationError("usage: pmgr --version (or: pmgr version)");
    const metadata = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    write(`${metadata.version}\n`);
    return;
  }
  const action = validateInvocation(command, flags);
  const json = flags.json === true;
  if (action === "mcp") {
    if (flags.remote !== undefined) {
      return runMcpRemote({ url: stringFlag(flags, "remote", true)! });
    }
    if (flags.http === true) {
      const port =
        flags.port !== undefined ? numberFlag(flags, "port", 3100) : undefined;
      const host = stringFlag(flags, "host");
      return startMcpHttpServer({
        host,
        port,
        init: flags.init === true,
      }).then((instance) => {
        if (json) {
          write(
            `${JSON.stringify({ url: instance.url, healthUrl: instance.healthUrl, host: instance.host, port: instance.port, authRequired: instance.authRequired })}\n`,
          );
        } else {
          write(
            `MCP HTTP server running at ${instance.url} (auth: ${instance.authRequired ? "enabled" : "disabled"})\n`,
          );
        }
        return instance;
      });
    }
    return runMcpStdio({ init: flags.init === true });
  }
  const target = resolveCliTarget();
  if (target.mode === "remote") {
    return runRemoteAction(target, action, flags, json, write);
  }
  const db = readOnlyActions.has(action)
    ? openLedger(target.dbPath, { readonly: true })
    : action === "migrate"
      ? openLedger(target.dbPath, { mustExist: true, allowMigrate: true })
      : openLedger(target.dbPath);
  try {
    switch (action) {
      case "next": {
        const items = openWork(db, stringFlag(flags, "project"));
        outputNext(items, json, write);
        break;
      }
      case "todo-convert": {
        const ref = stringFlag(flags, "entry");
        const project = stringFlag(flags, "project");
        const index =
          flags.index !== undefined ? numberFlag(flags, "index", 0) : undefined;
        const todos = convertNextSteps(db, {
          entry: ref,
          index,
          project,
          all: flags.all === true,
        });
        outputConvertedTodos(todos, json, write);
        break;
      }
      case "todo-add":
        output(
          createTodo(db, {
            title: stringFlag(flags, "title", true),
            project: stringFlag(flags, "project"),
            entryUid: stringFlag(flags, "entry"),
            content: stringFlag(flags, "content"),
            startAt: stringFlag(flags, "start-at"),
            dueAt: stringFlag(flags, "due-at"),
          }),
          json,
          write,
        );
        break;
      case "todos": {
        const status = stringFlag(flags, "status");
        if (
          status !== undefined &&
          status !== "open" &&
          status !== "completed" &&
          status !== "cancelled"
        )
          throw new ValidationError(
            "--status must be open, completed, or cancelled",
          );
        const todos = listTodos(
          db,
          stringFlag(flags, "project"),
          status === undefined
            ? {}
            : { status: status as "open" | "completed" | "cancelled" },
        );
        outputTodos(todos, json, write);
        break;
      }
      case "todo-update":
        output(
          updateTodo(db, stringFlag(flags, "uid", true)!, {
            title: stringFlag(flags, "title"),
            content: nullableTodoFlag(flags, "content"),
            startAt: nullableTodoFlag(flags, "start-at"),
            dueAt: nullableTodoFlag(flags, "due-at"),
            status: stringFlag(flags, "status"),
            project: stringFlag(flags, "project"),
          }),
          json,
          write,
        );
        break;
      case "add": {
        const project = stringFlag(flags, "project", true) as string;
        const description = stringFlag(flags, "description");
        const notes = stringFlag(flags, "notes");
        const next = listFlag(flags, "next");
        const nextTodo = listFlag(flags, "next-todo");
        if (next.length > 0 && nextTodo.length > 0)
          throw new ValidationError("cannot combine --next and --next-todo");
        const result = db
          .transaction(() => {
            if (description !== undefined || notes !== undefined) {
              setProjectMetadata(db, { project, description, notes });
            }
            return addStatus(
              db,
              {
                project,
                status: stringFlag(flags, "status") as unknown as ProjectStatus,
                summary: stringFlag(flags, "summary", true),
                progress: stringFlag(flags, "progress"),
                blockers: listFlag(flags, "blocker"),
                nextSteps: next,
                nextMode: flags["replace-next"] === true ? "replace" : "carry",
                closeTodos: [
                  ...listFlag(flags, "done-todo").map((uid) => ({
                    uid,
                    status: "completed",
                  })),
                  ...listFlag(flags, "cancel-todo").map((uid) => ({
                    uid,
                    status: "cancelled",
                  })),
                ],
                ...(nextTodo.length > 0 ? { nextTodoUids: nextTodo } : {}),
                decisions: listFlag(flags, "decision"),
                tags: listFlag(flags, "tag"),
                occurredAt: stringFlag(flags, "at"),
                source: stringFlag(flags, "source"),
                externalRef: stringFlag(flags, "external-ref"),
              },
              "human",
              listFlag(flags, "completes"),
            ).entry;
          })
          .immediate();
        output(result, json, write);
        break;
      }

      case "complete":
      case "revoke-completion":
        output(
          changeCompletion(
            db,
            stringFlag(flags, "entry", true) as string,
            stringFlag(flags, "by", true) as string,
            action === "complete" ? "complete" : "revoke",
            stringFlag(flags, "reason"),
            (stringFlag(flags, "source") ?? "human") as Source,
          ),
          json,
          write,
        );
        break;
      case "import":
        output(
          importLedger(
            db,
            imported(
              stringFlag(flags, "file") ??
                command[command[0] === "status" ? 2 : 1] ??
                "",
            ),
          ).map((result) => result.entry),
          json,
          write,
        );
        break;
      case "current": {
        const project = stringFlag(flags, "project");
        output(currentWithOpenWork(db, project), json, write);
        break;
      }
      case "projects":
      case "list":
        outputProjects(
          listProjects(db, { query: stringFlag(flags, "query") }),
          json,
          write,
        );
        break;
      case "set-project": {
        const project = stringFlag(flags, "project", true) as string;
        const displayName = stringFlag(flags, "display-name");
        let description: string | null | undefined = undefined;
        if (flags["clear-description"] === true) {
          if (flags.description !== undefined)
            throw new ValidationError(
              "cannot specify both --description and --clear-description",
            );
          description = null;
        } else if (flags.description !== undefined) {
          description = stringFlag(flags, "description");
        }

        let notes: string | null | undefined = undefined;
        if (flags["clear-notes"] === true) {
          if (flags.notes !== undefined)
            throw new ValidationError(
              "cannot specify both --notes and --clear-notes",
            );
          notes = null;
        } else if (flags.notes !== undefined) {
          notes = stringFlag(flags, "notes");
        }

        output(
          setProjectMetadata(db, {
            project,
            displayName,
            description,
            notes,
          }),
          json,
          write,
        );
        break;
      }

      case "history":
        output(
          history(db, stringFlag(flags, "project"), {
            since:
              stringFlag(flags, "since") &&
              parseTime(stringFlag(flags, "since"), "since"),
            until:
              stringFlag(flags, "until") &&
              parseTime(stringFlag(flags, "until"), "until"),
            limit: numberFlag(flags, "limit", 100),
            offset: numberFlag(flags, "offset", 0),
          }),
          json,
          write,
        );
        break;
      case "at":
        output(
          at(
            db,
            stringFlag(flags, "project", true) as string,
            parseTime(stringFlag(flags, "at", true), "at"),
          ) ?? null,
          json,
          write,
        );
        break;
      case "export": {
        const bundle = exportLedger(db, stringFlag(flags, "project"));
        const format = stringFlag(flags, "format") ?? "json";
        if (format !== "json" && format !== "jsonl")
          throw new ValidationError("--format must be json or jsonl");
        // JSONL contains one versioned bundle per line, preserving event order.
        output(bundle, true, write);
        break;
      }

      case "migrate": {
        const dbPath = databasePath(target.dbPath);
        if (json)
          output(
            { dbPath, schemaVersion: CURRENT_SCHEMA_VERSION },
            true,
            write,
          );
        else
          write(
            `Ledger at ${dbPath} is at schema version ${CURRENT_SCHEMA_VERSION}.\n`,
          );
        break;
      }

      case "serve": {
        const port =
          flags.port !== undefined
            ? numberFlag(flags, "port", 3000)
            : undefined;
        const host = stringFlag(flags, "host");
        const open = flags["no-open"] === true ? false : true;
        return startServer({ port, host, open, db }).then((instance) => {
          if (json) {
            write(
              `${JSON.stringify({ url: instance.url, port: instance.port, host: instance.host })}\n`,
            );
          } else {
            write(`Server running at ${instance.url}\n`);
          }
          return instance;
        });
      }
    }
  } finally {
    if (action !== "serve") {
      db.close();
    }
  }
}

/* c8 ignore start -- process entry glue is covered by the CLI integration tests through run(). */
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    const result = await run(process.argv.slice(2));
    if (
      result &&
      typeof result === "object" &&
      "healthUrl" in result &&
      "close" in result &&
      typeof (result as { close?: unknown }).close === "function"
    ) {
      const shutdown = () => {
        void (result as { close: () => Promise<void> }).close();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
/* c8 ignore stop */
