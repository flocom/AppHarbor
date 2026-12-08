import type { Logger } from 'pino';
import type { LoadedApp } from '../config/app-schema.js';

export interface HonoEnv {
  Variables: {
    log: Logger;
    requestId: string;
    app: LoadedApp;
    shop: string;
    idToken: string;
  };
}
