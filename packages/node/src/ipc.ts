import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { ErrorCodes, ExecutionModeSchema, PeerLimitsSchema, RpcError } from "@konexa/core";
import type { KonexaNode } from "./node.ts";
import { paths } from "./store.ts";

/**
 * IPC local entre o daemon e clientes (MCP, CLI). Unix socket 0600 em diretório
 * 0700 (ou named pipe no Windows) + token aleatório em arquivo 0600: só o
 * usuário local dono de `~/.konexa` consegue falar com o daemon.
 * Protocolo: JSON por linha `{id, token, method, params}` → `{id, result|error}`.
 */
export function ipcPath(home: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\konexa-${createHash("sha256").update(home).digest("hex").slice(0, 16)}`;
  }
  return join(home, "konexa.sock");
}

const IpcRequestSchema = z.object({
  id: z.number().int(),
  token: z.string(),
  method: z.string(),
  params: z.unknown().optional(),
});

const S = {
  sendTask: z.object({
    peer: z.string().min(1),
    skill: z.string().min(1).default("general"),
    input: z.string().min(1),
    parentTaskId: z.string().nullable().optional(),
    waitMs: z.number().int().min(0).max(600_000).default(0),
  }),
  taskId: z.object({ taskId: z.string().min(1), refresh: z.boolean().default(false) }),
  wait: z.object({ taskId: z.string().min(1), waitMs: z.number().int().min(0).max(600_000) }),
  reply: z.object({
    taskId: z.string().min(1),
    output: z.string(),
    state: z.enum(["completed", "failed", "input-required"]).default("completed"),
  }),
  share: z.object({
    peers: z.array(z.string().min(1)).min(1),
    item: z.object({
      id: z.string().optional(),
      title: z.string().min(1),
      content: z.string(),
      tags: z.array(z.string()).optional(),
    }),
  }),
  search: z.object({ query: z.string(), limit: z.number().int().min(1).max(100).default(20) }),
  inviteCreate: z.object({ ttlHours: z.number().positive().max(24 * 30).default(24), grants: PeerLimitsSchema.partial().default({}) }),
  inviteAccept: z.object({
    code: z.string().min(1),
    name: z.string().optional(),
    mode: ExecutionModeSchema.optional(),
    preset: z.enum(["claude", "codex", "gemini"]).optional(),
  }),
};

function p<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, v: unknown): T {
  const r = schema.safeParse(v ?? {});
  if (!r.success) throw new RpcError(ErrorCodes.InvalidParams, `Parâmetros inválidos: ${r.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
  return r.data;
}

export async function handleIpc(node: KonexaNode, method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case "status":
      return { publicKey: node.publicKey, fingerprint: node.fingerprint, card: node.card().card };
    case "peers":
      return node.listPeers();
    case "sendTask": {
      const a = p(S.sendTask, params);
      const t = await node.sendTask(a);
      return a.waitMs > 0 ? node.waitForTask(t.id, a.waitMs) : t;
    }
    case "taskStatus": {
      const a = p(S.taskId, params);
      if (a.refresh) return node.refreshTask(a.taskId);
      const t = node.getTask(a.taskId);
      if (!t) throw new RpcError(ErrorCodes.TaskNotFound, "Tarefa não encontrada.");
      return t;
    }
    case "waitTask": {
      const a = p(S.wait, params);
      return node.waitForTask(a.taskId, a.waitMs);
    }
    case "cancelTask":
      return node.cancelTask(p(S.taskId, params).taskId);
    case "inbox":
      return node.inbox();
    case "reply": {
      const a = p(S.reply, params);
      return node.reply(a.taskId, a.output, a.state);
    }
    case "shareKnowledge": {
      const a = p(S.share, params);
      return node.shareKnowledge(a.peers, a.item);
    }
    case "searchKnowledge": {
      const a = p(S.search, params);
      return node.searchKnowledge(a.query, a.limit);
    }
    case "inviteCreate": {
      const a = p(S.inviteCreate, params);
      return node.createInvite({ ttlMs: a.ttlHours * 3_600_000, grants: a.grants });
    }
    case "inviteAccept": {
      const { code, ...local } = p(S.inviteAccept, params);
      const clean = Object.fromEntries(Object.entries(local).filter(([, v]) => v !== undefined));
      return node.acceptInvite(code, clean);
    }
    default:
      throw new RpcError(ErrorCodes.MethodNotFound, `Método IPC desconhecido: ${method}`);
  }
}

export interface IpcServer {
  path: string;
  close(): Promise<void>;
}

export async function startIpcServer(node: KonexaNode, opts: { path?: string } = {}): Promise<IpcServer> {
  const path = opts.path ?? ipcPath(node.home);
  const token = randomBytes(32).toString("hex");
  writeFileSync(paths(node.home).socketToken, token, { mode: 0o600 });
  const tokenBuf = Buffer.from(token);
  if (process.platform !== "win32" && existsSync(path)) unlinkSync(path);

  const server = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > 8 * 1024 * 1024) {
        sock.destroy();
        return;
      }
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) void respond(line);
      }
    });
    const respond = async (line: string) => {
      let id: number | null = null;
      try {
        const req = IpcRequestSchema.parse(JSON.parse(line));
        id = req.id;
        const given = Buffer.from(req.token);
        if (given.length !== tokenBuf.length || !timingSafeEqual(given, tokenBuf)) {
          throw new RpcError(ErrorCodes.Unauthorized, "Token IPC inválido.");
        }
        const result = await handleIpc(node, req.method, req.params);
        sock.write(`${JSON.stringify({ id, result: result ?? null })}\n`);
      } catch (e) {
        const err = e instanceof RpcError ? e.toJSON() : { code: ErrorCodes.InternalError, message: (e as Error).message };
        if (!sock.destroyed) sock.write(`${JSON.stringify({ id, error: err })}\n`);
      }
    };
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return {
    path,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export class IpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "IpcError";
    this.code = code;
  }
}

/** Cliente IPC usado pelo servidor MCP e pela CLI. */
export class IpcClient {
  private readonly sock: net.Socket;
  private readonly token: string;
  private nextId = 1;
  private buf = "";
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(sock: net.Socket, token: string) {
    this.sock = sock;
    this.token = token;
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        const msg = JSON.parse(line) as { id: number; result?: unknown; error?: { code: number; message: string } };
        const pend = this.pending.get(msg.id);
        if (!pend) continue;
        this.pending.delete(msg.id);
        if (msg.error) pend.reject(new IpcError(msg.error.code, msg.error.message));
        else pend.resolve(msg.result);
      }
    });
    const fail = () => {
      for (const v of this.pending.values()) v.reject(new Error("Conexão com o daemon encerrada."));
      this.pending.clear();
    };
    sock.on("close", fail);
    sock.on("error", fail);
  }

  static connect(home: string, path = ipcPath(home)): Promise<IpcClient> {
    const tokenPath = paths(home).socketToken;
    if (!existsSync(tokenPath)) {
      return Promise.reject(new Error("Daemon não encontrado. Rode `konexa start` primeiro."));
    }
    const token = readFileSync(tokenPath, "utf8").trim();
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(path);
      sock.once("connect", () => resolve(new IpcClient(sock, token)));
      sock.once("error", () => reject(new Error("Não foi possível conectar ao daemon. Rode `konexa start`.")));
    });
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.sock.write(`${JSON.stringify({ id, token: this.token, method, params })}\n`);
    });
  }

  close(): void {
    this.sock.end();
  }
}
