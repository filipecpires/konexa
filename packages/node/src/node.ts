import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import DHT from "hyperdht";
import type { ConnectOptions, NoiseSocket, Server, ServerOptions } from "hyperdht";
import {
  ErrorCodes,
  HARD_MAX_DEPTH,
  HelloParamsSchema,
  KnowledgeShareParamsSchema,
  MessageSendParamsSchema,
  P2PMethods,
  PROTOCOL_VERSION,
  PeerConfigSchema,
  PeerLimitsSchema,
  RedeemParamsSchema,
  ReplayGuard,
  RpcError,
  SlidingWindowLimiter,
  TERMINAL_STATES,
  TaskIdParamsSchema,
  TaskUpdateParamsSchema,
  buildAgentCard,
  buildUntrustedPrompt,
  createInvite,
  decodeInvite,
  fingerprint,
  isExpired,
  openEnvelope,
  resolveCommand,
  sealEnvelope,
  skillAllowed,
  verifyAgentCard,
} from "@konexa/core";
import type {
  A2AMessage,
  A2ATask,
  Envelope,
  ExecutionMode,
  Identity,
  JsonRpcMessage,
  KnowledgeItem,
  PeerConfig,
  PeerLimits,
  SignedAgentCard,
  TaskState,
} from "@konexa/core";
import { FrameDecoder, encodeFrame } from "./framing.ts";
import { runCommand } from "./executor.ts";
import { ConfigStore, StateStore, ensureDir, loadOrCreateIdentity } from "./store.ts";
import type { KnowledgeRecord, TaskRecord } from "./store.ts";

export interface KonexaNodeOptions {
  home: string;
  /** Instância DHT injetada (ex.: nó da testnet local nos testes). */
  dht?: DHT;
  /** Opções extras de conexão (ex.: forçar relay em teste). */
  connectOptions?: ConnectOptions;
  serverOptions?: ServerOptions;
  /** Força o uso de relay (sem tentar conexão direta). Só para teste/diagnóstico. */
  relayMode?: "fallback" | "always";
  requestTimeoutMs?: number;
  /** Relógio injetável (testes de janela deslizante). */
  now?: () => number;
  /** Logger sem segredos. Padrão: silencioso. */
  log?: (msg: string) => void;
}

export interface PeerInfo {
  publicKey: string;
  fingerprint: string;
  name: string;
  mode: ExecutionMode;
  limits: PeerLimits;
  connected: boolean;
  card: SignedAgentCard["card"] | null;
  expired: boolean;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface Conn {
  socket: NoiseSocket;
  remote: string;
  decoder: FrameDecoder;
  pending: Map<string, Pending>;
  open: Promise<void>;
  helloDone: boolean;
  closed: boolean;
}

/**
 * Nó Konexa: identidade Ed25519, servidor HyperDHT (Noise E2E + hole punching,
 * relay cego como reserva), protocolo A2A sobre JSON-RPC em envelopes assinados.
 * Todas as permissões são aplicadas por quem RECEBE.
 */
export class KonexaNode extends EventEmitter {
  readonly home: string;
  readonly identity: Identity;
  readonly publicKey: string;
  readonly config: ConfigStore;
  readonly state: StateStore;
  private readonly opts: KonexaNodeOptions;
  private readonly now: () => number;
  private readonly limiter: SlidingWindowLimiter;
  private readonly replay = new ReplayGuard();
  private readonly conns = new Map<string, Conn>();
  private readonly running = new Map<string, AbortController>();
  /** Atualizações que chegaram antes de `sendTask` registrar a tarefa (mesmo frame TCP). */
  private readonly earlyUpdates = new Map<string, { remote: string; task: A2ATask }>();
  private readonly ownsDht: boolean;
  private dht: DHT | null;
  private server: Server | null = null;
  private stopped = false;

  constructor(opts: KonexaNodeOptions) {
    super();
    this.opts = opts;
    this.home = opts.home;
    ensureDir(this.home);
    this.identity = loadOrCreateIdentity(this.home).identity;
    this.publicKey = this.identity.publicKey.toString("hex");
    this.config = new ConfigStore(this.home);
    this.state = new StateStore(this.home);
    this.now = opts.now ?? Date.now;
    this.limiter = new SlidingWindowLimiter(this.now);
    this.dht = opts.dht ?? null;
    this.ownsDht = !opts.dht;
  }

  get fingerprint(): string {
    return fingerprint(this.identity.publicKey);
  }

  card(): SignedAgentCard {
    const n = this.config.get().node;
    return buildAgentCard(this.identity, { name: n.name, description: n.description, skills: n.skills });
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  // ------------------------------------------------------------------ ciclo de vida

  async start(): Promise<void> {
    if (!this.dht) {
      const { bootstrap, host } = this.config.get().network;
      this.dht = new DHT({ ...(bootstrap.length > 0 ? { bootstrap } : {}), ...(host ? { host } : {}) });
    }
    await this.dht.ready();
    this.server = this.dht.createServer(
      {
        ...this.opts.serverOptions,
        // Firewall na camada de rede: só pares aceitos (ou um convite pendente válido).
        firewall: (remotePublicKey: Buffer) => !this.admits(remotePublicKey.toString("hex")),
      },
      (socket) => this.attach(socket, true),
    );
    await this.server.listen({ publicKey: this.identity.publicKey, secretKey: this.identity.secretKey });
    this.log(`nó ${this.fingerprint} ouvindo na DHT`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const ac of this.running.values()) ac.abort();
    for (const c of this.conns.values()) c.socket.destroy();
    this.conns.clear();
    if (this.server) await this.server.close();
    if (this.dht && this.ownsDht) await this.dht.destroy();
    this.state.flush();
  }

  /** Decide se um par remoto pode sequer abrir conexão. */
  private admits(remote: string): boolean {
    if (this.stopped) return false;
    if (this.config.get().peers[remote]) return true;
    const t = this.now();
    return Object.values(this.state.data.invites).some(
      (i) => i.redeemedBy === null && new Date(i.expiresAt).getTime() > t,
    );
  }

  // ------------------------------------------------------------------ conexões

  private attach(socket: NoiseSocket, inbound: boolean): Conn {
    const remote = socket.remotePublicKey ? socket.remotePublicKey.toString("hex") : "";
    const conn: Conn = {
      socket,
      remote,
      decoder: new FrameDecoder(),
      pending: new Map(),
      helloDone: false,
      closed: false,
      open: inbound
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", (e: Error) => reject(e));
            socket.once("close", () => reject(new Error("conexão encerrada antes de abrir")));
          }),
    };
    conn.open.catch(() => {});
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = conn.decoder.push(chunk);
      } catch {
        this.log("frame inválido; encerrando conexão");
        socket.destroy();
        return;
      }
      for (const f of frames) void this.onFrame(conn, f);
    });
    socket.on("error", (e: Error) => this.log(`erro de socket: ${e.message}`));
    socket.on("close", () => {
      conn.closed = true;
      for (const p of conn.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("conexão encerrada"));
      }
      conn.pending.clear();
      if (this.conns.get(conn.remote) === conn) this.conns.delete(conn.remote);
    });
    if (inbound && remote) this.conns.set(remote, conn);
    return conn;
  }

  private connectOptions(withRelay: boolean): ConnectOptions {
    const relays = this.config.get().network.relays.map((r) => Buffer.from(r, "hex"));
    const o: ConnectOptions = { keyPair: { publicKey: this.identity.publicKey, secretKey: this.identity.secretKey } };
    Object.assign(o, this.opts.connectOptions);
    if (withRelay && relays.length > 0) o.relayThrough = relays;
    return o;
  }

  private async dial(remote: string): Promise<Conn> {
    if (!this.dht) throw new Error("nó não iniciado");
    const tryOnce = async (withRelay: boolean): Promise<Conn> => {
      const socket = this.dht!.connect(Buffer.from(remote, "hex"), this.connectOptions(withRelay));
      const conn = this.attach(socket, false);
      conn.remote = remote;
      await conn.open;
      return conn;
    };
    const hasRelays = this.config.get().network.relays.length > 0;
    if (this.opts.relayMode === "always" && hasRelays) return tryOnce(true);
    try {
      return await tryOnce(false);
    } catch (err) {
      if (!hasRelays) throw err;
      this.log("conexão direta falhou; tentando relay cego");
      return tryOnce(true);
    }
  }

  /** Abre (ou reutiliza) conexão com um par aceito e faz o handshake (Agent Card). */
  private async ensureConn(remote: string): Promise<Conn> {
    const existing = this.conns.get(remote);
    if (existing && !existing.closed && existing.helloDone) return existing;
    const conn = existing && !existing.closed ? existing : await this.dial(remote);
    this.conns.set(remote, conn);
    if (!conn.helloDone) {
      const res = await this.call(conn, P2PMethods.hello, { protocol: PROTOCOL_VERSION, card: this.card() });
      this.storeCard(remote, (res as { card?: unknown }).card);
      conn.helloDone = true;
    }
    return conn;
  }

  private storeCard(remote: string, raw: unknown): SignedAgentCard {
    const card = verifyAgentCard(raw, remote);
    if (!card) throw new RpcError(ErrorCodes.InvalidSignature, "Agent Card inválido ou não assinado pelo par.");
    this.state.data.peerCards[remote] = card;
    this.state.flush();
    return card;
  }

  private write(conn: Conn, msg: JsonRpcMessage): void {
    if (conn.closed) throw new Error("conexão encerrada");
    conn.socket.write(encodeFrame(sealEnvelope(this.identity, conn.remote, msg, this.now())));
  }

  private call(conn: Conn, method: string, params: unknown): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new Error(`tempo esgotado aguardando ${method}`));
      }, this.opts.requestTimeoutMs ?? 15_000);
      conn.pending.set(id, { resolve, reject, timer });
      try {
        this.write(conn, { jsonrpc: "2.0", id, method, params });
      } catch (e) {
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Requisição JSON-RPC genérica a um par aceito. */
  async request(peer: string, method: string, params: unknown): Promise<unknown> {
    this.requirePeer(peer);
    const conn = await this.ensureConn(peer);
    return this.call(conn, method, params);
  }

  /**
   * Envia um objeto arbitrário como frame (sem assinar). Baixo nível: usado em
   * testes de rejeição de assinatura e diagnóstico. Resolve com a resposta crua.
   */
  async sendRawFrame(peer: string, frame: unknown, awaitId?: string): Promise<unknown> {
    const conn = await this.ensureConn(peer);
    if (!awaitId) {
      conn.socket.write(encodeFrame(frame));
      return undefined;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("tempo esgotado")), 10_000);
      conn.pending.set(awaitId, { resolve, reject, timer });
      conn.socket.write(encodeFrame(frame));
    });
  }

  sealFor(peer: string, msg: JsonRpcMessage): Envelope {
    return sealEnvelope(this.identity, peer, msg, this.now());
  }

  // ------------------------------------------------------------------ recepção

  private async onFrame(conn: Conn, raw: unknown): Promise<void> {
    const opened = openEnvelope(raw, {
      remotePublicKey: conn.remote,
      localPublicKey: this.publicKey,
      replay: this.replay,
      now: this.now(),
    });
    if (!opened.ok) {
      this.log(`envelope rejeitado: ${opened.reason}`);
      const id = extractId(raw);
      if (id !== null) {
        this.safeWrite(conn, {
          jsonrpc: "2.0",
          id,
          error: { code: ErrorCodes.InvalidSignature, message: `Mensagem rejeitada (${opened.reason}).` },
        });
      }
      return;
    }
    const msg = opened.envelope.msg;
    if ("method" in msg) {
      const isRequest = "id" in msg;
      try {
        const result = await this.dispatch(conn, msg.method, msg.params);
        if (isRequest) this.safeWrite(conn, { jsonrpc: "2.0", id: msg.id, result: result ?? null });
      } catch (e) {
        const err =
          e instanceof RpcError ? e : new RpcError(ErrorCodes.InternalError, "Erro interno ao processar a mensagem.");
        if (!(e instanceof RpcError)) this.log(`erro interno: ${(e as Error).message}`);
        if (isRequest) this.safeWrite(conn, { jsonrpc: "2.0", id: msg.id, error: err.toJSON() });
        if (err.code === ErrorCodes.Unauthorized) conn.socket.end();
      }
      return;
    }
    if (msg.id === null) return;
    const p = conn.pending.get(String(msg.id));
    if (!p) return;
    conn.pending.delete(String(msg.id));
    clearTimeout(p.timer);
    if ("error" in msg) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private safeWrite(conn: Conn, msg: JsonRpcMessage): void {
    try {
      this.write(conn, msg);
    } catch {
      /* conexão caiu */
    }
  }

  private async dispatch(conn: Conn, method: string, params: unknown): Promise<unknown> {
    const remote = conn.remote;
    const peerCfg = this.config.get().peers[remote];

    if (!peerCfg) {
      if (method === P2PMethods.redeemInvite) return this.onRedeem(conn, params);
      throw new RpcError(ErrorCodes.Unauthorized, "Par desconhecido: aceite um convite antes.");
    }
    if (isExpired(peerCfg.limits, new Date(this.now()))) {
      throw new RpcError(ErrorCodes.RelationExpired, "A relação com este par expirou.");
    }

    switch (method) {
      case P2PMethods.hello: {
        const p = parse(HelloParamsSchema, params);
        this.storeCard(remote, p.card);
        conn.helloDone = true;
        return { protocol: PROTOCOL_VERSION, card: this.card() };
      }
      case P2PMethods.redeemInvite:
        // Já é par: idempotente.
        return { protocol: PROTOCOL_VERSION, card: this.card() };
      case P2PMethods.messageSend:
        return this.onMessageSend(remote, peerCfg, parse(MessageSendParamsSchema, params).message);
      case P2PMethods.tasksGet:
        return toA2ATask(this.ownedInbound(remote, parse(TaskIdParamsSchema, params).id));
      case P2PMethods.tasksCancel:
        return this.onCancel(remote, parse(TaskIdParamsSchema, params).id);
      case P2PMethods.taskUpdate:
        this.onTaskUpdate(remote, parse(TaskUpdateParamsSchema, params).task);
        return null;
      case P2PMethods.knowledgeShare:
        return this.onKnowledge(remote, peerCfg, parse(KnowledgeShareParamsSchema, params).item);
      default:
        throw new RpcError(ErrorCodes.MethodNotFound, `Método não suportado: ${method}`);
    }
  }

  private onRedeem(conn: Conn, params: unknown): unknown {
    const p = parse(RedeemParamsSchema, params);
    const inv = this.state.data.invites[p.inviteId];
    const t = this.now();
    if (!inv || inv.redeemedBy !== null || new Date(inv.expiresAt).getTime() <= t) {
      throw new RpcError(ErrorCodes.Unauthorized, "Convite inválido, expirado ou já usado.");
    }
    const card = this.storeCard(conn.remote, p.card);
    inv.redeemedBy = conn.remote;
    this.state.flush();
    this.config.update((cfg) => {
      cfg.peers[conn.remote] = PeerConfigSchema.parse({
        ...cfg.defaults,
        name: card.card.name,
        limits: inv.grants,
        addedAt: new Date(t).toISOString(),
      });
    });
    conn.helloDone = true;
    this.conns.set(conn.remote, conn);
    this.emit("peer", conn.remote);
    return { protocol: PROTOCOL_VERSION, card: this.card() };
  }

  private enforceRate(remote: string, limits: PeerLimits): void {
    const d = this.limiter.consume(remote, limits);
    if (!d.ok) {
      throw new RpcError(
        ErrorCodes.RateLimited,
        d.window === "hour" ? "Limite de interações por hora excedido." : "Limite de interações por dia excedido.",
        { window: d.window, retryAfterMs: d.retryAfterMs },
      );
    }
  }

  private onMessageSend(remote: string, peer: PeerConfig, message: A2AMessage): unknown {
    const { skill, depth } = message.metadata.konexa;
    if (depth > peer.limits.maxDepth) {
      throw new RpcError(ErrorCodes.DepthExceeded, `Profundidade de delegação ${depth} excede o máximo (${peer.limits.maxDepth}).`);
    }
    const skills = this.config.get().node.skills.map((s) => s.id);
    if (!skills.includes(skill) || !skillAllowed(peer.limits, skill)) {
      throw new RpcError(ErrorCodes.SkillNotAllowed, `Skill não permitida para este par: ${skill}`);
    }
    this.enforceRate(remote, peer.limits);

    const ts = new Date(this.now()).toISOString();
    const rec: TaskRecord = {
      id: randomUUID(),
      contextId: message.contextId ?? randomUUID(),
      direction: "inbound",
      peer: remote,
      peerName: peer.name,
      skill,
      input: message.parts.map((p) => p.text).join("\n"),
      depth,
      parentTaskId: null,
      mode: peer.mode,
      state: "submitted",
      output: null,
      statusMessage: peer.mode === "inbox" ? "Aguardando na caixa de entrada do destinatário." : null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.data.tasks[rec.id] = rec;
    this.state.flush();
    this.emit("inbound", rec);
    if (peer.mode === "autonomous") setImmediate(() => void this.runAutonomous(rec.id, peer));
    return toA2ATask(rec);
  }

  private ownedInbound(remote: string, id: string): TaskRecord {
    const t = this.state.data.tasks[id];
    if (!t || t.direction !== "inbound" || t.peer !== remote) {
      throw new RpcError(ErrorCodes.TaskNotFound, "Tarefa não encontrada.");
    }
    return t;
  }

  private onCancel(remote: string, id: string): unknown {
    const t = this.ownedInbound(remote, id);
    if (TERMINAL_STATES.includes(t.state)) throw new RpcError(ErrorCodes.TaskNotCancelable, "Tarefa já finalizada.");
    this.running.get(id)?.abort();
    this.setState(t, "canceled", null, "Cancelada pelo remetente.", false);
    return toA2ATask(t);
  }

  private onTaskUpdate(remote: string, task: A2ATask): void {
    const t = this.state.data.tasks[task.id];
    if (!t) {
      if (this.earlyUpdates.size < 1000) this.earlyUpdates.set(task.id, { remote, task });
      return;
    }
    if (t.direction !== "outbound" || t.peer !== remote) return;
    if (TERMINAL_STATES.includes(t.state)) return;
    t.state = task.status.state;
    t.statusMessage = task.status.message ?? null;
    const out = task.artifacts.flatMap((a) => a.parts.map((p) => p.text)).join("\n");
    t.output = out.length > 0 ? out : t.output;
    t.updatedAt = new Date(this.now()).toISOString();
    this.state.flush();
    this.emit("task", t);
  }

  private onKnowledge(remote: string, peer: PeerConfig, item: KnowledgeItem): unknown {
    this.enforceRate(remote, peer.limits);
    const list = this.state.data.knowledge.filter((k) => !(k.origin === remote && k.item.id === item.id));
    list.push({ item, origin: remote, originName: peer.name, receivedAt: new Date(this.now()).toISOString(), sharedWith: [] });
    this.state.data.knowledge = list;
    this.state.flush();
    this.emit("knowledge", item.id);
    return { stored: true, id: item.id };
  }

  // ------------------------------------------------------------------ execução local

  private async runAutonomous(taskId: string, peer: PeerConfig): Promise<void> {
    const t = this.state.data.tasks[taskId];
    if (!t || t.state !== "submitted") return;
    const argv = resolveCommand(peer);
    if (!argv) {
      this.setState(t, "failed", null, "Modo autônomo sem comando configurado no nó destinatário.");
      return;
    }
    this.setState(t, "working", null, null);
    const ac = new AbortController();
    this.running.set(taskId, ac);
    const prompt = buildUntrustedPrompt({
      peerName: peer.name,
      peerFingerprint: fingerprint(t.peer),
      skill: t.skill,
      input: t.input,
      depth: t.depth,
    });
    const res = await runCommand(argv, prompt, {
      timeoutMs: peer.timeoutMs,
      signal: ac.signal,
      env: { ...process.env, KONEXA_HOME: this.home, KONEXA_PARENT_TASK: taskId },
    });
    this.running.delete(taskId);
    if ((t.state as TaskState) === "canceled" || res.canceled) return;
    if (res.timedOut) this.setState(t, "failed", null, "Tempo esgotado no executor do destinatário.");
    else if (res.error) this.setState(t, "failed", null, "Falha ao iniciar o executor do destinatário.");
    // stderr fica só local (pode conter dados internos); o par recebe só o código.
    else if (res.exitCode !== 0) this.setState(t, "failed", null, `Executor terminou com código ${res.exitCode}.`);
    else this.setState(t, "completed", res.stdout.trimEnd(), null);
  }

  private setState(t: TaskRecord, state: TaskState, output: string | null, msg: string | null, notify = true): void {
    t.state = state;
    if (output !== null) t.output = output;
    t.statusMessage = msg;
    t.updatedAt = new Date(this.now()).toISOString();
    this.state.flush();
    this.emit("task", t);
    if (t.direction === "inbound") void this.pushUpdate(t, notify);
  }

  private async pushUpdate(t: TaskRecord, force: boolean): Promise<void> {
    try {
      const conn = force ? await this.ensureConn(t.peer) : this.conns.get(t.peer);
      if (!conn || conn.closed) return;
      this.write(conn, { jsonrpc: "2.0", method: P2PMethods.taskUpdate, params: { task: toA2ATask(t) } });
    } catch (e) {
      this.log(`não foi possível notificar o par (ele pode consultar tasks/get): ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ API local (IPC/MCP)

  private requirePeer(peer: string): PeerConfig {
    const p = this.config.get().peers[peer];
    if (!p) throw new RpcError(ErrorCodes.Unauthorized, "Par não aceito localmente.");
    return p;
  }

  /** Aceita chave pública completa, prefixo de fingerprint/chave ou nome exato. */
  resolvePeer(ref: string): string {
    const peers = this.config.get().peers;
    if (peers[ref]) return ref;
    const r = ref.toLowerCase();
    const hits = Object.entries(peers).filter(
      ([pk, c]) => c.name.toLowerCase() === r || pk.startsWith(r) || fingerprint(pk).startsWith(r),
    );
    if (hits.length === 1) return hits[0]![0];
    throw new RpcError(ErrorCodes.InvalidParams, hits.length === 0 ? `Par não encontrado: ${ref}` : `Referência ambígua: ${ref}`);
  }

  listPeers(): PeerInfo[] {
    const cfg = this.config.get();
    const t = new Date(this.now());
    return Object.entries(cfg.peers).map(([pk, c]) => ({
      publicKey: pk,
      fingerprint: fingerprint(pk),
      name: c.name,
      mode: c.mode,
      limits: c.limits,
      connected: Boolean(this.conns.get(pk) && !this.conns.get(pk)!.closed),
      card: this.state.data.peerCards[pk]?.card ?? null,
      expired: isExpired(c.limits, t),
    }));
  }

  createInvite(opts: { ttlMs?: number; grants?: Partial<PeerLimits> } = {}): { code: string; id: string; expiresAt: string } {
    const cfg = this.config.get();
    const grants = PeerLimitsSchema.parse({ ...cfg.defaults.limits, ...opts.grants });
    const { code, invite } = createInvite(this.identity, {
      issuerName: cfg.node.name,
      grants,
      ttlMs: opts.ttlMs ?? 24 * 3_600_000,
      relays: cfg.network.relays,
      now: new Date(this.now()),
    });
    this.state.data.invites[invite.payload.id] = {
      id: invite.payload.id,
      grants,
      createdAt: invite.payload.createdAt,
      expiresAt: invite.payload.expiresAt,
      redeemedBy: null,
    };
    this.state.flush();
    return { code, id: invite.payload.id, expiresAt: invite.payload.expiresAt };
  }

  /**
   * Aceita um convite: valida assinatura e validade, conecta ao emissor e
   * resgata o convite. Só então o emissor passa a constar como par local.
   */
  async acceptInvite(code: string, local: Partial<Omit<PeerConfig, "name">> & { name?: string } = {}): Promise<PeerInfo> {
    const inv = decodeInvite(code, new Date(this.now()));
    const issuer = inv.payload.issuer;
    if (issuer === this.publicKey) throw new RpcError(ErrorCodes.InvalidParams, "Não é possível aceitar o próprio convite.");
    const conn = await this.dial(issuer);
    try {
      const res = await this.call(conn, P2PMethods.redeemInvite, { inviteId: inv.payload.id, card: this.card() });
      const card = this.storeCard(issuer, (res as { card?: unknown }).card);
      this.config.update((cfg) => {
        for (const r of inv.payload.relays) if (!cfg.network.relays.includes(r)) cfg.network.relays.push(r);
        cfg.peers[issuer] = PeerConfigSchema.parse({
          ...cfg.defaults,
          ...local,
          name: local.name ?? card.card.name,
          addedAt: new Date(this.now()).toISOString(),
        });
      });
      conn.helloDone = true;
      this.conns.set(issuer, conn);
    } catch (e) {
      conn.socket.destroy();
      throw e;
    }
    return this.listPeers().find((p) => p.publicKey === issuer)!;
  }

  /** Envia uma tarefa A2A (`message/send`). Profundidade = pai + 1 quando há tarefa pai. */
  async sendTask(opts: { peer: string; skill: string; input: string; parentTaskId?: string | null }): Promise<TaskRecord> {
    const peer = this.resolvePeer(opts.peer);
    const peerCfg = this.requirePeer(peer);
    let depth = 0;
    if (opts.parentTaskId) {
      const parent = this.state.data.tasks[opts.parentTaskId];
      if (!parent) throw new RpcError(ErrorCodes.InvalidParams, "Tarefa pai desconhecida neste nó.");
      depth = parent.depth + 1;
    }
    if (depth > HARD_MAX_DEPTH) throw new RpcError(ErrorCodes.DepthExceeded, "Profundidade máxima absoluta atingida.");
    const message: A2AMessage = {
      kind: "message",
      role: "user",
      messageId: randomUUID(),
      parts: [{ kind: "text", text: opts.input }],
      metadata: { konexa: { skill: opts.skill, depth } },
    };
    const res = (await this.request(peer, P2PMethods.messageSend, { message })) as A2ATask;
    const ts = new Date(this.now()).toISOString();
    const rec: TaskRecord = {
      id: res.id,
      contextId: res.contextId,
      direction: "outbound",
      peer,
      peerName: peerCfg.name,
      skill: opts.skill,
      input: opts.input,
      depth,
      parentTaskId: opts.parentTaskId ?? null,
      mode: null,
      state: res.status.state,
      output: null,
      statusMessage: res.status.message ?? null,
      createdAt: ts,
      updatedAt: ts,
    };
    if (this.state.data.tasks[rec.id]) throw new RpcError(ErrorCodes.InternalError, "Id de tarefa duplicado.");
    this.state.data.tasks[rec.id] = rec;
    this.state.flush();
    const early = this.earlyUpdates.get(rec.id);
    if (early) {
      this.earlyUpdates.delete(rec.id);
      this.onTaskUpdate(early.remote, early.task);
    }
    return this.state.data.tasks[rec.id]!;
  }

  getTask(id: string): TaskRecord | null {
    return this.state.data.tasks[id] ?? null;
  }

  /** Consulta o estado remoto via `tasks/get` e atualiza o registro local. */
  async refreshTask(id: string): Promise<TaskRecord> {
    const t = this.state.data.tasks[id];
    if (!t) throw new RpcError(ErrorCodes.TaskNotFound, "Tarefa não encontrada.");
    if (t.direction === "outbound" && !TERMINAL_STATES.includes(t.state)) {
      const remote = (await this.request(t.peer, P2PMethods.tasksGet, { id })) as A2ATask;
      this.onTaskUpdate(t.peer, remote);
    }
    return this.state.data.tasks[id]!;
  }

  /** Aguarda estado terminal (ou `input-required`) até `timeoutMs`. */
  async waitForTask(id: string, timeoutMs: number, pollMs = 5_000): Promise<TaskRecord> {
    const done = (t: TaskRecord | null) => !t || TERMINAL_STATES.includes(t.state) || t.state === "input-required";
    if (done(this.getTask(id))) return this.getTask(id)!;
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        clearInterval(poll);
        this.off("task", onTask);
        resolve(this.getTask(id)!);
      };
      const onTask = (t: TaskRecord) => {
        if (t.id === id && done(t)) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      const poll = setInterval(() => {
        this.refreshTask(id).then((t) => done(t) && finish(), () => {});
      }, pollMs);
      this.on("task", onTask);
    });
  }

  async cancelTask(id: string): Promise<TaskRecord> {
    const t = this.state.data.tasks[id];
    if (!t) throw new RpcError(ErrorCodes.TaskNotFound, "Tarefa não encontrada.");
    if (t.direction === "inbound") {
      if (TERMINAL_STATES.includes(t.state)) throw new RpcError(ErrorCodes.TaskNotCancelable, "Tarefa já finalizada.");
      this.running.get(id)?.abort();
      this.setState(t, "canceled", null, "Cancelada pelo destinatário.");
      return t;
    }
    const remote = (await this.request(t.peer, P2PMethods.tasksCancel, { id })) as A2ATask;
    this.onTaskUpdate(t.peer, remote);
    return this.state.data.tasks[id]!;
  }

  inbox(): TaskRecord[] {
    return Object.values(this.state.data.tasks).filter(
      (t) => t.direction === "inbound" && t.mode === "inbox" && (t.state === "submitted" || t.state === "input-required"),
    );
  }

  /** Responde uma tarefa da caixa de entrada; o resultado volta assinado ao remetente. */
  reply(taskId: string, output: string, state: "completed" | "failed" | "input-required" = "completed"): TaskRecord {
    const t = this.state.data.tasks[taskId];
    if (!t || t.direction !== "inbound") throw new RpcError(ErrorCodes.TaskNotFound, "Tarefa recebida não encontrada.");
    if (TERMINAL_STATES.includes(t.state)) throw new RpcError(ErrorCodes.TaskNotCancelable, "Tarefa já finalizada.");
    this.setState(t, state, output, null);
    return t;
  }

  /**
   * Compartilha explicitamente um item com pares específicos. Nada é enviado a
   * quem não estiver na lista; o item fica registrado localmente com `sharedWith`.
   */
  async shareKnowledge(
    peers: string[],
    item: { id?: string; title: string; content: string; tags?: string[] },
  ): Promise<{ peer: string; ok: boolean; error?: string }[]> {
    if (peers.length === 0) throw new RpcError(ErrorCodes.InvalidParams, "Informe ao menos um par de destino.");
    const targets = peers.map((p) => this.resolvePeer(p));
    const full: KnowledgeItem = {
      id: item.id ?? randomUUID(),
      title: item.title,
      content: item.content,
      tags: item.tags ?? [],
      createdAt: new Date(this.now()).toISOString(),
    };
    const results: { peer: string; ok: boolean; error?: string }[] = [];
    for (const peer of targets) {
      try {
        await this.request(peer, P2PMethods.knowledgeShare, { item: full });
        results.push({ peer, ok: true });
      } catch (e) {
        results.push({ peer, ok: false, error: (e as Error).message });
      }
    }
    const existing = this.state.data.knowledge.find((k) => k.origin === "local" && k.item.id === full.id);
    const sent = results.filter((r) => r.ok).map((r) => r.peer);
    if (existing) existing.sharedWith = [...new Set([...existing.sharedWith, ...sent])];
    else
      this.state.data.knowledge.push({
        item: full,
        origin: "local",
        originName: this.config.get().node.name,
        receivedAt: full.createdAt,
        sharedWith: sent,
      });
    this.state.flush();
    return results;
  }

  /** Busca textual simples (todos os termos, sem diferenciar maiúsculas) no conhecimento local. */
  searchKnowledge(query: string, limit = 20): KnowledgeRecord[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.state.data.knowledge
      .filter((k) => {
        const hay = `${k.item.title}\n${k.item.content}\n${k.item.tags.join(" ")}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, limit);
  }
}

// ------------------------------------------------------------------ utilitários

function parse<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new RpcError(ErrorCodes.InvalidParams, "Parâmetros inválidos.");
  return r.data;
}

function extractId(raw: unknown): string | number | null {
  const msg = (raw as { msg?: { id?: unknown; method?: unknown } } | null)?.msg;
  if (!msg || typeof msg.method !== "string") return null;
  return typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
}

export function toA2ATask(t: TaskRecord): A2ATask {
  return {
    kind: "task",
    id: t.id,
    contextId: t.contextId,
    status: { state: t.state, timestamp: t.updatedAt, ...(t.statusMessage ? { message: t.statusMessage } : {}) },
    artifacts: t.output !== null ? [{ artifactId: `${t.id}-out`, name: "resultado", parts: [{ kind: "text", text: t.output }] }] : [],
    metadata: { konexa: { skill: t.skill, depth: t.depth } },
  };
}
