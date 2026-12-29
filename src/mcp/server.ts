/**
 * MCP server over the same core as the CLI and REST surfaces.
 *
 * Transport: JSON-RPC 2.0, one JSON object per line, on stdio (the MCP stdio
 * transport). Nothing here re-implements the loop — every tool is a thin call
 * into `PresenceEngine`, so a listing checked over MCP is the same observation,
 * the same three axes and the same drift report the CLI writes.
 *
 * Identity: this is a stdio transport, so the process boundary is the trust
 * boundary. The owner is supplied when the server is launched (CLI `--owner`),
 * never by the request — a tool call cannot ask for someone else's rows. A host
 * that needs per-caller identity mounts the engine behind its own transport
 * (REST with an `IdentityProvider`, or its own MCP server), not this one.
 */

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { diffRefusal, type PresenceEngine } from '../core/engine.js';
import type { ListingStatus, ListingType } from '../core/types.js';
import { ALLOWED_TRANSITIONS, LISTING_STATUSES, canTransition } from '../core/status.js';
import { isPinnableUrl, urlRefusal } from '../core/extract.js';
import { LISTING_TYPES } from '../core/profiles.js';

export const MCP_VERSION = '0.0.0';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

export interface McpOptions {
  engine: PresenceEngine;
  /** Owner every tool call is scoped to. Set at launch, never from the request. */
  ownerId: string;
  actor?: string | null;
}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function toolDefinitions(): McpTool[] {
  return [
    {
      name: 'list_listings',
      title: 'List listings',
      description:
        'List the listings this server owns, each with its three independent health axes (allowed, content, performance) and drift counts. Never a single combined score.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: LISTING_STATUSES,
            description: 'Only listings in this status.',
          },
          type: {
            type: 'string',
            enum: LISTING_TYPES,
            description: 'Only listings of this surface type.',
          },
          tag: { type: 'string', description: 'Only listings carrying this tag.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'import_listing',
      title: 'Import a listing',
      description:
        'Pin one URL, fetch it once, score it on three axes and store the observation. URL-first: the pin is the system of record. A fetch that fails returns an error with the listing still pinned.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http(s) URL to pin.' },
          type: {
            type: 'string',
            enum: LISTING_TYPES,
            description: 'Override the guessed surface type.',
          },
          name: { type: 'string', description: 'Override the listing name.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Labels to attach.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    {
      name: 'check_listing',
      title: 'Re-check a listing',
      description:
        'Fetch one listing again, re-score the three axes and report drift against the previous check. A refused page (bot challenge, robots) is a blocked state, not a diff.',
      inputSchema: {
        type: 'object',
        properties: {
          listing: { type: 'string', description: 'Listing id or its pinned URL.' },
        },
        required: ['listing'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_diff',
      title: 'Get the diff',
      description:
        'Drift between the last two checks of a listing, classified liveness / policy / material / cosmetic. Null when there is only one observation: a baseline is not a delta.',
      inputSchema: {
        type: 'object',
        properties: {
          listing: { type: 'string', description: 'Listing id or its pinned URL.' },
        },
        required: ['listing'],
        additionalProperties: false,
      },
    },
    {
      name: 'transition_listing',
      title: 'Move a listing through its lifecycle',
      description:
        "Move one listing to a new status in the kernel's status machine (target, verified, applied, in_review, live, rejected, declined, lapsed). The verdict is the kernel's own transition table: a refused move is a tool error that carries `from`, `to` and the allowed set, so a client can offer only legal moves. Each move records one `status_changed` event with its actor.",
      inputSchema: {
        type: 'object',
        properties: {
          listing: { type: 'string', description: 'Listing id or its pinned URL.' },
          to: {
            type: 'string',
            enum: LISTING_STATUSES,
            description: 'The status to move to.',
          },
          actor: {
            type: 'string',
            description: 'Who is making the move, recorded on the event. Defaults to the server launch actor.',
          },
        },
        required: ['listing', 'to'],
        additionalProperties: false,
      },
    },
  ];
}

export type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** One response, or one per request in a JSON-RPC batch. */
export type JsonRpcPayload = JsonRpcResponse | JsonRpcResponse[];

export interface McpHandler {
  handle(message: unknown): Promise<JsonRpcPayload | null>;
}

/** Protocol-level failure codes. Tool-level failures stay inside a tool result. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export function createMcpHandler(options: McpOptions): McpHandler {
  const ownerId = options.ownerId;
  const tools = toolDefinitions();

  async function toolCall(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    const record = asRecord(params);
    const name = typeof record?.name === 'string' ? record.name : '';
    const args = asRecord(record?.arguments) ?? {};
    if (!tools.some((tool) => tool.name === name)) {
      return errorResponse(id, INVALID_PARAMS, `unknown tool: ${name || '(none)'}`, {
        tools: tools.map((tool) => tool.name),
      });
    }
    try {
      return okResponse(id, await runTool(name, args));
    } catch (cause) {
      return okResponse(id, toolError(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function runTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case 'list_listings':
        return listListings(args);
      case 'import_listing':
        return importListing(args);
      case 'check_listing':
        return checkListing(args);
      case 'get_diff':
        return getDiff(args);
      case 'transition_listing':
        return transitionListing(args);
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }

  async function listListings(args: Record<string, unknown>): Promise<ToolResult> {
    const status = optionalEnum(args.status, STATUSES, 'status');
    const type = optionalEnum(args.type, TYPES, 'type');
    const summaries = await options.engine.list({
      ownerId,
      ...(status ? { status: [status as ListingStatus] } : {}),
      ...(type ? { type: [type as ListingType] } : {}),
      ...(typeof args.tag === 'string' && args.tag ? { tag: args.tag } : {}),
    });
    return jsonResult({
      listings: summaries.map((summary) => ({
        id: summary.listing.id,
        url: summary.listing.url,
        name: summary.listing.name,
        type: summary.listing.type,
        status: summary.listing.status,
        lastCheckedAt: summary.listing.lastCheckedAt,
        axes: summary.health.map((score) => ({ axis: score.axis, status: score.status, score: score.score })),
        drift: summary.drift ? summary.drift.counts : null,
      })),
      count: summaries.length,
    });
  }

  async function importListing(args: Record<string, unknown>): Promise<ToolResult> {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) {
      throw new Error('import_listing needs an absolute http(s) url');
    }
    if (!isPinnableUrl(url)) {
      // The kernel's own sentence, not a second opinion: one vocabulary across every surface.
      throw new Error(urlRefusal(url));
    }
    const type = optionalEnum(args.type, TYPES, 'type');
    const tags = Array.isArray(args.tags)
      ? args.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
      : undefined;
    const [result] = await options.engine.importUrls([url], {
      ownerId,
      actor: options.actor ?? null,
      ...(type ? { type: type as ListingType } : {}),
      ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
      ...(tags?.length ? { tags } : {}),
    });
    if (!result) throw new Error('the import produced no result');
    const payload = {
      listing: listingJson(result),
      created: result.created,
      error: result.error,
    };
    // A failed fetch is reported as a failed tool call, but with the pinned listing attached:
    // the row exists, the observation does not.
    if (result.error && !result.observation) {
      return { ...toolError(`fetch failed: ${result.error}`, payload) };
    }
    return jsonResult(payload);
  }

  async function checkListing(args: Record<string, unknown>): Promise<ToolResult> {
    const target = requiredString(args, 'listing', 'check_listing');
    const listing = await ownedListing(target);
    const [result] = await options.engine.check({ ids: [listing.id] });
    if (!result) throw new Error(`listing not found: ${target}`);
    const payload = {
      listing: listingJson(result),
      drift: result.drift ? { counts: result.drift.counts, changes: result.drift.changes } : null,
      error: result.error,
      ...(result.refusal ? { refusal: result.refusal } : {}),
    };
    // A conflict, not a fetch failure: the page this pin now answers under is another owner's
    // listing (`listing_owned`) or the same owner's other listing for one page (`listing_duplicate`).
    // The kernel's sentence, not an outage prefix.
    if (result.refusal) return toolError(result.error ?? result.refusal, payload);
    if (result.error && !result.observation) return toolError(`fetch failed: ${result.error}`, payload);
    return jsonResult(payload);
  }

  async function getDiff(args: Record<string, unknown>): Promise<ToolResult> {
    const target = requiredString(args, 'listing', 'get_diff');
    const listing = await ownedListing(target);
    // Null is an answer here: one observation is a baseline, and the kernel does not invent a delta.
    const state = await options.engine.diffState(listing.id);
    if (!state?.report) {
      return jsonResult({
        diff: null,
        observations: state?.observations ?? 0,
        reason: diffRefusal(state?.observations ?? 0),
      });
    }
    return jsonResult({ diff: state.report, observations: state.observations });
  }

  /**
   * Move one listing through the status machine. The verdict is `engine.transition` — the kernel's
   * own table, never a second one here. A refused move is a tool result error carrying the kernel's
   * sentence plus `allowed` read from `ALLOWED_TRANSITIONS` at answer time, the same shape the REST
   * door's 409 and the CLI verb print, so a client can offer only legal moves.
   */
  async function transitionListing(args: Record<string, unknown>): Promise<ToolResult> {
    const target = requiredString(args, 'listing', 'transition_listing');
    const to = requiredEnum(args, 'to', STATUSES, 'transition_listing') as ListingStatus;
    const listing = await ownedListing(target);
    const from = listing.status;
    const actor =
      typeof args.actor === 'string' && args.actor.trim() ? args.actor.trim() : options.actor ?? null;
    try {
      const moved = await options.engine.transition(listing.id, to, actor);
      return jsonResult({
        from,
        to: moved.status,
        listing: {
          id: moved.id,
          url: moved.url,
          name: moved.name,
          type: moved.type,
          status: moved.status,
          claimState: moved.claimState,
          howWeKnow: moved.howWeKnow,
          updatedAt: moved.updatedAt,
        },
      });
    } catch (cause) {
      // The engine refuses through `canTransition`; ask the same function whether this throw is
      // that refusal. Anything else (a store failure) stays a plain error.
      const verdict = canTransition(from, to);
      if (!verdict.ok) {
        return toolError(verdict.reason, { from, to, allowed: ALLOWED_TRANSITIONS[from] });
      }
      throw cause;
    }
  }

  /** Resolve inside the launch owner's rows. Another owner's id is "not found", never forbidden. */
  async function ownedListing(target: string) {
    const listing = await options.engine.ownedListing(ownerId, target);
    if (!listing) {
      throw new Error(`listing not found: ${target}`);
    }
    return listing;
  }

  async function handleOne(message: unknown): Promise<JsonRpcResponse | null> {
    const record = asRecord(message);
    if (!record || record.jsonrpc !== '2.0' || typeof record.method !== 'string') {
      const id = (record?.id as JsonRpcId) ?? null;
      // A notification-shaped message with no method is dropped, not answered.
      if (record && record.id === undefined) return null;
      return errorResponse(id, INVALID_REQUEST, 'expected a JSON-RPC 2.0 request object');
    }

    const hasId = 'id' in record;
    const id = (record.id as JsonRpcId) ?? null;
    const method = record.method;
    const params = record.params;

    if (!hasId) {
      // Notifications (initialized, cancelled, …) take no response.
      return null;
    }

    switch (method) {
      case 'initialize': {
        const requested = asRecord(params)?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : MCP_PROTOCOL_VERSION;
        return okResponse(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'presencekit', version: MCP_VERSION },
          instructions:
            'URL-first presence/listings kernel. Import pins a URL and scores it on three independent axes (allowed, content, performance) — never one number. Discovery is a port with a null implementation.',
        });
      }
      case 'ping':
        return okResponse(id, {});
      case 'tools/list':
        return okResponse(id, { tools });
      case 'tools/call':
        return toolCall(id, params);
      default:
        return errorResponse(id, METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  return {
    async handle(message: unknown): Promise<JsonRpcPayload | null> {
      if (!Array.isArray(message)) return handleOne(message);
      if (message.length === 0) return errorResponse(null, INVALID_REQUEST, 'empty batch');
      const responses: JsonRpcResponse[] = [];
      for (const item of message) {
        const response = await handleOne(item);
        if (response) responses.push(response);
      }
      return responses.length ? responses : null;
    },
  };
}

export interface StdioOptions extends McpOptions {
  input?: Readable;
  output?: Writable;
  onError?: (error: unknown) => void;
}

/**
 * Read newline-delimited JSON-RPC on `input`, write one JSON object per line on `output`.
 * stdout carries protocol only: diagnostics go to stderr through `onError`.
 * Resolves when the input stream closes.
 */
export async function serveStdio(options: StdioOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handler = createMcpHandler(options);
  const lines = createInterface({ input, crlfDelay: Infinity });

  const write = (payload: unknown) => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      write(errorResponse(null, PARSE_ERROR, 'invalid JSON: one JSON-RPC request per line'));
      continue;
    }
    try {
      const response = await handler.handle(message);
      if (response) write(response);
    } catch (cause) {
      options.onError?.(cause);
      const id = asRecord(message)?.id;
      write(
        errorResponse(
          typeof id === 'string' || typeof id === 'number' ? id : null,
          INTERNAL_ERROR,
          cause instanceof Error ? cause.message : String(cause),
        ),
      );
    }
  }
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  data: unknown;
}

function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], data };
}

function toolError(message: string, data?: unknown): ToolResult {
  // The message is the error: it comes last so a payload field named `error` cannot silently replace
  // it (measured: `fetch failed: …` never reached a client because the payload's own `error` won the
  // spread, so a failed fetch and an ownership conflict read identically).
  const body = data === undefined ? { error: message } : { ...asRecord(data), error: message };
  return {
    content: [{ type: 'text', text: JSON.stringify(body ?? { error: message }, null, 2) }],
    isError: true,
    data: body,
  };
}

/** The result a client sees: for `tools/call` an MCP content block set, for everything else the
 * protocol object itself. */
function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

// The status vocabulary is the transition table's own keys — never a second hand-kept list.
const STATUSES: readonly string[] = LISTING_STATUSES;
const TYPES: readonly string[] = LISTING_TYPES;

function optionalEnum(value: unknown, allowed: readonly string[], field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function requiredString(args: Record<string, unknown>, key: string, tool: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${tool} needs a non-empty "${key}" (a listing id or its URL)`);
  }
  return value.trim();
}

/** A required closed-vocabulary argument: missing or unknown is one error naming every allowed word. */
function requiredEnum(args: Record<string, unknown>, key: string, allowed: readonly string[], tool: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${tool} needs "${key}" to be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function listingJson(result: {
  listing: {
    id: string;
    url: string;
    name: string | null;
    type: string;
    status: string;
    claimState: string;
    howWeKnow: string;
    lastCheckedAt: string | null;
  };
  health: Array<{ axis: string; status: string; score: number | null; checks: unknown }>;
  observation: { httpStatus: number; fetchedAt: string } | null;
  error?: string | null;
}) {
  return {
    id: result.listing.id,
    url: result.listing.url,
    name: result.listing.name,
    type: result.listing.type,
    status: result.listing.status,
    claimState: result.listing.claimState,
    howWeKnow: result.listing.howWeKnow,
    lastCheckedAt: result.listing.lastCheckedAt,
    observedStatus: result.observation?.httpStatus ?? null,
    axes: result.health.map((score) => ({
      axis: score.axis,
      status: score.status,
      score: score.score,
      checks: score.checks,
    })),
  };
}
