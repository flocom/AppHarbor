/**
 * Decoder for the BuildKit progress stream returned by POST /build?version=2: every
 * {"id":"moby.buildkit.trace","aux":"<base64>"} carries a protobuf StatusResponse
 * (moby/buildkit api/services/control): 1 vertexes, 2 statuses, 3 logs, 4 warnings.
 * Only what is needed to render readable build logs is decoded.
 */

interface Field {
  no: number;
  wire: number;
  value: bigint | Buffer;
}

function* fields(buf: Buffer): Generator<Field> {
  let off = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (off >= buf.length) throw new Error('truncated varint');
      const b = buf[off++]!;
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
      if (shift > 63n) throw new Error('varint too long');
    }
  };
  while (off < buf.length) {
    const key = Number(varint());
    const no = key >>> 3;
    const wire = key & 7;
    if (wire === 0) yield { no, wire, value: varint() };
    else if (wire === 2) {
      const len = Number(varint());
      if (off + len > buf.length) throw new Error('truncated field');
      yield { no, wire, value: buf.subarray(off, off + len) };
      off += len;
    } else if (wire === 1) {
      off += 8;
    } else if (wire === 5) {
      off += 4;
    } else throw new Error(`unsupported wire type ${wire}`);
  }
}

export interface TraceVertex {
  digest: string;
  name: string;
  cached: boolean;
  started: boolean;
  completed: boolean;
  error: string;
}

export interface TraceLog {
  vertex: string;
  msg: string;
}

export interface TraceStatus {
  vertexes: TraceVertex[];
  logs: TraceLog[];
  warnings: string[];
}

export function decodeStatusResponse(buf: Buffer): TraceStatus {
  const out: TraceStatus = { vertexes: [], logs: [], warnings: [] };
  for (const f of fields(buf)) {
    if (f.wire !== 2) continue;
    const b = f.value as Buffer;
    if (f.no === 1) {
      const v: TraceVertex = {
        digest: '',
        name: '',
        cached: false,
        started: false,
        completed: false,
        error: '',
      };
      for (const g of fields(b)) {
        if (g.no === 1 && g.wire === 2) v.digest = (g.value as Buffer).toString('utf8');
        else if (g.no === 3 && g.wire === 2) v.name = (g.value as Buffer).toString('utf8');
        else if (g.no === 4 && g.wire === 0) v.cached = g.value !== 0n;
        else if (g.no === 5 && g.wire === 2) v.started = true;
        else if (g.no === 6 && g.wire === 2) v.completed = true;
        else if (g.no === 7 && g.wire === 2) v.error = (g.value as Buffer).toString('utf8');
      }
      out.vertexes.push(v);
    } else if (f.no === 3) {
      const l: TraceLog = { vertex: '', msg: '' };
      for (const g of fields(b)) {
        if (g.no === 1 && g.wire === 2) l.vertex = (g.value as Buffer).toString('utf8');
        else if (g.no === 4 && g.wire === 2) l.msg = (g.value as Buffer).toString('utf8');
      }
      out.logs.push(l);
    } else if (f.no === 4) {
      for (const g of fields(b))
        if (g.no === 2 && g.wire === 2) out.warnings.push((g.value as Buffer).toString('utf8'));
    }
  }
  return out;
}

/**
 * Turns successive trace messages into plain log lines ("#3 [build 2/6] RUN npm ci", the step
 * output, "#3 DONE", "#3 CACHED", "#3 ERROR: ..."), numbering vertexes in order of appearance.
 */
export class BuildTraceRenderer {
  private readonly ids = new Map<string, number>();
  private readonly announced = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly partial = new Map<string, string>();

  private id(d: string): number {
    let n = this.ids.get(d);
    if (n === undefined) this.ids.set(d, (n = this.ids.size + 1));
    return n;
  }

  render(aux: string): string[] {
    let st: TraceStatus;
    try {
      st = decodeStatusResponse(Buffer.from(aux, 'base64'));
    } catch {
      return [];
    }
    const lines: string[] = [];
    for (const v of st.vertexes) {
      const n = this.id(v.digest);
      if (!this.announced.has(v.digest) && v.name && (v.started || v.cached || v.completed)) {
        this.announced.add(v.digest);
        lines.push(`#${n} ${v.name}`);
      }
      if (this.finished.has(v.digest)) continue;
      if (v.error) {
        this.finished.add(v.digest);
        lines.push(`#${n} ERROR: ${v.error}`);
      } else if (v.cached) {
        this.finished.add(v.digest);
        lines.push(`#${n} CACHED`);
      } else if (v.completed) {
        this.finished.add(v.digest);
        lines.push(`#${n} DONE`);
      }
    }
    for (const l of st.logs) {
      const n = this.id(l.vertex);
      const text = (this.partial.get(l.vertex) ?? '') + l.msg;
      const parts = text.split('\n');
      this.partial.set(l.vertex, parts.pop() ?? '');
      for (const p of parts) lines.push(`#${n} ${p.replace(/\r$/, '')}`);
    }
    for (const w of st.warnings) lines.push(`WARNING: ${w}`);
    return lines;
  }

  flush(): string[] {
    const lines: string[] = [];
    for (const [d, rest] of this.partial) if (rest) lines.push(`#${this.id(d)} ${rest}`);
    this.partial.clear();
    return lines;
  }
}
