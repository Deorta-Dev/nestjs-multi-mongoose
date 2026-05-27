import { MultiMongooseConnectionConfig } from './multi-mongoose-connection-config';

export interface MultiMongooseModuleOptions {
  connections: MultiMongooseConnectionConfig[];
  /**
   * Perform a full data-sync across connections when the module initialises.
   * @default true
   */
  syncOnStart?: boolean;
  /**
   * Repeat sync every N milliseconds. 0 = disabled.
   * @default 0
   */
  syncInterval?: number;
  /** How many times to retry a failing connection before giving up. @default 3 */
  retryAttempts?: number;
  /** Milliseconds between retries. @default 3000 */
  retryDelay?: number;
}
