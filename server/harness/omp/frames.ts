/**
 * omp's RPC stdout: one JSON object per line. Under protocol v1 omp shrinks
 * an object that won't fit one frame in place (elision markers), so the
 * manager negotiates v2, where such an object arrives instead as ordered
 * `rpc_chunk` frames: base64 parts of its UTF-8 JSON, reassembled here.
 */

/** Any frame omp writes; callers narrow on `type`. */
export interface OmpFrame {
  type: string;
  [key: string]: unknown;
}

/** One `rpc_chunk` frame: part `index` of `count`, base64 `data`. */
interface RpcChunk {
  chunkId: string;
  index: number;
  count: number;
  byteLength: number;
  data: string;
}

interface ChunkRun {
  chunkId: string;
  count: number;
  byteLength: number;
  parts: Buffer[];
}

export class OmpFrameReader {
  private text = "";
  private chunks: ChunkRun | undefined;
  private readonly decoder = new TextDecoder();

  /** Feed stdout bytes; `receive` gets each complete logical frame, in order. */
  push(bytes: Uint8Array, receive: (frame: OmpFrame) => void): void {
    this.text += this.decoder.decode(bytes, { stream: true });
    let newline = this.text.indexOf("\n");
    while (newline !== -1) {
      const line = this.text.slice(0, newline).trim();
      this.text = this.text.slice(newline + 1);
      if (line) {
        const frame = this.reassemble(parseFrame(line));
        if (frame) receive(frame);
      }
      newline = this.text.indexOf("\n");
    }
  }

  private reassemble(frame: OmpFrame): OmpFrame | undefined {
    if (frame.type !== "rpc_chunk") {
      if (this.chunks) throw new Error("omp interrupted an rpc_chunk sequence");
      return frame;
    }
    const chunk = chunkFields(frame);
    const run = this.runFor(chunk);
    run.parts.push(Buffer.from(chunk.data, "base64"));
    if (run.parts.length < run.count) return undefined;
    this.chunks = undefined;
    const whole = Buffer.concat(run.parts);
    if (whole.length !== run.byteLength) throw new Error("omp's rpc_chunk parts miss their length");
    return parseFrame(whole.toString("utf-8"));
  }

  /** The run a chunk belongs to: begun by its first part, continued by the next in order. */
  private runFor({ chunkId, index, count, byteLength }: RpcChunk): ChunkRun {
    if (!this.chunks) {
      if (index !== 0) throw new Error("omp began an rpc_chunk sequence past its first part");
      this.chunks = { chunkId, count, byteLength, parts: [] };
    }
    const run = this.chunks;
    if (run.chunkId !== chunkId || run.parts.length !== index || run.count !== count) {
      throw new Error("omp interleaved or reordered rpc_chunk frames");
    }
    return run;
  }
}

/** An rpc_chunk frame's fields, each checked for its type. */
function chunkFields(frame: OmpFrame): RpcChunk {
  const { chunkId, index, count, byteLength, data } = frame;
  if (
    typeof chunkId !== "string" ||
    typeof index !== "number" ||
    typeof count !== "number" ||
    typeof byteLength !== "number" ||
    typeof data !== "string"
  ) {
    throw new Error("omp wrote an rpc_chunk without its fields");
  }
  return { chunkId, index, count, byteLength, data };
}

function parseFrame(json: string): OmpFrame {
  const value: unknown = JSON.parse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("omp wrote a frame that isn't an object");
  }
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string") throw new Error("omp wrote a frame without a type");
  return value as OmpFrame;
}
