// Declarações mínimas para as libs da Holepunch (publicadas sem tipos).
// Cobrem só a superfície usada pelo Konexa.

declare module "hypercore-crypto" {
  export interface KeyPair {
    publicKey: Buffer;
    secretKey: Buffer;
  }
  export function keyPair(seed?: Buffer): KeyPair;
  export function sign(message: Buffer, secretKey: Buffer): Buffer;
  export function verify(message: Buffer, signature: Buffer, publicKey: Buffer): boolean;
  export function randomBytes(n: number): Buffer;
  const _default: {
    keyPair: typeof keyPair;
    sign: typeof sign;
    verify: typeof verify;
    randomBytes: typeof randomBytes;
  };
  export default _default;
}

declare module "hyperdht" {
  import type { EventEmitter } from "node:events";
  import type { Duplex } from "node:stream";

  export interface KeyPair {
    publicKey: Buffer;
    secretKey: Buffer;
  }

  /** NoiseSecretStream: duplex cifrado ponta a ponta (Noise XX/IK). */
  export interface NoiseSocket extends Duplex {
    remotePublicKey: Buffer;
    publicKey: Buffer;
    rawStream: unknown;
    setKeepAlive(ms: number): void;
  }

  export interface ServerOptions {
    firewall?: (remotePublicKey: Buffer, payload: unknown, address: unknown) => boolean;
    holepunch?: boolean | ((...args: unknown[]) => boolean);
    relayThrough?: Buffer | Buffer[] | null | (() => Buffer | null);
    shareLocalAddress?: boolean;
  }

  export interface ConnectOptions {
    keyPair?: KeyPair;
    relayThrough?: Buffer | Buffer[] | null | (() => Buffer | null);
    holepunch?: boolean | ((...args: unknown[]) => boolean);
    localConnection?: boolean;
  }

  export interface Server extends EventEmitter {
    listen(keyPair: KeyPair): Promise<void>;
    close(): Promise<void>;
    publicKey: Buffer;
  }

  export interface DHTOptions {
    bootstrap?: Array<string | { host: string; port: number }>;
    keyPair?: KeyPair;
    ephemeral?: boolean;
    firewalled?: boolean;
    port?: number;
    host?: string;
  }

  export default class DHT extends EventEmitter {
    constructor(opts?: DHTOptions);
    static keyPair(seed?: Buffer): KeyPair;
    defaultKeyPair: KeyPair;
    firewalled: boolean;
    ready(): Promise<void>;
    createServer(opts: ServerOptions, onconnection: (socket: NoiseSocket) => void): Server;
    createServer(onconnection: (socket: NoiseSocket) => void): Server;
    connect(publicKey: Buffer, opts?: ConnectOptions): NoiseSocket;
    createRawStream(opts?: Record<string, unknown>): unknown;
    destroy(opts?: { force?: boolean }): Promise<void>;
  }
}

declare module "hyperdht/testnet.js" {
  import type DHT from "hyperdht";
  import type { DHTOptions } from "hyperdht";
  export interface Testnet {
    nodes: DHT[];
    bootstrap: Array<{ host: string; port: number }>;
    createNode(opts?: DHTOptions): DHT;
    destroy(): Promise<void>;
  }
  export default function createTestnet(size?: number, opts?: Record<string, unknown>): Promise<Testnet>;
}

declare module "blind-relay" {
  import type { EventEmitter } from "node:events";
  export interface RelayStats {
    sessions: { accepted: number; opened: number; closed: number; active: number };
    pairings: { requested: number; matched: number; cancelled: number; pending: number; active: number };
    streams: { opened: number; closed: number; errors: number; active: number };
  }
  export interface RelaySession extends EventEmitter {}
  export class Server extends EventEmitter {
    constructor(opts: { createStream: (opts: Record<string, unknown>) => unknown });
    accept(stream: unknown, opts: { id: Buffer }): RelaySession;
    close(): Promise<void>;
    stats: RelayStats;
  }
}
