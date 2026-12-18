import { readFileSync } from "node:fs";
import {
  addStatus,
  at,
  changeCompletion,
  convertNextSteps,
  countEntries,
  createTodo,
  currentWithOpenWork,
  databasePath,
  getEntry,
  history,
  listProjects,
  listTodos,
  openLedger,
  openWork,
  setProjectMetadata,
  updateTodo,
  type Ledger,
} from "./db.js";
import {
  parseTime,
  statuses,
  validateProjectMetadataInput,
  ValidationError,
  type ProjectStatus,
  type Source,
} from "./domain.js";

export const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_MAX_MESSAGE_BYTES = 131_072;
export const MCP_MAX_BATCH_SIZE = 20;

export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: false;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
};

export type McpSessionState = {
  stage: "uninitialized" | "initializing" | "initialized";
  protocolVersion: string;
};

export type McpStdioOptions = {
  db?: Ledger;
  dbPath?: string;
  init?: boolean;
  closeDbOnExit?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  serverVersion?: string;
  maxLineBytes?: number;
};

type JsonRpcId = string | number;
type JsonRpcSuccess = { jsonrpc: "2.0"; id: JsonRpcId; result: unknown };
type JsonRpcError = {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: { code: number; message: string };
};
type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

const statusEnum = [...statuses];
const todoStatusEnum = ["open", "completed", "cancelled"];
const sourceEnum = ["human", "agent", "import"];

const tools: McpToolDefinition[] = [
  {
    name: "list_projects",
    description:
      "List all projects or fuzzy-search across project names, descriptions, notes, latest status summaries, and tags.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "Optional search keyword." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_current",
    description:
      "Return the latest status snapshot per project (or one project), enriched with live openWork in a single read transaction.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: { type: "string", description: "Optional project slug." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_open_work",
    description:
      "Return the canonical daily checklist of open work (pinned items first, then open backlog and unassigned Todos).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: { type: "string", description: "Optional project slug." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_todos",
    description: "List Todos optionally filtered by project and/or status.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: { type: "string", description: "Optional project slug." },
        status: { type: "string", enum: todoStatusEnum },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_history",
    description:
      "Return append-only status history newest first, with optional project, ISO time bounds, limit, and offset.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: { type: "string" },
        since: { type: "string", description: "Inclusive ISO 8601 timestamp." },
        until: { type: "string", description: "Inclusive ISO 8601 timestamp." },
        limit: { type: "integer", minimum: 0 },
        offset: { type: "integer", minimum: 0 },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_status_at",
    description:
      "Return a project's stored status snapshot at or before an ISO 8601 timestamp, or null if none exists.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["project", "at"],
      properties: {
        project: { type: "string" },
        at: { type: "string", description: "ISO 8601 timestamp." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_entry",
    description:
      "Return a single annotated status entry by numeric ID string or UUID, or null if not found.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ref"],
      properties: {
        ref: { type: "string", description: "Entry numeric ID or UUID." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "set_project",
    description:
      "Create or update project metadata (displayName, description, notes). Passing null for description or notes clears that field; omitted fields are preserved.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["project"],
      properties: {
        project: { type: "string" },
        displayName: { type: "string" },
        description: { type: ["string", "null"] },
        notes: { type: ["string", "null"] },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "add_status",
    description:
      "Append an immutable status snapshot and optionally close/cancel Todos or replace pins. Requires explicit status. Returns { entry, inserted }; when externalRef replays an existing entry, inserted is false and new doneTodoUids/cancelTodoUids are not applied.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["project", "status", "summary"],
      properties: {
        project: { type: "string" },
        status: { type: "string", enum: statusEnum },
        summary: { type: "string" },
        progress: { type: "string" },
        blockers: { type: "array", items: { type: "string" } },
        nextSteps: { type: "array", items: { type: "string" } },
        nextTodoUids: { type: "array", items: { type: "string" } },
        nextMode: { type: "string", enum: ["carry", "replace"] },
        doneTodoUids: { type: "array", items: { type: "string" } },
        cancelTodoUids: { type: "array", items: { type: "string" } },
        decisions: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
        occurredAt: { type: "string" },
        source: { type: "string", enum: sourceEnum },
        externalRef: { type: "string" },
        completes: { type: "array", items: { type: "string" } },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "create_todo",
    description:
      "Create a new independent or entry-linked Todo. Non-idempotent: generates a new UUID on every call; on uncertain outcome, read back Todos before retrying.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string" },
        project: { type: "string" },
        entryUid: { type: "string" },
        content: { type: "string" },
        startAt: { type: "string" },
        dueAt: { type: "string" },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "update_todo",
    description:
      "Edit Todo wording, schedule, content, status, or project. Can overwrite or clear (null) existing fields; omitted fields stay unchanged.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["uid"],
      properties: {
        uid: { type: "string" },
        title: { type: "string" },
        status: { type: "string", enum: todoStatusEnum },
        project: { type: ["string", "null"] },
        content: { type: ["string", "null"] },
        startAt: { type: ["string", "null"] },
        dueAt: { type: ["string", "null"] },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "convert_next_step",
    description:
      "Convert legacy string next steps into Todos without appending a snapshot. Provide exactly one of { entry, index }, { project }, or { all: true }.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        entry: { type: "string" },
        index: { type: "integer", minimum: 0 },
        project: { type: "string" },
        all: { type: "boolean" },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "complete_entry",
    description:
      "Link a completed predecessor status entry to a strictly later same-project follow-up entry. Idempotent for the same (entry, by) pair.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["entry", "by"],
      properties: {
        entry: { type: "string" },
        by: { type: "string" },
        reason: { type: "string" },
        source: { type: "string", enum: sourceEnum },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "revoke_completion",
    description:
      "Revoke an active completion link between entry and by (reason required). Duplicate calls are rejected rather than appending duplicate revocations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["entry", "by", "reason"],
      properties: {
        entry: { type: "string" },
        by: { type: "string" },
        reason: { type: "string" },
        source: { type: "string", enum: sourceEnum },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

export function listMcpTools(): McpToolDefinition[] {
  return tools;
}

export function createMcpSession(): McpSessionState {
  return {
    stage: "uninitialized",
    protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
  };
}

function readPackageVersion(): string {
  const metadata = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return metadata.version;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) throw new ValidationError(`unknown argument: ${key}`);
  }
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    throw new ValidationError(`${key} must be a string`);
  return value;
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim())
    throw new ValidationError(`${key} must be a non-empty string`);
  return value;
}

function optionalProject(args: Record<string, unknown>): string | undefined {
  const project = optionalString(args, "project");
  return project === undefined
    ? undefined
    : validateProjectMetadataInput({ project }).project;
}

function optionalStringList(
  obj: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new ValidationError(`${key} must be an array of strings`);
  return value as string[];
}

function optionalNonNegativeInt(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new ValidationError(`${key} must be a non-negative integer`);
  return value;
}

function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean")
    throw new ValidationError(`${key} must be a boolean`);
  return value;
}

type ToolHandler = (db: Ledger, args: Record<string, unknown>) => unknown;

const toolHandlers: Record<string, ToolHandler> = {
  list_projects(db, args) {
    assertAllowedKeys(args, ["query"]);
    return listProjects(db, { query: optionalString(args, "query") });
  },
  get_current(db, args) {
    assertAllowedKeys(args, ["project"]);
    return currentWithOpenWork(db, optionalProject(args));
  },
  list_open_work(db, args) {
    assertAllowedKeys(args, ["project"]);
    return openWork(db, optionalProject(args));
  },
  list_todos(db, args) {
    assertAllowedKeys(args, ["project", "status"]);
    const status = optionalString(args, "status");
    if (status !== undefined && !todoStatusEnum.includes(status))
      throw new ValidationError("status must be open, completed, or cancelled");
    return listTodos(
      db,
      optionalProject(args),
      status === undefined
        ? {}
        : { status: status as "open" | "completed" | "cancelled" },
    );
  },
  get_history(db, args) {
    assertAllowedKeys(args, ["project", "since", "until", "limit", "offset"]);
    const since = optionalString(args, "since");
    const until = optionalString(args, "until");
    return history(db, optionalProject(args), {
      since: since !== undefined ? parseTime(since, "since") : undefined,
      until: until !== undefined ? parseTime(until, "until") : undefined,
      limit: optionalNonNegativeInt(args, "limit") ?? 100,
      offset: optionalNonNegativeInt(args, "offset") ?? 0,
    });
  },
  get_status_at(db, args) {
    assertAllowedKeys(args, ["project", "at"]);
    const project = requiredString(args, "project");
    const atValue = requiredString(args, "at");
    return at(db, project, parseTime(atValue, "at")) ?? null;
  },
  get_entry(db, args) {
    assertAllowedKeys(args, ["ref"]);
    return getEntry(db, requiredString(args, "ref")) ?? null;
  },
  set_project(db, args) {
    assertAllowedKeys(args, ["project", "displayName", "description", "notes"]);
    return setProjectMetadata(db, args);
  },
  add_status(db, args) {
    assertAllowedKeys(args, [
      "project",
      "status",
      "summary",
      "progress",
      "blockers",
      "nextSteps",
      "nextTodoUids",
      "nextMode",
      "doneTodoUids",
      "cancelTodoUids",
      "decisions",
      "tags",
      "occurredAt",
      "source",
      "externalRef",
      "completes",
    ]);
    const project = requiredString(args, "project");
    const rawStatus = args.status;
    if (
      typeof rawStatus !== "string" ||
      !statusEnum.includes(rawStatus as ProjectStatus)
    )
      throw new ValidationError(
        `status is required and must be one of: ${statusEnum.join(", ")}`,
      );
    const summary = requiredString(args, "summary");
    const nextSteps = optionalStringList(args, "nextSteps");
    const nextTodoUids = optionalStringList(args, "nextTodoUids");
    if (nextSteps && nextSteps.length > 0 && nextTodoUids !== undefined)
      throw new ValidationError("cannot combine nextSteps and nextTodoUids");
    const nextMode = optionalString(args, "nextMode") ?? "carry";
    const doneTodoUids = optionalStringList(args, "doneTodoUids") ?? [];
    const cancelTodoUids = optionalStringList(args, "cancelTodoUids") ?? [];
    const completes = optionalStringList(args, "completes") ?? [];
    const source = optionalString(args, "source");
    return addStatus(
      db,
      {
        project,
        status: rawStatus as ProjectStatus,
        summary,
        progress: optionalString(args, "progress"),
        blockers: optionalStringList(args, "blockers"),
        nextSteps: nextSteps ?? [],
        ...(nextTodoUids !== undefined ? { nextTodoUids } : {}),
        nextMode,
        closeTodos: [
          ...doneTodoUids.map((uid) => ({ uid, status: "completed" as const })),
          ...cancelTodoUids.map((uid) => ({
            uid,
            status: "cancelled" as const,
          })),
        ],
        decisions: optionalStringList(args, "decisions"),
        tags: optionalStringList(args, "tags"),
        occurredAt: optionalString(args, "occurredAt"),
        ...(source !== undefined ? { source: source as Source } : {}),
        externalRef: optionalString(args, "externalRef"),
      },
      "agent",
      completes,
    );
  },
  create_todo(db, args) {
    assertAllowedKeys(args, [
      "title",
      "project",
      "entryUid",
      "content",
      "startAt",
      "dueAt",
    ]);
    return createTodo(db, {
      title: requiredString(args, "title"),
      project: optionalProject(args),
      entryUid: optionalString(args, "entryUid"),
      content: optionalString(args, "content"),
      startAt: optionalString(args, "startAt"),
      dueAt: optionalString(args, "dueAt"),
    });
  },
  update_todo(db, args) {
    assertAllowedKeys(args, [
      "uid",
      "title",
      "status",
      "project",
      "content",
      "startAt",
      "dueAt",
    ]);
    const uid = requiredString(args, "uid");
    const { uid: _uid, ...patch } = args;
    void _uid;
    return updateTodo(db, uid, patch);
  },
  convert_next_step(db, args) {
    assertAllowedKeys(args, ["entry", "index", "project", "all"]);
    return convertNextSteps(db, {
      entry: optionalString(args, "entry"),
      index: optionalNonNegativeInt(args, "index"),
      project: optionalProject(args),
      all: optionalBoolean(args, "all"),
    });
  },
  complete_entry(db, args) {
    assertAllowedKeys(args, ["entry", "by", "reason", "source"]);
    return changeCompletion(
      db,
      requiredString(args, "entry"),
      requiredString(args, "by"),
      "complete",
      optionalString(args, "reason"),
      (optionalString(args, "source") ?? "agent") as Source,
    );
  },
  revoke_completion(db, args) {
    assertAllowedKeys(args, ["entry", "by", "reason", "source"]);
    return changeCompletion(
      db,
      requiredString(args, "entry"),
      requiredString(args, "by"),
      "revoke",
      requiredString(args, "reason"),
      (optionalString(args, "source") ?? "agent") as Source,
    );
  },
};

function errorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
): JsonRpcError {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isValidRequestId(value: unknown): value is JsonRpcId {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

function handleSingleMessage(
  db: Ledger,
  raw: unknown,
  session: McpSessionState,
  serverVersion: string,
  inBatch: boolean,
): JsonRpcResponse | null {
  if (!isPlainObject(raw)) {
    return errorResponse(null, -32600, "Invalid Request");
  }
  const hasId = Object.prototype.hasOwnProperty.call(raw, "id");
  const id = hasId ? raw.id : undefined;
  if (hasId && !isValidRequestId(id)) {
    return errorResponse(
      null,
      -32600,
      "Invalid Request: id must be a string or integer",
    );
  }
  const requestId = hasId ? (id as JsonRpcId) : null;
  if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
    return errorResponse(requestId, -32600, "Invalid Request");
  }
  if (raw.params !== undefined && !isPlainObject(raw.params)) {
    return hasId ? errorResponse(requestId, -32602, "Invalid params") : null;
  }

  const method = raw.method;
  if (!hasId) {
    // Only notifications/* are valid notifications; never execute request methods without id.
    if (
      method === "notifications/initialized" &&
      session.stage === "initializing"
    ) {
      session.stage = "initialized";
    }
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id: requestId!, result: {} };
  }

  if (method === "initialize") {
    if (inBatch) {
      return errorResponse(
        requestId,
        -32600,
        "Invalid Request: initialize cannot be sent in a batch",
      );
    }
    if (session.stage !== "uninitialized") {
      return errorResponse(
        requestId,
        -32600,
        "Invalid Request: server already initialized",
      );
    }
    if (!isPlainObject(raw.params)) {
      return errorResponse(
        requestId,
        -32602,
        "Invalid params: initialize requires params object",
      );
    }
    const { protocolVersion, capabilities, clientInfo } = raw.params;
    if (
      typeof protocolVersion !== "string" ||
      !isPlainObject(capabilities) ||
      !isPlainObject(clientInfo) ||
      typeof clientInfo.name !== "string" ||
      typeof clientInfo.version !== "string"
    ) {
      return errorResponse(
        requestId,
        -32602,
        "Invalid params: initialize requires protocolVersion, capabilities, and clientInfo { name, version }",
      );
    }
    const negotiated = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
      protocolVersion,
    )
      ? protocolVersion
      : DEFAULT_MCP_PROTOCOL_VERSION;
    session.protocolVersion = negotiated;
    session.stage = "initializing";
    return {
      jsonrpc: "2.0",
      id: requestId!,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: { name: "project-mgr", version: serverVersion },
      },
    };
  }

  if (session.stage !== "initialized") {
    return errorResponse(
      requestId,
      -32600,
      session.stage === "uninitialized"
        ? "Server not initialized"
        : "Server initialization incomplete; send notifications/initialized first",
    );
  }

  if (method === "tools/list") {
    if (raw.params !== undefined) {
      if (!isPlainObject(raw.params)) {
        return errorResponse(requestId, -32602, "Invalid params");
      }
      if (raw.params.cursor !== undefined) {
        return errorResponse(requestId, -32602, "Invalid cursor");
      }
    }
    return { jsonrpc: "2.0", id: requestId!, result: { tools } };
  }

  if (method === "tools/call") {
    if (!isPlainObject(raw.params) || typeof raw.params.name !== "string") {
      return errorResponse(
        requestId,
        -32602,
        "Invalid params: tools/call requires name",
      );
    }
    const toolName = raw.params.name;
    const rawArgs = raw.params.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      return errorResponse(
        requestId,
        -32602,
        "Invalid params: arguments must be an object",
      );
    }
    const handler = Object.prototype.hasOwnProperty.call(toolHandlers, toolName)
      ? toolHandlers[toolName]
      : undefined;
    if (!handler) {
      return errorResponse(requestId, -32602, `Unknown tool: ${toolName}`);
    }
    try {
      const result = handler(db, rawArgs ?? {});
      return {
        jsonrpc: "2.0",
        id: requestId!,
        result: {
          content: [{ type: "text", text: JSON.stringify(result) }],
        },
      };
    } catch (error) {
      if (error instanceof ValidationError) {
        return {
          jsonrpc: "2.0",
          id: requestId!,
          result: {
            content: [{ type: "text", text: error.message }],
            isError: true,
          },
        };
      }
      return errorResponse(requestId, -32603, "Internal error");
    }
  }

  return errorResponse(requestId, -32601, `Method not found: ${method}`);
}

export function handleMcpPayload(
  db: Ledger,
  payload: unknown,
  session: McpSessionState,
  serverVersion = readPackageVersion(),
): JsonRpcResponse | JsonRpcResponse[] | null {
  if (Array.isArray(payload)) {
    const allowsBatch =
      session.stage !== "uninitialized" &&
      session.protocolVersion <= "2025-03-26";
    if (
      !allowsBatch ||
      payload.length === 0 ||
      payload.length > MCP_MAX_BATCH_SIZE
    ) {
      return errorResponse(
        null,
        -32600,
        "Invalid Request: batching not supported or batch size out of range",
      );
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = handleSingleMessage(db, item, session, serverVersion, true);
      if (res !== null) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(db, payload, session, serverVersion, false);
}

export function runMcpStdio(options: McpStdioOptions = {}): Promise<void> {
  const ownsDb = !options.db;
  const dbPath = options.dbPath ?? databasePath();
  const db =
    options.db ??
    openLedger(options.dbPath, {
      mustExist: options.init !== true,
      allowMigrate: options.init === true,
    });
  const closeDb = ownsDb || options.closeDbOnExit === true;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const serverVersion = options.serverVersion ?? readPackageVersion();
  const maxLineBytes = options.maxLineBytes ?? MCP_MAX_MESSAGE_BYTES;
  const session = createMcpSession();

  try {
    const counts = {
      projects: listProjects(db).length,
      entries: countEntries(db),
      todos: listTodos(db).length,
    };
    errorOutput.write(
      `project-mgr MCP stdio ready (db: ${dbPath}, projects: ${counts.projects}, entries: ${counts.entries}, todos: ${counts.todos})\n`,
    );
  } catch (error) {
    if (closeDb) db.close();
    throw error;
  }

  return new Promise((resolveDone) => {
    let buffer: Buffer = Buffer.alloc(0);
    let discarding = false;

    const writeResponse = (response: unknown) => {
      output.write(`${JSON.stringify(response)}\n`);
    };

    const processLine = (lineBuffer: Buffer) => {
      const stripped =
        lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d
          ? lineBuffer.subarray(0, -1)
          : lineBuffer;
      const text = stripped.toString("utf8").trim();
      if (!text) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        writeResponse(errorResponse(null, -32700, "Parse error"));
        return;
      }
      const response = handleMcpPayload(db, parsed, session, serverVersion);
      if (response !== null) writeResponse(response);
    };

    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        const newline = bytes.indexOf(0x0a, offset);
        if (discarding) {
          if (newline === -1) return;
          discarding = false;
          offset = newline + 1;
          continue;
        }
        if (newline === -1) {
          const slice = bytes.subarray(offset);
          if (buffer.length + slice.length > maxLineBytes) {
            buffer = Buffer.alloc(0);
            discarding = true;
            writeResponse(
              errorResponse(null, -32600, "Message exceeds maximum size"),
            );
          } else {
            buffer = Buffer.concat([buffer, slice]);
          }
          return;
        }
        const slice = bytes.subarray(offset, newline);
        if (buffer.length + slice.length > maxLineBytes) {
          buffer = Buffer.alloc(0);
          writeResponse(
            errorResponse(null, -32600, "Message exceeds maximum size"),
          );
        } else {
          const line =
            buffer.length > 0 ? Buffer.concat([buffer, slice]) : slice;
          buffer = Buffer.alloc(0);
          processLine(line);
        }
        offset = newline + 1;
      }
    };

    const finish = () => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", finish);
      /* c8 ignore start -- signal handlers only attach on real process stdin */
      if (input === process.stdin) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      /* c8 ignore stop */
      if (closeDb) db.close();
      resolveDone();
    };

    const onEnd = () => {
      if (!discarding && buffer.length > 0) {
        const remaining = buffer;
        buffer = Buffer.alloc(0);
        processLine(remaining);
      }
      finish();
    };

    /* c8 ignore start -- signal handlers only trigger on real process stdin */
    const onSignal = () => {
      finish();
      process.stdin.destroy();
    };
    if (input === process.stdin) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    /* c8 ignore stop */

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", finish);
  });
}
