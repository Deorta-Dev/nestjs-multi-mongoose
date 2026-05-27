import { Connection } from 'mongoose';
import { MultiMongooseConnectionConfig } from './multi-mongoose-connection-config';

export interface ManagedConnection {
  name: string;
  config: MultiMongooseConnectionConfig;
  /** Raw Mongoose connection – never null after forRoot() */
  connection: Connection;
  /** True only when the TCP link is alive */
  isAvailable: boolean;
  /** The first connection in the list is the primary read source */
  isPrimary: boolean;
}
