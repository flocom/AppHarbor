import type { Logger } from 'pino';

export interface ConsoleUser {
  id: string;
  email: string;
  display_name: string;
}

export interface ConsoleHonoEnv {
  Variables: {
    log: Logger;
    requestId: string;
    ip: string;
    /** Cloudflare Access identity (first factor), lowercase. */
    accessEmail: string;
    /** Set once the passkey session (second factor) is verified. */
    user: ConsoleUser;
    tokenHash: string;
  };
}
