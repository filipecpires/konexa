import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import createTestnet from "hyperdht/testnet.js";
import type { Testnet } from "hyperdht/testnet.js";
import type { DHTOptions } from "hyperdht";
import type { KonexaConfig, PeerConfig } from "@konexa/core";
import { KonexaNode } from "../src/node.ts";
import type { KonexaNodeOptions } from "../src/node.ts";

export const ECHO_AGENT = fileURLToPath(new URL("./fixtures/echo-agent.mjs", import.meta.url));

/** Rede de teste: testnet HyperDHT local, in-process, sem bootstrap público. */
export class TestNet {
  tn!: Testnet;
  readonly nodes: KonexaNode[] = [];
  readonly dirs: string[] = [];

  async init(size = 3): Promise<this> {
    this.tn = await createTestnet(size);
    return this;
  }

  async node(
    name: string,
    setup?: (cfg: KonexaConfig) => void,
    extra: Partial<KonexaNodeOptions> & { dhtOptions?: DHTOptions } = {},
  ): Promise<KonexaNode> {
    const home = mkdtempSync(join(tmpdir(), `kx-${name}-`));
    this.dirs.push(home);
    const { dhtOptions, ...rest } = extra;
    const node = new KonexaNode({ home, dht: this.tn.createNode(dhtOptions), requestTimeoutMs: 10_000, ...rest });
    node.config.update((c) => {
      c.node.name = name;
      setup?.(c);
    });
    await node.start();
    this.nodes.push(node);
    return node;
  }

  async destroy(): Promise<void> {
    for (const n of this.nodes) await n.stop().catch(() => {});
    await this.tn.destroy();
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
  }
}

/**
 * `issuer` convida, `accepter` aceita. `accepterView` = como o ACEITANTE trata o
 * emissor (modo/comando/limites que ele aplica); `grants` = o que o emissor concede.
 */
export async function pair(
  issuer: KonexaNode,
  accepter: KonexaNode,
  opts: { grants?: Partial<PeerConfig["limits"]>; accepterView?: Partial<Omit<PeerConfig, "name">> } = {},
): Promise<void> {
  const { code } = issuer.createInvite({ grants: opts.grants ?? {} });
  await accepter.acceptInvite(code, opts.accepterView ?? {});
}

export const autonomousEcho = (extra: Partial<PeerConfig> = {}): Partial<PeerConfig> => ({
  mode: "autonomous",
  command: [process.execPath, ECHO_AGENT],
  timeoutMs: 20_000,
  ...extra,
});
