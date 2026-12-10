/**
 * Minimal, defensive tar implementation (POSIX ustar + pax + GNU long names), no dependency.
 *
 * Reader: extracts an untrusted archive (a GitHub tarball) into a fresh directory and fails
 * closed on anything that could escape it:
 *   - absolute paths, ".." segments, NUL bytes, backslashes      -> the whole extraction fails
 *   - symlinks whose target is absolute or resolves outside the root -> fails; resolution
 *     follows the archive's other symlinks (a chain such as d -> ".", up -> "d/.." climbs
 *     out of the root physically while looking contained lexically), loops fail too
 *   - symlinks are created only after every regular file is written, and never below another
 *     symlink, so nothing is ever written through a link
 *   - hard links, devices, FIFOs                                   -> skipped (warning)
 *   - total extracted size and entry count are capped; skipped entries and metadata are
 *     charged to a budget of the same size (a gzip bomb of skipped entries costs nothing on
 *     disk but unbounded CPU)
 *   - file modes are reduced to 0644 / 0755 (no setuid/setgid/sticky)
 *
 * Writer: streams a directory (the build context) as a tar, symlinks kept as symlinks.
 */
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, symlink } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { createGunzip } from 'node:zlib';
import { Readable, pipeline } from 'node:stream';

const BLOCK = 512;

export class TarSecurityError extends Error {
  override name = 'TarSecurityError';
}

export interface ExtractOptions {
  dest: string;
  /** Leading path components to drop (GitHub tarballs wrap everything in "<owner>-<repo>-<sha>/"). */
  stripComponents?: number;
  maxBytes: number;
  maxEntries?: number;
  onWarning?: (msg: string) => void;
}

export interface ExtractResult {
  files: number;
  dirs: number;
  symlinks: number;
  bytes: number;
}

class ByteReader {
  private chunks: Buffer[] = [];
  private len = 0;
  private eof = false;
  constructor(private it: AsyncIterator<Buffer | string>) {}

  private async fill(n: number): Promise<void> {
    while (this.len < n && !this.eof) {
      const r = await this.it.next();
      if (r.done) {
        this.eof = true;
        break;
      }
      const b = typeof r.value === 'string' ? Buffer.from(r.value) : r.value;
      if (b.length) {
        this.chunks.push(b);
        this.len += b.length;
      }
    }
  }

  private take(n: number): Buffer {
    const out: Buffer[] = [];
    let need = n;
    while (need > 0) {
      const c = this.chunks[0]!;
      if (c.length <= need) {
        out.push(c);
        this.chunks.shift();
        need -= c.length;
      } else {
        out.push(c.subarray(0, need));
        this.chunks[0] = c.subarray(need);
        need = 0;
      }
    }
    this.len -= n;
    return out.length === 1 ? out[0]! : Buffer.concat(out);
  }

  /** Exactly n bytes, or null at a clean end of stream. Throws on a truncated block. */
  async read(n: number): Promise<Buffer | null> {
    await this.fill(n);
    if (this.len === 0) return null;
    if (this.len < n) throw new TarSecurityError('truncated tar archive');
    return this.take(n);
  }

  async *stream(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.len === 0) await this.fill(1);
      if (this.len === 0) throw new TarSecurityError('truncated tar archive');
      const c = this.take(Math.min(left, this.len, 1 << 20));
      left -= c.length;
      yield c;
    }
  }

  async skip(n: number): Promise<void> {
    for await (const _ of this.stream(n)) {
      /* discard */
    }
  }
}

function cstr(buf: Buffer, off: number, len: number): string {
  const s = buf.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z === -1 ? s : s.subarray(0, z)).toString('utf8');
}

function octal(buf: Buffer, off: number, len: number): number {
  const field = buf.subarray(off, off + len);
  if (field[0]! & 0x80) {
    // GNU base-256 encoding (sizes >= 8 GiB): far above our limits anyway.
    let v = 0;
    for (let i = 1; i < field.length; i++) v = v * 256 + field[i]!;
    if (field[0]! & 0x40) throw new TarSecurityError('negative size in tar header');
    return v;
  }
  const s = cstr(buf, off, len).trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new TarSecurityError('invalid octal field in tar header');
  return parseInt(s, 8);
}

function checksumOk(h: Buffer): boolean {
  const stored = octal(h, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === stored;
}

function parsePax(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(buf.subarray(i, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || i + len > buf.length)
      throw new TarSecurityError('malformed pax header');
    const rec = buf.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Validate an archive member name and return it relative to the extraction root (POSIX form),
 * or null when it is consumed by stripComponents (e.g. the wrapper directory itself).
 */
export function safeEntryPath(raw: string, strip = 0): string | null {
  if (raw.includes('\0')) throw new TarSecurityError('NUL byte in archive path');
  if (raw.includes('\\')) throw new TarSecurityError(`backslash in archive path: ${JSON.stringify(raw)}`);
  if (raw.startsWith('/')) throw new TarSecurityError(`absolute path in archive: ${JSON.stringify(raw)}`);
  const segs = raw.split('/').filter((s) => s !== '' && s !== '.');
  if (segs.some((s) => s === '..'))
    throw new TarSecurityError(`".." in archive path: ${JSON.stringify(raw)}`);
  if (segs.length <= strip) return null;
  const rel = segs.slice(strip).join('/');
  if (rel.length > 4096 || segs.length > 128) throw new TarSecurityError('archive path too long');
  return rel;
}

/** A symlink at `linkPath` (relative to root) pointing to `target` must stay inside the root. */
export function symlinkTargetIsSafe(linkPath: string, target: string): boolean {
  if (!target || target.includes('\0') || target.includes('\\') || target.startsWith('/')) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(linkPath), target));
  return !(resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/'));
}

/**
 * Resolve `target` (relative, from the directory `fromDir`) inside the extraction root the way
 * the kernel will, following the archive's symlinks (`links`: path -> target). Returns the
 * resolved path components, or null when resolution leaves the root, is absolute or loops.
 */
function resolveInRoot(
  links: Map<string, string>,
  fromDir: string[],
  target: string,
  depth = 0,
): string[] | null {
  if (depth > 32 || !target || target.startsWith('/')) return null;
  let cur = [...fromDir];
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!cur.length) return null;
      cur.pop();
      continue;
    }
    cur.push(seg);
    const t = links.get(cur.join('/'));
    if (t !== undefined) {
      cur.pop();
      const r = resolveInRoot(links, cur, t, depth + 1);
      if (!r) return null;
      cur = r;
    }
  }
  return cur;
}

async function assertNoSymlinkParents(root: string, rel: string): Promise<void> {
  const parts = rel.split('/');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = await lstat(cur).catch(() => null);
    if (st && !st.isDirectory())
      throw new TarSecurityError(`archive path goes through a non-directory: ${rel}`);
  }
}

export async function extractTar(
  source: AsyncIterable<Buffer | string>,
  opts: ExtractOptions,
): Promise<ExtractResult> {
  const root = resolve(opts.dest);
  const strip = opts.stripComponents ?? 0;
  const maxEntries = opts.maxEntries ?? 200_000;
  const warn = opts.onWarning ?? (() => undefined);
  const reader = new ByteReader(source[Symbol.asyncIterator]());
  const res: ExtractResult = { files: 0, dirs: 0, symlinks: 0, bytes: 0 };
  const links: { path: string; target: string }[] = [];
  let entries = 0;
  let otherBytes = 0; // skipped entries and metadata (never written)
  const charge = (n: number) => {
    otherBytes += n;
    if (otherBytes > opts.maxBytes)
      throw new TarSecurityError(`archive metadata / skipped entries exceed ${opts.maxBytes} bytes`);
  };
  let paxNext: Record<string, string> = {};
  let paxGlobal: Record<string, string> = {};
  let gnuName: string | undefined;
  let gnuLink: string | undefined;
  const within = (rel: string) => {
    const full = resolve(root, rel);
    if (full !== root && !full.startsWith(root + sep))
      throw new TarSecurityError(`path escapes root: ${rel}`);
    return full;
  };

  for (;;) {
    const h = await reader.read(BLOCK);
    if (!h) break;
    if (h.every((b) => b === 0)) break; // end-of-archive marker
    if (!checksumOk(h)) throw new TarSecurityError('tar header checksum mismatch');
    if (++entries > maxEntries) throw new TarSecurityError(`too many archive entries (> ${maxEntries})`);
    const type = String.fromCharCode(h[156]!) || '0';
    const size = octal(h, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    const isUstar = cstr(h, 257, 6).startsWith('ustar');
    const prefix = isUstar ? cstr(h, 345, 155) : '';
    const metaLimit = 1 << 20;

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (size > metaLimit) throw new TarSecurityError('oversized tar metadata entry');
      charge(size);
      const data = (await reader.read(padded))!.subarray(0, size);
      if (type === 'x') paxNext = parsePax(data);
      else if (type === 'g') paxGlobal = { ...paxGlobal, ...parsePax(data) };
      else if (type === 'L') gnuName = cstr(data, 0, data.length);
      else gnuLink = cstr(data, 0, data.length);
      continue;
    }

    const rawName =
      paxNext.path ??
      gnuName ??
      paxGlobal.path ??
      (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
    const rawLink = paxNext.linkpath ?? gnuLink ?? cstr(h, 157, 100);
    paxNext = {};
    gnuName = gnuLink = undefined;
    const rel = safeEntryPath(rawName, strip);

    if (rel === null) {
      charge(size);
      await reader.skip(padded);
      continue;
    }

    if (type === '0' || type === '\0' || type === '7') {
      res.bytes += size;
      if (res.bytes > opts.maxBytes)
        throw new TarSecurityError(`extracted size exceeds ${opts.maxBytes} bytes`);
      const full = within(rel);
      await mkdir(dirname(full), { recursive: true });
      await assertNoSymlinkParents(root, rel);
      const existing = await lstat(full).catch(() => null);
      if (existing && !existing.isFile())
        throw new TarSecurityError(`file entry replaces a non-file: ${rel}`);
      const mode = octal(h, 100, 8) & 0o111 ? 0o755 : 0o644;
      const fh = await open(full, 'w', mode);
      try {
        for await (const chunk of reader.stream(size)) await fh.write(chunk);
        await fh.chmod(mode);
      } finally {
        await fh.close();
      }
      await reader.skip(padded - size);
      res.files++;
    } else if (type === '5') {
      const full = within(rel);
      await mkdir(full, { recursive: true, mode: 0o755 });
      await assertNoSymlinkParents(root, `${rel}/x`);
      await reader.skip(padded);
      charge(size);
      res.dirs++;
    } else if (type === '2') {
      if (!symlinkTargetIsSafe(rel, rawLink))
        throw new TarSecurityError(`symlink escapes the source tree: ${rel} -> ${rawLink}`);
      links.push({ path: rel, target: rawLink });
      charge(size);
      await reader.skip(padded);
    } else {
      // '1' hard link, '3'/'4' devices, '6' FIFO, vendor types: never materialised.
      warn(`skipped unsupported archive entry type "${type}": ${rel}`);
      charge(size);
      await reader.skip(padded);
    }
  }

  // Which links will exist: the first one for a path not already taken by a file / directory.
  const created = new Map<string, string>();
  for (const l of links) {
    if (created.has(l.path) || (await lstat(within(l.path)).catch(() => null))) {
      warn(`skipped duplicate archive entry: ${l.path}`);
      continue;
    }
    created.set(l.path, l.target);
  }
  for (const p of created.keys()) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++)
      if (created.has(parts.slice(0, i).join('/')))
        throw new TarSecurityError(`archive entry below a symlink: ${p}`);
  }
  // Resolve every link through the others, as the kernel will: all of them must stay inside.
  for (const [p, t] of created)
    if (!resolveInRoot(created, p.split('/').slice(0, -1), t))
      throw new TarSecurityError(`symlink escapes the source tree: ${p} -> ${t}`);
  for (const [p, t] of created) {
    const full = within(p);
    await mkdir(dirname(full), { recursive: true });
    await assertNoSymlinkParents(root, p);
    await symlink(t, full);
    res.symlinks++;
  }
  return res;
}

export async function extractTarGz(
  source: Readable | AsyncIterable<Buffer>,
  opts: ExtractOptions,
): Promise<ExtractResult> {
  const gunzip = createGunzip();
  const done = new Promise<void>((r) => pipeline(Readable.from(source), gunzip, () => r()));
  try {
    return await extractTar(gunzip, opts);
  } finally {
    gunzip.destroy();
    await done;
  }
}

// ─── Writer ──────────────────────────────────────────────────────────────────────────────────

const MTIME = 946_684_800; // 2000-01-01: constant so identical sources produce identical contexts

function writeOctal(buf: Buffer, off: number, len: number, value: number): void {
  buf.write(value.toString(8).padStart(len - 1, '0') + '\0', off, len, 'ascii');
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len)
    len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

function rawHeader(name: string, size: number, type: string, mode: number, linkname = ''): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8');
  writeOctal(h, 100, 8, mode);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, MTIME);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

const pad = (n: number) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/** Header block(s) for one entry: a pax header first when a name does not fit ustar. */
export function entryHeader(
  name: string,
  size: number,
  type: '0' | '2' | '5',
  mode: number,
  linkname = '',
): Buffer {
  const needPax =
    Buffer.byteLength(name) > 99 || Buffer.byteLength(linkname) > 99 || /[^\x20-\x7e]/.test(name + linkname);
  if (!needPax) return rawHeader(name, size, type, mode, linkname);
  let records = paxRecord('path', name);
  if (linkname) records += paxRecord('linkpath', linkname);
  const body = Buffer.from(records, 'utf8');
  const short = (s: string) => s.replace(/[^\x20-\x7e]/g, '_').slice(0, 99);
  return Buffer.concat([
    rawHeader('PaxHeader', body.length, 'x', 0o644),
    body,
    pad(body.length),
    rawHeader(short(name), size, type, mode, short(linkname)),
  ]);
}

/** In-memory tar of a few files (tests, fixtures). Paths ending in "/" are directories. */
export function tarFromEntries(
  entries: { path: string; content?: Buffer | string; mode?: number; link?: string }[],
): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    if (e.link !== undefined) parts.push(entryHeader(e.path, 0, '2', 0o777, e.link));
    else if (e.path.endsWith('/')) parts.push(entryHeader(e.path, 0, '5', e.mode ?? 0o755));
    else {
      const data = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content ?? '');
      parts.push(entryHeader(e.path, data.length, '0', e.mode ?? 0o644), data, pad(data.length));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

/** Stream a directory as a tar archive (regular files, directories, symlinks; nothing else). */
export async function* tarDirectory(
  dir: string,
  prefix = '',
  exclude: (rel: string, isDir: boolean) => boolean = () => false,
): AsyncGenerator<Buffer> {
  const root = resolve(dir);
  async function* walk(abs: string): AsyncGenerator<Buffer> {
    const names = (await readdir(abs)).sort();
    for (const n of names) {
      const full = join(abs, n);
      const relPath = relative(root, full).split(sep).join('/');
      const rel = prefix + relPath;
      const st = await lstat(full);
      if (exclude(relPath, st.isDirectory())) continue;
      if (st.isDirectory()) {
        yield entryHeader(`${rel}/`, 0, '5', 0o755);
        yield* walk(full);
      } else if (st.isSymbolicLink()) {
        yield entryHeader(rel, 0, '2', 0o777, await readlink(full));
      } else if (st.isFile()) {
        const mode = st.mode & 0o111 ? 0o755 : 0o644;
        yield entryHeader(rel, st.size, '0', mode);
        let written = 0;
        for await (const chunk of createReadStream(full, { highWaterMark: 1 << 20 })) {
          const b = chunk as Buffer;
          // A file that grows while being read must not desynchronise the archive.
          const slice = written + b.length > st.size ? b.subarray(0, st.size - written) : b;
          written += slice.length;
          if (slice.length) yield slice;
          if (written >= st.size) break;
        }
        if (written < st.size) yield Buffer.alloc(st.size - written);
        yield pad(st.size);
      }
    }
  }
  yield* walk(root);
  yield Buffer.alloc(BLOCK * 2);
}
