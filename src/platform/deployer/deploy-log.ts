/**
 * Batched writer of deployment_logs. Every line is cleaned (ANSI / control characters), truncated
 * and redacted BEFORE it is buffered, so no secret ever reaches the database.
 */
import type { DB } from '../../db/client.js';
import { cleanLogLine, type Redactor } from './redact.js';

export type LogStream = 'build' | 'deploy' | 'system';

const FLUSH_LINES = 200;
const FLUSH_MS = 500;
export const MAX_LINES_PER_DEPLOYMENT = 20_000;

export class DeploymentLog {
  private seq = 0;
  private buf: { deployment_id: string; seq: number; stream: LogStream; line: string; at: Date }[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private truncated = false;

  constructor(
    private readonly db: DB,
    readonly deploymentId: string,
    readonly redactor: Redactor,
    startSeq = 0,
  ) {
    this.seq = startSeq;
  }

  static async open(db: DB, deploymentId: string, redactor: Redactor): Promise<DeploymentLog> {
    const r = await db
      .selectFrom('deployment_logs')
      .select((eb) => eb.fn.max('seq').as('max'))
      .where('deployment_id', '=', deploymentId)
      .executeTakeFirst();
    return new DeploymentLog(db, deploymentId, redactor, Number(r?.max ?? 0));
  }

  write(stream: LogStream, text: string): void {
    for (const raw of text.split('\n')) {
      if (this.seq >= MAX_LINES_PER_DEPLOYMENT) {
        if (!this.truncated) {
          this.truncated = true;
          this.push('system', `log truncated after ${MAX_LINES_PER_DEPLOYMENT} lines`);
        }
        return;
      }
      const line = this.redactor.redact(cleanLogLine(raw));
      if (!line.trim()) continue;
      this.push(stream, line);
    }
  }

  private push(stream: LogStream, line: string) {
    this.buf.push({ deployment_id: this.deploymentId, seq: ++this.seq, stream, line, at: new Date() });
    if (this.buf.length >= FLUSH_LINES) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.buf;
    this.buf = [];
    this.flushing = this.flushing.then(async () => {
      if (!batch.length) return;
      try {
        await this.db
          .insertInto('deployment_logs')
          .values(batch)
          .onConflict((oc) => oc.doNothing())
          .execute();
      } catch {
        /* logging must never fail a deployment */
      }
    });
    return this.flushing;
  }
}
