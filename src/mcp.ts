import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";
import { getSystemErrorMap } from "node:util";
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
export const MCP_HTTP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_MAX_MESSAGE_BYTES = 131_072;
export const MCP_MAX_BATCH_SIZE = 20;
export const MCP_DEFAULT_HTTP_HOST = "127.0.0.1";
export const MCP_DEFAULT_HTTP_PORT = 3100;
export const MCP_DEFAULT_MAX_SESSIONS = 256;
export const MCP_DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const MCP_DEFAULT_MAX_CONNECTIONS = 128;
export const MCP_DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
export const MCP_DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MCP_DEFAULT_MAX_QUEUED_LINES = 16;
export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const MCP_MIN_REMOTE_TOKEN_LENGTH = 32;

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

export type McpHttpOptions = {
  db?: Ledger;
  dbPath?: string;
  init?: boolean;
  closeDbOnExit?: boolean;
  host?: string;
  port?: number;
  token?: string;
  serverVersion?: string;
  maxBodyBytes?: number;
  maxSessions?: number;
  sessionTtlMs?: number;
  maxConnections?: number;
  shutdownGraceMs?: number;
  errorOutput?: NodeJS.WritableStream;
};

export type McpHttpServerInstance = {
  server: Server;
  url: string;
  healthUrl: string;
  host: string;
  port: number;
  authRequired: boolean;
  close: () => Promise<void>;
};

export type McpRemoteOptions = {
  url: string;
  token?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  maxLineBytes?: number;
  maxResponseBytes?: number;
  maxQueuedLines?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onQueueDepth?: (depth: number) => void;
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
  supportedVersions: readonly string[],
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
    const negotiated = supportedVersions.includes(protocolVersion)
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
    if (
      raw.params !== undefined &&
      (raw.params as Record<string, unknown>).cursor !== undefined
    ) {
      return errorResponse(requestId, -32602, "Invalid cursor");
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
  supportedVersions: readonly string[] = MCP_PROTOCOL_VERSIONS,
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
      const res = handleSingleMessage(
        db,
        item,
        session,
        serverVersion,
        true,
        supportedVersions,
      );
      if (res !== null) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(
    db,
    payload,
    session,
    serverVersion,
    false,
    supportedVersions,
  );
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
    const decoder = new TextDecoder("utf-8", { fatal: true });

    const writeResponse = (response: unknown) => {
      output.write(`${JSON.stringify(response)}\n`);
    };

    const processLine = (lineBuffer: Buffer) => {
      const stripped =
        lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d
          ? lineBuffer.subarray(0, -1)
          : lineBuffer;
      let parsed: unknown;
      try {
        const text = decoder.decode(stripped).trim();
        if (!text) return;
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

const ASCII_TOKEN_PATTERN = /^[!-~]+$/;
const LOOPBACK_HOST_HEADER_PATTERN =
  /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "localhost"
  );
}

export function validateMcpToken(
  raw: string,
  requireMinLength: boolean,
): string {
  if (!ASCII_TOKEN_PATTERN.test(raw)) {
    throw new ValidationError(
      "PMGR_MCP_TOKEN must contain only printable non-whitespace ASCII characters",
    );
  }
  if (requireMinLength && raw.length < MCP_MIN_REMOTE_TOKEN_LENGTH) {
    throw new ValidationError(
      `PMGR_MCP_TOKEN must be at least ${MCP_MIN_REMOTE_TOKEN_LENGTH} characters when binding to a non-loopback host`,
    );
  }
  return raw;
}

export function validateRemoteUrl(raw: string): {
  targetUrl: string;
  safeLabel: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ValidationError("remote MCP URL must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError("remote MCP URL must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(
      "remote MCP URL must not contain embedded credentials",
    );
  }
  return {
    targetUrl: parsed.toString(),
    safeLabel: `${parsed.origin}${parsed.pathname}`,
  };
}

export function parsePositiveIntSetting(raw: string, name: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new ValidationError(`${name} must be a positive integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ValidationError(`${name} must be a positive integer`);
  }
  return parsed;
}

function resolveMaxResponseBytes(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit <= 0) {
      throw new ValidationError("maxResponseBytes must be a positive integer");
    }
    return explicit;
  }
  const envRaw = process.env.PMGR_MCP_MAX_RESPONSE_BYTES;
  if (envRaw === undefined) return MCP_DEFAULT_MAX_RESPONSE_BYTES;
  return parsePositiveIntSetting(envRaw, "PMGR_MCP_MAX_RESPONSE_BYTES");
}

function formatUrlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerToken(
  header: string | undefined,
  expectedDigest: Buffer,
): boolean {
  if (!header) return false;
  const match = /^Bearer ([!-~]+)$/.exec(header);
  if (!match) return false;
  return timingSafeEqual(sha256Digest(match[1]), expectedDigest);
}

const CRITICAL_HEADER_STATUS = new Map<string, number>([
  ["host", 403],
  ["origin", 403],
  ["authorization", 401],
  ["mcp-session-id", 400],
  ["mcp-protocol-version", 400],
  ["content-type", 400],
  ["content-length", 400],
]);

function findDuplicateCriticalHeader(
  rawHeaders: string[],
): { status: number; header: string } | null {
  const counts = new Map<string, number>();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (CRITICAL_HEADER_STATUS.has(name)) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  for (const [header, status] of CRITICAL_HEADER_STATUS) {
    if ((counts.get(header) ?? 0) > 1) return { status, header };
  }
  return null;
}

function parseMediaType(header: string | null | undefined): string {
  if (!header) return "";
  return header.split(";", 1)[0].trim().toLowerCase();
}

function acceptsJson(header: string | undefined): boolean {
  if (!header || !header.trim()) return true;
  for (const part of header.split(",")) {
    const segments = part.split(";").map((s) => s.trim());
    const mediaRange = segments[0].toLowerCase();
    if (
      mediaRange !== "application/json" &&
      mediaRange !== "application/*" &&
      mediaRange !== "*/*"
    ) {
      continue;
    }
    let quality = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const match = /^q\s*=\s*(.+)$/i.exec(segments[i]);
      if (match) {
        const parsed = Number(match[1]);
        quality = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (quality > 0) return true;
  }
  return false;
}

function sendHttpJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendHttpEmpty(
  res: ServerResponse,
  statusCode: number,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end();
}

function isInitializeRequest(
  payload: unknown,
): payload is Record<string, unknown> & { id: JsonRpcId } {
  return (
    isPlainObject(payload) &&
    payload.jsonrpc === "2.0" &&
    payload.method === "initialize" &&
    Object.prototype.hasOwnProperty.call(payload, "id") &&
    isValidRequestId(payload.id)
  );
}

type BodyReadResult =
  { kind: "ok"; data: Buffer } | { kind: "too-large" } | { kind: "aborted" };

function readHttpRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<BodyReadResult> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const done = (result: BodyReadResult) => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAbort);
      req.off("close", onAbort);
      resolveBody(result);
    };

    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        done({ kind: "too-large" });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      done({ kind: "ok", data: Buffer.concat(chunks, total) });
    };

    const onAbort = () => {
      done({ kind: "aborted" });
    };

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onAbort);
    req.once("close", onAbort);
  });
}

type HttpSessionEntry = {
  state: McpSessionState;
  lastSeenAt: number;
};

export function startMcpHttpServer(
  options: McpHttpOptions = {},
): Promise<McpHttpServerInstance> {
  const host = (
    options.host ??
    process.env.PMGR_MCP_HOST ??
    MCP_DEFAULT_HTTP_HOST
  ).trim();
  if (!host) {
    return Promise.reject(new ValidationError("host must be non-empty"));
  }
  const rawPort =
    options.port !== undefined
      ? options.port
      : process.env.PMGR_MCP_PORT !== undefined
        ? Number(process.env.PMGR_MCP_PORT)
        : MCP_DEFAULT_HTTP_PORT;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    return Promise.reject(
      new ValidationError("port must be an integer between 0 and 65535"),
    );
  }
  const loopback = isLoopbackHost(host);
  const rawToken =
    options.token !== undefined ? options.token : process.env.PMGR_MCP_TOKEN;
  let tokenDigest: Buffer | null = null;
  try {
    if (rawToken !== undefined) {
      const validated = validateMcpToken(rawToken, !loopback);
      tokenDigest = sha256Digest(validated);
    } else if (!loopback) {
      throw new ValidationError(
        `PMGR_MCP_TOKEN (at least ${MCP_MIN_REMOTE_TOKEN_LENGTH} characters) is required when binding to a non-loopback host`,
      );
    }
    const resolvedDbPath = options.dbPath ?? databasePath();
    if (!loopback && !options.db && resolvedDbPath === ":memory:") {
      throw new ValidationError(
        "PMGR_DB_PATH=:memory: is not allowed when binding MCP HTTP to a non-loopback host",
      );
    }
  } catch (error) {
    return Promise.reject(error);
  }

  const ownsDb = !options.db;
  let db: Ledger;
  try {
    db =
      options.db ??
      openLedger(options.dbPath, {
        mustExist: options.init !== true,
        allowMigrate: options.init === true,
      });
  } catch (error) {
    return Promise.reject(error);
  }

  const closeDb = ownsDb || options.closeDbOnExit === true;
  const serverVersion = options.serverVersion ?? readPackageVersion();
  const maxBodyBytes = options.maxBodyBytes ?? MCP_MAX_MESSAGE_BYTES;
  const maxSessions = options.maxSessions ?? MCP_DEFAULT_MAX_SESSIONS;
  const sessionTtlMs = options.sessionTtlMs ?? MCP_DEFAULT_SESSION_TTL_MS;
  const maxConnections = options.maxConnections ?? MCP_DEFAULT_MAX_CONNECTIONS;
  const shutdownGraceMs =
    options.shutdownGraceMs ?? MCP_DEFAULT_SHUTDOWN_GRACE_MS;
  const authRequired = tokenDigest !== null;
  const sessions = new Map<string, HttpSessionEntry>();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  const sweepExpiredSessions = (now: number) => {
    for (const [id, entry] of sessions) {
      if (now - entry.lastSeenAt > sessionTtlMs) {
        sessions.delete(id);
      }
    }
  };

  const evictLruSessionIfNeeded = () => {
    if (sessions.size < maxSessions) return;
    sessions.delete(sessions.keys().next().value!);
  };

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const duplicate = findDuplicateCriticalHeader(req.rawHeaders);
    if (duplicate) {
      sendHttpJson(
        res,
        duplicate.status,
        { error: `Duplicate ${duplicate.header} header` },
        duplicate.status === 401 ? { "WWW-Authenticate": "Bearer" } : {},
      );
      return;
    }

    const reqUrl = new URL(req.url!, "http://localhost");
    const pathname = reqUrl.pathname;

    if (pathname === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendHttpJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "GET, HEAD" },
        );
        return;
      }
      try {
        db.prepare("SELECT 1").get();
        if (req.method === "HEAD") {
          sendHttpEmpty(res, 200, {
            "Content-Type": "application/json; charset=utf-8",
          });
        } else {
          sendHttpJson(res, 200, { ok: true });
        }
      } catch {
        if (req.method === "HEAD") {
          sendHttpEmpty(res, 503, {
            "Content-Type": "application/json; charset=utf-8",
          });
        } else {
          sendHttpJson(res, 503, { ok: false });
        }
      }
      return;
    }

    if (pathname !== "/mcp") {
      sendHttpJson(res, 404, { error: "Not found" });
      return;
    }

    if (loopback && !authRequired) {
      const hostHeader = req.headers.host;
      if (!hostHeader || !LOOPBACK_HOST_HEADER_PATTERN.test(hostHeader)) {
        sendHttpJson(res, 403, { error: "Forbidden host" });
        return;
      }
    }

    if (req.headers.origin !== undefined) {
      sendHttpJson(res, 403, { error: "Origin header not allowed on /mcp" });
      return;
    }

    if (tokenDigest !== null) {
      const authHeader =
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : undefined;
      if (!verifyBearerToken(authHeader, tokenDigest)) {
        sendHttpJson(
          res,
          401,
          { error: "Unauthorized" },
          { "WWW-Authenticate": "Bearer" },
        );
        return;
      }
    }

    if (req.method !== "POST" && req.method !== "DELETE") {
      sendHttpJson(
        res,
        405,
        { error: "Method not allowed" },
        { Allow: "POST, DELETE" },
      );
      return;
    }

    const sessionIdHeader =
      typeof req.headers["mcp-session-id"] === "string"
        ? req.headers["mcp-session-id"].trim()
        : "";
    const protocolHeader =
      typeof req.headers["mcp-protocol-version"] === "string"
        ? req.headers["mcp-protocol-version"].trim()
        : undefined;

    if (
      protocolHeader !== undefined &&
      !(MCP_HTTP_PROTOCOL_VERSIONS as readonly string[]).includes(
        protocolHeader,
      )
    ) {
      sendHttpJson(res, 400, {
        error: "Unsupported MCP-Protocol-Version header",
      });
      return;
    }

    if (req.method === "DELETE") {
      sweepExpiredSessions(Date.now());
      if (!sessionIdHeader) {
        sendHttpJson(res, 400, { error: "Mcp-Session-Id header is required" });
        return;
      }
      const existing = sessions.get(sessionIdHeader);
      if (!existing) {
        sendHttpJson(res, 404, { error: "Session not found or expired" });
        return;
      }
      if (
        protocolHeader !== undefined &&
        protocolHeader !== existing.state.protocolVersion
      ) {
        sendHttpJson(res, 400, {
          error: "MCP-Protocol-Version does not match session",
        });
        return;
      }
      sessions.delete(sessionIdHeader);
      sendHttpEmpty(res, 204);
      return;
    }

    if (parseMediaType(req.headers["content-type"]) !== "application/json") {
      sendHttpJson(res, 415, {
        error: "Content-Type must be application/json",
      });
      return;
    }
    if (!acceptsJson(req.headers.accept)) {
      sendHttpJson(res, 406, { error: "Accept must allow application/json" });
      return;
    }

    const rawLength = req.headers["content-length"];
    if (rawLength !== undefined && Number(rawLength) > maxBodyBytes) {
      sendHttpJson(res, 413, { error: "Payload too large" });
      return;
    }

    const bodyResult = await readHttpRequestBody(req, maxBodyBytes);
    if (bodyResult.kind === "aborted") return;
    if (bodyResult.kind === "too-large") {
      sendHttpJson(res, 413, { error: "Payload too large" });
      return;
    }

    let parsed: unknown;
    try {
      const text = utf8Decoder.decode(bodyResult.data);
      parsed = JSON.parse(text) as unknown;
    } catch {
      sendHttpJson(res, 400, errorResponse(null, -32700, "Parse error"));
      return;
    }

    const now = Date.now();
    sweepExpiredSessions(now);
    if (isInitializeRequest(parsed)) {
      if (req.headers["mcp-session-id"] !== undefined) {
        sendHttpJson(res, 400, {
          error: "initialize must not include Mcp-Session-Id",
        });
        return;
      }
      const tempState = createMcpSession();
      const response = handleMcpPayload(
        db,
        parsed,
        tempState,
        serverVersion,
        MCP_HTTP_PROTOCOL_VERSIONS,
      );
      if (
        !response ||
        Array.isArray(response) ||
        Object.prototype.hasOwnProperty.call(response, "error")
      ) {
        sendHttpJson(res, 400, response);
        return;
      }
      evictLruSessionIfNeeded();
      const newSessionId = randomUUID();
      sessions.set(newSessionId, { state: tempState, lastSeenAt: now });
      sendHttpJson(res, 200, response, {
        "Mcp-Session-Id": newSessionId,
        "MCP-Protocol-Version": tempState.protocolVersion,
      });
      return;
    }

    if (!sessionIdHeader) {
      sendHttpJson(res, 400, { error: "Mcp-Session-Id header is required" });
      return;
    }
    const existing = sessions.get(sessionIdHeader);
    if (!existing) {
      sendHttpJson(res, 404, { error: "Session not found or expired" });
      return;
    }
    if (
      protocolHeader !== undefined &&
      protocolHeader !== existing.state.protocolVersion
    ) {
      sendHttpJson(res, 400, {
        error: "MCP-Protocol-Version does not match session",
      });
      return;
    }
    existing.lastSeenAt = now;
    // Map insertion order records access order even within the same millisecond.
    sessions.delete(sessionIdHeader);
    sessions.set(sessionIdHeader, existing);
    const response = handleMcpPayload(
      db,
      parsed,
      existing.state,
      serverVersion,
      MCP_HTTP_PROTOCOL_VERSIONS,
    );
    const sessionHeaders = {
      "Mcp-Session-Id": sessionIdHeader,
      "MCP-Protocol-Version": existing.state.protocolVersion,
    };
    if (response === null) {
      sendHttpEmpty(res, 202, sessionHeaders);
      return;
    }
    sendHttpJson(res, 200, response, sessionHeaders);
  };

  const server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.writableEnded) {
        sendHttpJson(res, 500, errorResponse(null, -32603, "Internal error"));
      }
    });
  });
  server.maxConnections = maxConnections;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 60_000;

  let closePromise: Promise<void> | null = null;
  const closeServer = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolveClose) => {
      const graceTimer = setTimeout(() => {
        server.closeAllConnections();
      }, shutdownGraceMs);
      graceTimer.unref();
      server.close(() => {
        clearTimeout(graceTimer);
        sessions.clear();
        if (closeDb) db.close();
        resolveClose();
      });
      server.closeIdleConnections();
    });
    return closePromise;
  };

  return new Promise((resolveStart, rejectStart) => {
    server.once("error", (err) => {
      if (closeDb) db.close();
      rejectStart(err);
    });
    server.listen(rawPort, host, () => {
      /* c8 ignore start -- server.address() string fallback only applies to UNIX sockets */
      const address = server.address();
      const actualPort =
        typeof address === "object" && address !== null
          ? address.port
          : rawPort;
      /* c8 ignore stop */
      const origin = `http://${formatUrlHost(host)}:${actualPort}`;
      resolveStart({
        server,
        url: `${origin}/mcp`,
        healthUrl: `${origin}/health`,
        host,
        port: actualPort,
        authRequired,
        close: closeServer,
      });
    });
  });
}

function isValidJsonRpcResponseObject(
  value: unknown,
): value is JsonRpcResponse {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") return false;
  if (!Object.prototype.hasOwnProperty.call(value, "id")) return false;
  const hasResult = Object.prototype.hasOwnProperty.call(value, "result");
  const hasError = Object.prototype.hasOwnProperty.call(value, "error");
  if (hasResult === hasError) return false;
  if (hasResult) return isValidRequestId(value.id);
  const err = value.error;
  return (
    (value.id === null || isValidRequestId(value.id)) &&
    isPlainObject(err) &&
    typeof err.code === "number" &&
    Number.isInteger(err.code) &&
    typeof err.message === "string"
  );
}

function isValidNotificationObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    value.jsonrpc === "2.0" &&
    typeof value.method === "string" &&
    !Object.prototype.hasOwnProperty.call(value, "id") &&
    (value.params === undefined || isPlainObject(value.params))
  );
}

function containsInitializedNotification(payload: unknown): boolean {
  if (isValidNotificationObject(payload)) {
    return payload.method === "notifications/initialized";
  }
  if (Array.isArray(payload)) {
    return payload.some(
      (item) =>
        isValidNotificationObject(item) &&
        item.method === "notifications/initialized",
    );
  }
  return false;
}

type OutgoingPayloadClass =
  | { kind: "initialize"; id: JsonRpcId }
  | { kind: "request"; id: JsonRpcId }
  | { kind: "notification" }
  | { kind: "invalid-single" }
  | {
      kind: "batch";
      expectedIds: JsonRpcId[];
      expectedNullErrors: number;
      size: number;
      isNotificationOnly: boolean;
    };

function classifyOutgoingPayload(payload: unknown): OutgoingPayloadClass {
  if (Array.isArray(payload)) {
    const expectedIds: JsonRpcId[] = [];
    let expectedNullErrors = 0;
    for (const item of payload) {
      if (!isPlainObject(item)) {
        expectedNullErrors += 1;
        continue;
      }
      const hasId = Object.prototype.hasOwnProperty.call(item, "id");
      if (hasId) {
        if (isValidRequestId(item.id)) expectedIds.push(item.id);
        else expectedNullErrors += 1;
        continue;
      }
      if (item.jsonrpc !== "2.0" || typeof item.method !== "string") {
        expectedNullErrors += 1;
      }
    }
    return {
      kind: "batch",
      expectedIds,
      expectedNullErrors,
      size: payload.length,
      isNotificationOnly:
        payload.length > 0 &&
        expectedIds.length === 0 &&
        expectedNullErrors === 0,
    };
  }
  if (isInitializeRequest(payload)) {
    return { kind: "initialize", id: payload.id };
  }
  if (isPlainObject(payload)) {
    const hasId = Object.prototype.hasOwnProperty.call(payload, "id");
    if (hasId && isValidRequestId(payload.id)) {
      return { kind: "request", id: payload.id };
    }
    if (
      !hasId &&
      payload.jsonrpc === "2.0" &&
      typeof payload.method === "string"
    ) {
      return { kind: "notification" };
    }
  }
  return { kind: "invalid-single" };
}

function formatBridgeError(
  classification: OutgoingPayloadClass,
  message: string,
): JsonRpcResponse | JsonRpcResponse[] | null {
  if (
    classification.kind === "initialize" ||
    classification.kind === "request"
  ) {
    return errorResponse(classification.id, -32603, message);
  }
  if (classification.kind === "invalid-single") {
    return errorResponse(null, -32603, message);
  }
  if (classification.kind === "notification") {
    return null;
  }
  if (classification.expectedIds.length > 0) {
    return classification.expectedIds.map((id) =>
      errorResponse(id, -32603, message),
    );
  }
  if (classification.size === 0 || classification.expectedNullErrors > 0) {
    return errorResponse(null, -32603, message);
  }
  return null;
}

function validateHttpResponseEnvelope(
  classification: OutgoingPayloadClass,
  parsed: unknown,
  protocolVersion: string | null = null,
): boolean {
  if (
    classification.kind === "initialize" ||
    classification.kind === "request"
  ) {
    return (
      isValidJsonRpcResponseObject(parsed) && parsed.id === classification.id
    );
  }
  if (classification.kind === "invalid-single") {
    return (
      isValidJsonRpcResponseObject(parsed) &&
      parsed.id === null &&
      Object.prototype.hasOwnProperty.call(parsed, "error")
    );
  }
  if (classification.kind === "notification") {
    return false;
  }
  // Only batch-level rejection can replace the expected per-item responses.
  const rejectsWholeBatch =
    classification.size === 0 ||
    classification.size > MCP_MAX_BATCH_SIZE ||
    (protocolVersion !== null && protocolVersion > "2025-03-26");
  if (rejectsWholeBatch) {
    return (
      isValidJsonRpcResponseObject(parsed) &&
      parsed.id === null &&
      "error" in parsed &&
      parsed.error.code === -32600
    );
  }
  if (
    classification.isNotificationOnly ||
    !Array.isArray(parsed) ||
    parsed.length !==
      classification.expectedIds.length + classification.expectedNullErrors
  ) {
    return false;
  }
  const expectedSet = new Set<JsonRpcId>(classification.expectedIds);
  const seenIds = new Set<JsonRpcId>();
  let nullErrorCount = 0;
  for (const item of parsed) {
    if (!isValidJsonRpcResponseObject(item)) return false;
    if (item.id === null) {
      nullErrorCount += 1;
      continue;
    }
    if (!expectedSet.has(item.id) || seenIds.has(item.id)) return false;
    seenIds.add(item.id);
  }
  return (
    seenIds.size === expectedSet.size &&
    nullErrorCount === classification.expectedNullErrors
  );
}

// Only validation errors generated by the bridge itself carry safe detail.
class RemoteResponseValidationError extends ValidationError {}
class PreCommitRemoteError extends Error {}

const REMOTE_UNCERTAIN_WRITE_NOTICE =
  " Write outcome is uncertain; inspect remote state (pmgr current / pmgr todos / pmgr history) before retrying.";

const jsonRpcErrorLabels: Record<number, string> = {
  [-32700]: "Remote MCP parse error (-32700)",
  [-32600]: "Remote MCP invalid request (-32600)",
  [-32601]: "Remote MCP method not found (-32601)",
  [-32602]: "Remote MCP invalid parameters (-32602)",
  [-32603]: "Remote MCP internal error (-32603)",
};

function buildRemoteHeaders(
  token: string | null,
  sessionId: string | null,
  protocolVersion: string | null,
  includeContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    Connection: "close",
  };
  if (includeContentType) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
  return headers;
}

function sanitizeRemoteValidationMessage(
  raw: string,
  token: string | null,
  sessionId: string | null,
): string {
  // Remove control and format characters before redaction so even credentials
  // split by terminal controls or invisible characters are scrubbed.
  let cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  for (const credential of [token, sessionId]) {
    if (credential) cleaned = cleaned.split(credential).join("<redacted>");
  }
  if (cleaned.length > 500) {
    cleaned = `${cleaned.slice(0, 497)}...`;
  }
  return cleaned || "Remote validation error";
}

async function readLimitedResponseText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  preserveBom = false,
): Promise<string> {
  const lengthHeader = res.headers.get("content-length");
  if (lengthHeader !== null && /^\d+$/.test(lengthHeader)) {
    if (Number(lengthHeader) > maxBytes) {
      await res.body?.cancel();
      throw new RemoteResponseValidationError(
        `Remote MCP response exceeds maximum size (${maxBytes} bytes); increase PMGR_MCP_MAX_RESPONSE_BYTES or use narrower/paged queries`,
      );
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {
      // Fetch may already have errored the stream when the signal fires.
    });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw new Error("Remote MCP request aborted");
      }
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new RemoteResponseValidationError(
          `Remote MCP response exceeds maximum size (${maxBytes} bytes); increase PMGR_MCP_MAX_RESPONSE_BYTES or use narrower/paged queries`,
        );
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: preserveBom,
  }).decode(combined);
}

const safeTransportCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([name]) => name),
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);
const safeTransportSyscalls = new Set([
  "connect",
  "getaddrinfo",
  "getnameinfo",
  "read",
  "write",
  "writev",
  "shutdown",
]);
const safeTransportNames = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "AggregateError",
]);

function describeTransportError(prefix: string, error: unknown): string {
  try {
    if (error instanceof RemoteResponseValidationError) return error.message;
    const codes: string[] = [];
    const seen = new Set<unknown>();
    let cur = error;
    while (
      cur &&
      typeof cur === "object" &&
      !seen.has(cur) &&
      seen.size < 8 &&
      codes.length < 4
    ) {
      seen.add(cur);
      const { code, syscall, cause } = cur as {
        code?: unknown;
        syscall?: unknown;
        cause?: unknown;
      };
      if (typeof code === "string" && safeTransportCodes.has(code))
        codes.push(code);
      if (
        codes.length < 4 &&
        typeof syscall === "string" &&
        safeTransportSyscalls.has(syscall)
      )
        codes.push(syscall);
      cur = cause;
    }
    if (codes.length > 0) return `${prefix} (${codes.join(" / ")})`;
    if (error instanceof Error) {
      const name = error.name;
      if (safeTransportNames.has(name)) return `${prefix} (${name})`;
    }
  } catch {
    // An unexpected error object (for example, a throwing getter) must not break the bridge.
  }
  return prefix;
}

export function runMcpRemote(options: McpRemoteOptions): Promise<void> {
  let targetUrl: string;
  let safeLabel: string;
  let token: string | null = null;
  let maxResponseBytes: number;
  try {
    ({ targetUrl, safeLabel } = validateRemoteUrl(options.url));
    const rawToken =
      options.token !== undefined ? options.token : process.env.PMGR_MCP_TOKEN;
    if (rawToken !== undefined) {
      token = validateMcpToken(rawToken, false);
    }
    maxResponseBytes = resolveMaxResponseBytes(options.maxResponseBytes);
  } catch (error) {
    return Promise.reject(error);
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const maxLineBytes = options.maxLineBytes ?? MCP_MAX_MESSAGE_BYTES;
  const maxQueuedLines = options.maxQueuedLines ?? MCP_DEFAULT_MAX_QUEUED_LINES;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onQueueDepth = options.onQueueDepth;

  errorOutput.write(
    `project-mgr MCP remote bridge ready (target: ${safeLabel}, auth: ${token ? "enabled" : "disabled"})\n`,
  );

  let sessionId: string | null = null;
  let negotiatedVersion: string | null = null;
  let lastInitializeRaw: string | null = null;
  let lastInitializeId: JsonRpcId | null = null;
  let clientSentInitialized = false;
  let serverInitialized = false;

  let activeController: AbortController | null = null;
  const shutdown = new AbortController();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const buildHeaders = (
    sid: string | null,
    ver: string | null,
    includeContentType: boolean,
  ): Record<string, string> =>
    buildRemoteHeaders(token, sid, ver, includeContentType);

  const withRequestTimeout = async <T>(
    timeoutMs: number,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
      if (activeController === controller) activeController = null;
    }
  };

  const deleteSessionBestEffort = async (
    sid: string | null,
    ver: string | null,
  ): Promise<void> => {
    if (!sid) return;
    try {
      await withRequestTimeout(2_000, async (signal) => {
        const res = await fetchImpl(targetUrl, {
          method: "DELETE",
          headers: buildHeaders(sid, ver, false),
          redirect: "error",
          signal,
        });
        await res.body?.cancel();
      });
    } catch {
      // Best-effort cleanup only.
    }
  };

  const reinitializeSession = async (
    replayInitialized: boolean,
  ): Promise<boolean> => {
    let newSessionId: string | null = null;
    try {
      const initOk = await withRequestTimeout(
        requestTimeoutMs,
        async (signal) => {
          const initRes = await fetchImpl(targetUrl, {
            method: "POST",
            headers: buildHeaders(null, null, true),
            body: lastInitializeRaw,
            redirect: "error",
            signal,
          });
          newSessionId = initRes.headers.get("mcp-session-id")?.trim() || null;
          if (
            initRes.status !== 200 ||
            parseMediaType(initRes.headers.get("content-type")) !==
              "application/json"
          ) {
            await initRes.body?.cancel();
            return false;
          }
          const bodyText = await readLimitedResponseText(
            initRes,
            maxResponseBytes,
            signal,
          );
          const initJson: unknown = JSON.parse(bodyText);
          if (
            !newSessionId ||
            !isValidJsonRpcResponseObject(initJson) ||
            initJson.id !== lastInitializeId ||
            !Object.prototype.hasOwnProperty.call(initJson, "result")
          ) {
            return false;
          }
          const result = (initJson as JsonRpcSuccess).result;
          return (
            isPlainObject(result) &&
            result.protocolVersion === negotiatedVersion
          );
        },
      );
      if (!initOk || !newSessionId || shutdown.signal.aborted) {
        await deleteSessionBestEffort(newSessionId, null);
        return false;
      }

      if (replayInitialized) {
        const notifOk = await withRequestTimeout(
          requestTimeoutMs,
          async (signal) => {
            const notifRes = await fetchImpl(targetUrl, {
              method: "POST",
              headers: buildHeaders(newSessionId, negotiatedVersion, true),
              body: JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/initialized",
              }),
              redirect: "error",
              signal,
            });
            const body = await readLimitedResponseText(
              notifRes,
              maxResponseBytes,
              signal,
            );
            return notifRes.status === 202 && body.length === 0;
          },
        );
        if (!notifOk || shutdown.signal.aborted) {
          await deleteSessionBestEffort(newSessionId, negotiatedVersion);
          return false;
        }
      }

      sessionId = newSessionId;
      serverInitialized = replayInitialized;
      return true;
    } catch (error) {
      await deleteSessionBestEffort(newSessionId, negotiatedVersion);
      errorOutput.write(
        `project-mgr MCP remote bridge: ${describeTransportError("Remote MCP re-initialization transport error", error)}\n`,
      );
      return false;
    }
  };

  const writeStdout = async (payload: unknown): Promise<void> => {
    const line = `${JSON.stringify(payload)}\n`;
    if (shutdown.signal.aborted || !output.writable) return;
    await new Promise<void>((resolveWrite) => {
      const onDone = () => {
        shutdown.signal.removeEventListener("abort", onDone);
        resolveWrite();
      };
      shutdown.signal.addEventListener("abort", onDone, { once: true });
      output.write(line, onDone);
    });
  };

  const emitFailure = async (
    classification: OutgoingPayloadClass,
    message: string,
  ): Promise<void> => {
    errorOutput.write(`project-mgr MCP remote bridge: ${message}\n`);
    const errPayload = formatBridgeError(classification, message);
    if (errPayload !== null) {
      await writeStdout(errPayload);
    }
  };

  const forwardPayload = async (
    rawText: string,
    parsed: unknown,
    classification: OutgoingPayloadClass,
  ): Promise<void> => {
    const hasInitNotif =
      containsInitializedNotification(parsed) &&
      (classification.kind !== "batch" ||
        (negotiatedVersion === "2025-03-26" &&
          classification.size <= MCP_MAX_BATCH_SIZE));
    // For the first mixed initialize-notification batch, preserve its order on
    // recovery: replaying the notification ahead of earlier requests changes semantics.
    const replayInitialized =
      clientSentInitialized ||
      (hasInitNotif && classification.kind === "notification");
    if (hasInitNotif) {
      clientSentInitialized = true;
    }

    const isPureNotification =
      classification.kind === "notification" ||
      (classification.kind === "batch" && classification.isNotificationOnly);

    if (classification.kind === "initialize") {
      let newSid: string | null = null;
      try {
        const outcome = await withRequestTimeout(
          requestTimeoutMs,
          async (signal) => {
            const res = await fetchImpl(targetUrl, {
              method: "POST",
              headers: buildHeaders(null, null, true),
              body: rawText,
              redirect: "error",
              signal,
            });
            newSid = res.headers.get("mcp-session-id")?.trim() || null;
            if (
              (res.status !== 200 && res.status !== 400) ||
              parseMediaType(res.headers.get("content-type")) !==
                "application/json"
            ) {
              await res.body?.cancel();
              return {
                kind: "error" as const,
                message: `Remote MCP initialize failed: HTTP ${res.status}`,
              };
            }
            const text = await readLimitedResponseText(
              res,
              maxResponseBytes,
              signal,
            );
            const body: unknown = JSON.parse(text);
            if (!validateHttpResponseEnvelope(classification, body)) {
              return {
                kind: "error" as const,
                message:
                  "Remote MCP initialize returned invalid JSON-RPC envelope",
              };
            }
            return {
              kind: "ok" as const,
              status: res.status,
              body,
            };
          },
        );
        if (outcome.kind === "error") {
          await deleteSessionBestEffort(newSid, null);
          await emitFailure(classification, outcome.message);
          return;
        }
        if (Object.prototype.hasOwnProperty.call(outcome.body, "error")) {
          await deleteSessionBestEffort(newSid, null);
          await writeStdout(outcome.body);
          return;
        }
        const result = (outcome.body as JsonRpcSuccess).result;
        if (
          outcome.status !== 200 ||
          !newSid ||
          !isPlainObject(result) ||
          typeof result.protocolVersion !== "string"
        ) {
          await deleteSessionBestEffort(newSid, null);
          await emitFailure(
            classification,
            "Remote MCP initialize missing Mcp-Session-Id or protocolVersion",
          );
          return;
        }
        sessionId = newSid;
        negotiatedVersion = result.protocolVersion;
        lastInitializeRaw = rawText;
        lastInitializeId = classification.id;
        clientSentInitialized = false;
        serverInitialized = false;
        await writeStdout(outcome.body);
      } catch (error) {
        await deleteSessionBestEffort(newSid, null);
        const detail = describeTransportError(
          "Remote MCP initialize transport error",
          error,
        );
        await emitFailure(classification, detail);
      }
      return;
    }

    let recoveryAttempted = false;
    if (
      sessionId === null &&
      lastInitializeRaw !== null &&
      negotiatedVersion !== null
    ) {
      recoveryAttempted = true;
      const recovered = await reinitializeSession(replayInitialized);
      if (!recovered) {
        await emitFailure(
          classification,
          "Remote MCP session re-initialization failed",
        );
        return;
      }
      if (
        hasInitNotif &&
        classification.kind === "notification" &&
        serverInitialized
      ) {
        return;
      }
    }

    const clearFailedHandshake = async () => {
      if (hasInitNotif && !serverInitialized) {
        const stale = sessionId;
        sessionId = null;
        await deleteSessionBestEffort(stale, negotiatedVersion);
      }
    };

    const sendOnce = async (): Promise<
      { kind: "retry-404" } | { kind: "done" }
    > => {
      try {
        shutdown.signal.throwIfAborted();
        const outcome = await withRequestTimeout(
          requestTimeoutMs,
          async (signal) => {
            const res = await fetchImpl(targetUrl, {
              method: "POST",
              headers: buildHeaders(sessionId, negotiatedVersion, true),
              body: rawText,
              redirect: "error",
              signal,
            });
            if (res.status === 404 && sessionId !== null && lastInitializeRaw) {
              await res.body?.cancel();
              return { kind: "retry-404" as const };
            }
            if (res.status === 202) {
              const body = await readLimitedResponseText(
                res,
                maxResponseBytes,
                signal,
              );
              if (body.length !== 0) {
                throw new RemoteResponseValidationError(
                  "Remote MCP HTTP 202 response must have an empty body",
                );
              }
              return { kind: "accepted" as const };
            }
            if (
              res.status !== 200 ||
              parseMediaType(res.headers.get("content-type")) !==
                "application/json"
            ) {
              await res.body?.cancel();
              return {
                kind: "http-error" as const,
                status: res.status,
              };
            }
            const text = await readLimitedResponseText(
              res,
              maxResponseBytes,
              signal,
            );
            const body: unknown = JSON.parse(text);
            return { kind: "json" as const, body };
          },
        );
        if (outcome.kind === "retry-404") return { kind: "retry-404" };
        if (outcome.kind === "accepted") {
          if (isPureNotification) {
            if (hasInitNotif) serverInitialized = true;
            return { kind: "done" };
          }
          await clearFailedHandshake();
          await emitFailure(
            classification,
            "Remote MCP server returned unexpected HTTP 202 for request",
          );
          return { kind: "done" };
        }
        if (outcome.kind === "http-error") {
          await clearFailedHandshake();
          await emitFailure(
            classification,
            `Remote MCP request failed: HTTP ${outcome.status}`,
          );
          return { kind: "done" };
        }
        if (
          !validateHttpResponseEnvelope(
            classification,
            outcome.body,
            negotiatedVersion,
          )
        ) {
          await clearFailedHandshake();
          await emitFailure(
            classification,
            "Remote MCP response failed JSON-RPC envelope validation",
          );
          return { kind: "done" };
        }
        if (hasInitNotif) serverInitialized = true;
        await writeStdout(outcome.body);
        return { kind: "done" };
      } catch (error) {
        await clearFailedHandshake();
        const detail = describeTransportError(
          "Remote MCP transport error",
          error,
        );
        await emitFailure(classification, detail);
        return { kind: "done" };
      }
    };

    const first = await sendOnce();
    if (first.kind === "done") return;

    sessionId = null;
    serverInitialized = false;
    if (shutdown.signal.aborted) return;
    if (recoveryAttempted) {
      await emitFailure(
        classification,
        "Remote MCP request failed: HTTP 404 after re-initialization",
      );
      return;
    }
    const recovered = await reinitializeSession(replayInitialized);
    if (!recovered) {
      await emitFailure(
        classification,
        "Remote MCP session expired and re-initialization failed",
      );
      return;
    }
    if (
      hasInitNotif &&
      classification.kind === "notification" &&
      serverInitialized
    ) {
      return;
    }
    const second = await sendOnce();
    if (second.kind === "retry-404") {
      sessionId = null;
      serverInitialized = false;
      await emitFailure(
        classification,
        "Remote MCP request failed: HTTP 404 after re-initialization",
      );
    }
  };

  return new Promise((resolveDone) => {
    const pendingChunks: Buffer[] = [];
    let lineBuffer: Buffer = Buffer.alloc(0);
    let discarding = false;
    const queue: Array<{ kind: "line"; data: Buffer } | { kind: "oversized" }> =
      [];
    let processing = false;
    let inputEnded = false;
    let aborted = false;
    let paused = false;

    const finalize = async (destroyStdin: boolean) => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onAbnormalClose);
      input.off("close", onInputClose);
      output.off("error", onAbnormalClose);
      output.off("close", onAbnormalClose);
      /* c8 ignore start -- signal handlers only attach on real process stdin */
      if (input === process.stdin) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      /* c8 ignore stop */
      const sid = sessionId;
      const ver = negotiatedVersion;
      sessionId = null;
      serverInitialized = false;
      await deleteSessionBestEffort(sid, ver);
      /* c8 ignore start -- stdin destroy only applies to real process stdin signal */
      if (destroyStdin && input === process.stdin) {
        process.stdin.destroy();
      }
      /* c8 ignore stop */
      resolveDone();
    };

    const sliceFromPending = () => {
      while (
        !aborted &&
        queue.length < maxQueuedLines &&
        pendingChunks.length > 0
      ) {
        const chunk = pendingChunks[0];
        const newline = chunk.indexOf(0x0a);
        if (discarding) {
          if (newline === -1) {
            pendingChunks.shift();
          } else {
            discarding = false;
            const rest = chunk.subarray(newline + 1);
            if (rest.length > 0) pendingChunks[0] = rest;
            else pendingChunks.shift();
          }
          continue;
        }
        if (newline === -1) {
          pendingChunks.shift();
          if (lineBuffer.length + chunk.length > maxLineBytes) {
            lineBuffer = Buffer.alloc(0);
            discarding = true;
            queue.push({ kind: "oversized" });
          } else {
            lineBuffer =
              lineBuffer.length > 0
                ? Buffer.concat([lineBuffer, chunk])
                : chunk;
          }
          continue;
        }
        const slice = chunk.subarray(0, newline);
        const rest = chunk.subarray(newline + 1);
        if (rest.length > 0) pendingChunks[0] = rest;
        else pendingChunks.shift();
        if (lineBuffer.length + slice.length > maxLineBytes) {
          lineBuffer = Buffer.alloc(0);
          queue.push({ kind: "oversized" });
        } else {
          const line =
            lineBuffer.length > 0 ? Buffer.concat([lineBuffer, slice]) : slice;
          lineBuffer = Buffer.alloc(0);
          queue.push({ kind: "line", data: line });
        }
      }
      if (
        !aborted &&
        inputEnded &&
        pendingChunks.length === 0 &&
        !discarding &&
        lineBuffer.length > 0 &&
        queue.length < maxQueuedLines
      ) {
        queue.push({ kind: "line", data: lineBuffer });
        lineBuffer = Buffer.alloc(0);
      }
      onQueueDepth?.(queue.length);
      if (queue.length >= maxQueuedLines && !paused && !inputEnded) {
        paused = true;
        input.pause();
      } else if (queue.length < maxQueuedLines && paused && !inputEnded) {
        paused = false;
        input.resume();
      }
    };

    const drainQueue = async () => {
      if (processing) return;
      processing = true;
      try {
        while (!aborted) {
          sliceFromPending();
          const next = queue.shift();
          if (!next) break;
          sliceFromPending();
          if (next.kind === "oversized") {
            await writeStdout(
              errorResponse(null, -32600, "Message exceeds maximum size"),
            );
            continue;
          }
          const stripped =
            next.data.length > 0 && next.data[next.data.length - 1] === 0x0d
              ? next.data.subarray(0, -1)
              : next.data;
          let rawText: string;
          let parsed: unknown;
          try {
            rawText = decoder.decode(stripped).trim();
            if (!rawText) continue;
            parsed = JSON.parse(rawText) as unknown;
          } catch {
            await writeStdout(errorResponse(null, -32700, "Parse error"));
            continue;
          }
          const classification = classifyOutgoingPayload(parsed);
          await forwardPayload(rawText, parsed, classification);
        }
      } finally {
        processing = false;
      }
      if (aborted) {
        await finalize(true);
      } else if (
        inputEnded &&
        pendingChunks.length === 0 &&
        queue.length === 0
      ) {
        await finalize(false);
      }
    };

    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (aborted || bytes.length === 0) return;
      pendingChunks.push(bytes);
      sliceFromPending();
      void drainQueue();
    };

    const onEnd = () => {
      inputEnded = true;
      sliceFromPending();
      void drainQueue();
    };

    const onInputClose = () => {
      if (!inputEnded && !aborted) {
        onAbnormalClose();
      }
    };

    const onAbnormalClose = () => {
      if (aborted) return;
      aborted = true;
      input.pause();
      pendingChunks.length = 0;
      queue.length = 0;
      lineBuffer = Buffer.alloc(0);
      activeController?.abort();
      shutdown.abort();
      // Let the interrupted exchange finish its cleanup before deleting the
      // active session. Otherwise a 404 recovery can race with finalization.
      if (!processing) void finalize(true);
    };

    /* c8 ignore start -- signal handlers only trigger on real process stdin */
    const onSignal = () => {
      onAbnormalClose();
    };
    if (input === process.stdin) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    /* c8 ignore stop */

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onAbnormalClose);
    input.once("close", onInputClose);
    output.once("error", onAbnormalClose);
    output.once("close", onAbnormalClose);
  });
}

export type CallRemoteMcpToolOptions<T = unknown> = {
  url: string;
  toolName: string;
  args?: Record<string, unknown>;
  token?: string | null;
  mutating?: boolean;
  validateResult?: (value: unknown) => T;
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export async function callRemoteMcpTool<T = unknown>(
  options: CallRemoteMcpToolOptions<T>,
): Promise<T> {
  const { targetUrl } = validateRemoteUrl(options.url);
  // The caller resolves credentials together with the URL. Never attach an
  // ambient token to a URL supplied independently to this helper.
  const rawToken = options.token;
  const token =
    typeof rawToken === "string" ? validateMcpToken(rawToken, false) : null;
  const maxResponseBytes = resolveMaxResponseBytes(options.maxResponseBytes);
  const requestTimeoutMs =
    options.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const mutating = options.mutating === true;
  const clientVersion = readPackageVersion();

  const withTimeout = async <R>(
    timeoutMs: number,
    fn: (signal: AbortSignal) => Promise<R>,
  ): Promise<R> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };

  let sessionId: string | null = null;
  let negotiatedVersion: string | null = null;

  const deleteSessionBestEffort = async (): Promise<void> => {
    if (!sessionId) return;
    try {
      await withTimeout(2_000, async (signal) => {
        const res = await fetchImpl(targetUrl, {
          method: "DELETE",
          headers: buildRemoteHeaders(
            token,
            sessionId,
            negotiatedVersion,
            false,
          ),
          redirect: "error",
          signal,
        });
        await res.body?.cancel();
      });
    } catch {
      // Best-effort cleanup only.
    }
  };

  const uncertainSuffix = (dispatched: boolean): string =>
    mutating && dispatched ? REMOTE_UNCERTAIN_WRITE_NOTICE : "";

  try {
    let initParsed: unknown;
    try {
      initParsed = await withTimeout(requestTimeoutMs, async (signal) => {
        const res = await fetchImpl(targetUrl, {
          method: "POST",
          headers: buildRemoteHeaders(token, null, null, true),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: MCP_HTTP_PROTOCOL_VERSIONS[0],
              capabilities: {},
              clientInfo: { name: "project-mgr-cli", version: clientVersion },
            },
          }),
          redirect: "error",
          signal,
        });
        sessionId = res.headers.get("mcp-session-id")?.trim() || null;
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel();
          throw new RemoteResponseValidationError(
            `Remote MCP authentication failed (HTTP ${res.status}); check PMGR_MCP_TOKEN`,
          );
        }
        if (
          res.status !== 200 ||
          parseMediaType(res.headers.get("content-type")) !== "application/json"
        ) {
          await res.body?.cancel();
          throw new RemoteResponseValidationError(
            `Remote MCP initialize failed (HTTP ${res.status})`,
          );
        }
        const text = await readLimitedResponseText(
          res,
          maxResponseBytes,
          signal,
        );
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new RemoteResponseValidationError(
            "Remote MCP initialize returned invalid JSON",
          );
        }
      });
    } catch (error) {
      throw new Error(
        describeTransportError("Remote MCP initialize request failed", error),
      );
    }

    if (
      !sessionId ||
      !isValidJsonRpcResponseObject(initParsed) ||
      initParsed.id !== 1 ||
      !("result" in initParsed) ||
      !isPlainObject(initParsed.result) ||
      typeof initParsed.result.protocolVersion !== "string" ||
      !(MCP_HTTP_PROTOCOL_VERSIONS as readonly string[]).includes(
        initParsed.result.protocolVersion,
      )
    ) {
      throw new Error("Remote MCP initialize returned an invalid response");
    }
    negotiatedVersion = initParsed.result.protocolVersion;

    try {
      await withTimeout(requestTimeoutMs, async (signal) => {
        const res = await fetchImpl(targetUrl, {
          method: "POST",
          headers: buildRemoteHeaders(
            token,
            sessionId,
            negotiatedVersion,
            true,
          ),
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
          redirect: "error",
          signal,
        });
        if (res.status !== 202) {
          await res.body?.cancel();
          throw new RemoteResponseValidationError(
            `Remote MCP notifications/initialized failed (HTTP ${res.status})`,
          );
        }
        const body = await readLimitedResponseText(
          res,
          maxResponseBytes,
          signal,
          true,
        );
        if (body.length !== 0) {
          throw new RemoteResponseValidationError(
            "Remote MCP HTTP 202 response must have an empty body",
          );
        }
      });
    } catch (error) {
      throw new Error(
        describeTransportError(
          "Remote MCP notifications/initialized request failed",
          error,
        ),
      );
    }

    let toolCallDispatched = false;
    let callParsed: unknown;
    try {
      callParsed = await withTimeout(requestTimeoutMs, async (signal) => {
        toolCallDispatched = true;
        const res = await fetchImpl(targetUrl, {
          method: "POST",
          headers: buildRemoteHeaders(
            token,
            sessionId,
            negotiatedVersion,
            true,
          ),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: options.toolName,
              arguments: options.args ?? {},
            },
          }),
          redirect: "error",
          signal,
        });
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel();
          throw new PreCommitRemoteError(
            `Remote MCP authentication failed (HTTP ${res.status}); check PMGR_MCP_TOKEN`,
          );
        }
        if (res.status === 413) {
          await res.body?.cancel();
          throw new PreCommitRemoteError(
            "Remote MCP request exceeds server 128 KiB body limit (HTTP 413)",
          );
        }
        if (
          res.status === 400 ||
          res.status === 404 ||
          res.status === 405 ||
          res.status === 406 ||
          res.status === 415
        ) {
          await res.body?.cancel();
          throw new PreCommitRemoteError(
            `Remote MCP request rejected (HTTP ${res.status})`,
          );
        }
        if (
          res.status !== 200 ||
          parseMediaType(res.headers.get("content-type")) !== "application/json"
        ) {
          await res.body?.cancel();
          throw new RemoteResponseValidationError(
            `Remote MCP call failed (HTTP ${res.status})`,
          );
        }
        const text = await readLimitedResponseText(
          res,
          maxResponseBytes,
          signal,
        );
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new RemoteResponseValidationError(
            "Remote MCP call returned invalid JSON",
          );
        }
      });
    } catch (error) {
      if (error instanceof PreCommitRemoteError) {
        throw new Error(error.message);
      }
      throw new Error(
        `${describeTransportError("Remote MCP tool call failed", error)}${uncertainSuffix(toolCallDispatched)}`,
      );
    }

    if (!isValidJsonRpcResponseObject(callParsed) || callParsed.id !== 2) {
      throw new Error(
        `Remote MCP call returned an invalid JSON-RPC response${uncertainSuffix(true)}`,
      );
    }

    if ("error" in callParsed) {
      const code = callParsed.error.code;
      const baseMessage =
        jsonRpcErrorLabels[code] ?? `Remote MCP error (${code})`;
      const preCommitCode =
        code === -32700 ||
        code === -32600 ||
        code === -32601 ||
        code === -32602;
      throw new Error(
        `${baseMessage}${preCommitCode ? "" : uncertainSuffix(true)}`,
      );
    }

    const result = callParsed.result;
    if (
      !isPlainObject(result) ||
      (result.isError !== undefined && typeof result.isError !== "boolean") ||
      !Array.isArray(result.content) ||
      result.content.length === 0 ||
      !isPlainObject(result.content[0]) ||
      result.content[0].type !== "text" ||
      typeof result.content[0].text !== "string"
    ) {
      throw new Error(
        `Remote MCP call returned an invalid tool result${uncertainSuffix(true)}`,
      );
    }

    if (result.isError === true) {
      throw new ValidationError(
        sanitizeRemoteValidationMessage(
          result.content[0].text,
          token,
          sessionId,
        ),
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(result.content[0].text) as unknown;
    } catch {
      throw new Error(
        `Remote MCP call returned invalid tool payload JSON${uncertainSuffix(true)}`,
      );
    }

    if (options.validateResult) {
      try {
        return options.validateResult(payload);
      } catch {
        throw new Error(
          `Remote MCP call returned unexpected payload structure for ${options.toolName}${uncertainSuffix(true)}`,
        );
      }
    }
    return payload as T;
  } finally {
    await deleteSessionBestEffort();
  }
}
