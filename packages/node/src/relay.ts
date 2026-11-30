import DHT from "hyperdht";
import type { KeyPair } from "hyperdht";
import { Server as BlindRelayServer } from "blind-relay";
import type { RelayStats } from "blind-relay";

/**
 * Relay cego (reserva quando o hole punching falha). Ele só pareia dois
 * streams UDX e repassa bytes já cifrados pelo Noise ponta a ponta: não tem
 * as chaves da sessão e não consegue ler o conteúdo.
 */
export async function startBlindRelay(dht: DHT = new DHT(), keyPair: KeyPair = DHT.keyPair()): Promise<{
  publicKey: string;
  stats: () => RelayStats;
  close: () => Promise<void>;
}> {
  const relay = new BlindRelayServer({
    createStream: (opts) => dht.createRawStream({ ...opts, framed: true }),
  });
  const server = dht.createServer((socket) => {
    socket.on("error", () => {});
    const session = relay.accept(socket, { id: socket.remotePublicKey });
    session.on("error", () => {});
  });
  await dht.ready();
  await server.listen(keyPair);
  return {
    publicKey: keyPair.publicKey.toString("hex"),
    stats: () => relay.stats,
    close: async () => {
      await server.close();
      await relay.close();
    },
  };
}
