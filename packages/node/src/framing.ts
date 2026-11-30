/** Framing por tamanho: prefixo uint32 big-endian + JSON UTF-8. */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_FRAME_BYTES) throw new Error("Frame excede o tamanho máximo.");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private readonly max: number;

  constructor(max = MAX_FRAME_BYTES) {
    this.max = max;
  }

  /** Acrescenta bytes e devolve os frames completos já decodificados (JSON). */
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > this.max) throw new Error("Frame excede o tamanho máximo.");
      if (this.buf.length < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len).toString("utf8");
      this.buf = this.buf.subarray(4 + len);
      out.push(JSON.parse(body) as unknown);
    }
    return out;
  }
}
