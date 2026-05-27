import { ConnectOptions } from 'mongoose';

export interface MultiMongooseConnectionConfig {
  /** MongoDB connection URI */
  uri: string;
  /** Human-readable name for this connection (default: 'primary' / 'conn_N') */
  name?: string;
  /** Native mongoose / driver connect options */
  options?: ConnectOptions;
}
