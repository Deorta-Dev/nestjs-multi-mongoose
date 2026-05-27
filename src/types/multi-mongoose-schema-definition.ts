import { AnyObject, Schema } from 'mongoose';

export interface MultiMongooseSchemaDefinition<T = AnyObject> {
  /** Must match the entity class name, e.g. `User.name` */
  name: string;
  schema: Schema;
  /**
   * Entity class used to hydrate results (same as the second arg you pass to
   * MongoBaseRepositoryService). When omitted, plain objects are returned.
   */
  entity?: new (...arg: AnyObject[]) => T;
  /**
   * Restrict replication to specific connection names.
   * When omitted (or empty), the schema is registered on **all** connections.
   *
   * @example
   * // Only replicate SportBet to the 'primary' and 'secondary' connections
   * { name: SportBet.name, schema: SportBetSchema, entity: SportBet,
   *   connectionNames: ['primary', 'secondary'] }
   */
  connectionNames?: string[];
}
