import { Logger } from '@nestjs/common';
import {
  Document,
  QueryFilter,
  InsertManyOptions,
  Model,
  PipelineStage,
  ProjectionType,
  QueryOptions,
  QueryWithHelpers,
  UpdateQuery,
  UpdateWriteOpResult,
  AnyObject,
} from 'mongoose';
import { from, Observable, throwError } from 'rxjs';
import { map, catchError } from 'rxjs/operators';
import * as mongodb from 'mongodb';
import {
  ManagedConnection,
  MultiMongooseOrmInterface,
  UpdateBulkData,
} from '../types';
import { BaseEntity } from '../classes';

type BaseModelDoc = Document & { _id: any; updatedTime?: Date };
type FindQuery<Q> =
  | Record<string, any>
  | QueryFilter<Q & BaseModelDoc>
  | Partial<Q>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function objectAssign<T extends object>(
  target: T,
  source: Record<string, any>,
): T {
  return Object.assign(target, source);
}

/**
 * Detects whether an update document uses MongoDB update operators (keys
 * starting with "$"). When operators are present, `updatedTime` must be
 * injected via `$set` to avoid mixing operator and non-operator keys, which
 * MongoDB rejects at runtime.
 *
 * Examples
 *   { name: 'foo' }          → false  → safe to spread at top level
 *   { $set: { name: 'foo' } } → true  → must use $set for updatedTime
 *   { $inc: { score: 1 } }   → true  → must use $set for updatedTime
 */
function hasUpdateOperators(doc: Record<string, any>): boolean {
  return Object.keys(doc).some((k) => k.startsWith('$'));
}

/**
 * Injects `updatedTime: new Date()` into an update document in a way that is
 * always valid MongoDB syntax, regardless of whether the document uses update
 * operators or plain field assignments.
 */
function injectUpdatedTime(
  doc: Record<string, AnyObject>,
): Record<string, AnyObject> {
  if (hasUpdateOperators(doc)) {
    // Merge updatedTime into the existing $set block (or create one)
    return {
      ...doc,
      $set: { ...(doc['$set'] ?? {}), updatedTime: new Date() },
    };
  }
  // Plain replacement-style document: spread at top level is safe
  return { ...doc, updatedTime: new Date() };
}

// ─────────────────────────────────────────────────────────────────────────────
//  MultiBaseRepositoryService
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Drop-in replacement for `MongoBaseRepositoryService` with multi-connection
 * replication.
 *
 * Read strategy
 * ─────────────
 * Reads always target the **primary** connection. If the primary is unavailable
 * or errors, the service iterates through the remaining available connections
 * until one succeeds.
 *
 * Write strategy
 * ──────────────
 * Every write (create / update / delete) is executed on **all available**
 * connections in parallel via `Promise.allSettled`. If at least one succeeds
 * the operation is considered successful and the result of the **primary**
 * connection is returned (or the first successful result if primary failed).
 * Failures on secondary connections are logged; the SyncService reconciles
 * them on the next scheduled pass.
 */
export class MultiBaseRepositoryService<
  T = BaseEntity,
> implements MultiMongooseOrmInterface<T> {
  private readonly logger: Logger;

  constructor(
    /** Live reference to the managed-connection array (isAvailable is mutable) */
    private readonly managedConnections: ManagedConnection[],
    /** Pre-registered Mongoose models – index mirrors managedConnections */
    private readonly models: Model<any>[],
    /** Entity class used to hydrate documents. Pass a plain object ctor if not needed. */
    private readonly _class: new (...args: Array<AnyObject>) => T,
  ) {
    this.logger = new Logger(`MultiRepo-${_class.name}`);
  }

  // ── Model resolution ──────────────────────────────────────────────────────

  /**
   * Returns { model, connectionName } pairs for connections that are
   * currently alive, preserving the original order so that index 0 is always
   * the primary (when available).
   */
  private get availableEntries(): Array<{ model: Model<any>; name: string }> {
    return this.models
      .map((model, i) => ({
        model,
        name: this.managedConnections[i]?.name ?? `conn_${i}`,
      }))
      .filter((_, i) => this.managedConnections[i]?.isAvailable);
  }

  /**
   * Returns the model bound to the primary (or first available) connection,
   * plus the connection name so callers can exclude it from fallbacks.
   */
  private get primaryEntry(): { model: Model<any>; name: string } {
    const primaryIdx = this.managedConnections.findIndex(
      (c) => c.isPrimary && c.isAvailable,
    );
    if (primaryIdx !== -1) {
      return {
        model: this.models[primaryIdx],
        name: this.managedConnections[primaryIdx].name,
      };
    }

    const fallbackIdx = this.managedConnections.findIndex((c) => c.isAvailable);
    if (fallbackIdx !== -1) {
      return {
        model: this.models[fallbackIdx],
        name: this.managedConnections[fallbackIdx].name,
      };
    }

    // Last-resort: return the first model and let Mongoose surface the error
    return {
      model: this.models[0],
      name: this.managedConnections[0]?.name ?? 'unknown',
    };
  }

  // ── Core write helper ─────────────────────────────────────────────────────

  /**
   * Run `operation` on every available model in parallel.
   * - At least one must succeed; partial failures are logged and tolerated.
   * - The result of the **primary** connection is preferred; if the primary
   *   failed the first fulfilled result from a secondary is returned instead.
   */
  private async replicatedWrite<R>(
    operation: (model: Model<any>) => Promise<R>,
    operationName: string,
  ): Promise<R> {
    const entries = this.availableEntries;

    if (entries.length === 0) {
      throw new Error(
        `[${operationName}] No active database connection available.`,
      );
    }

    const results = await Promise.allSettled(
      entries.map(({ model }) => operation(model)),
    );

    const fulfilled: Array<{ index: number; value: R }> = [];
    const rejected: Array<{ index: number; reason: AnyObject }> = [];

    results.forEach((r, i) => {
      if (r.status === 'fulfilled')
        fulfilled.push({ index: i, value: r.value });
      else
        rejected.push({
          index: i,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          reason: (r as AnyObject).reason,
        });
    });

    rejected.forEach(({ index, reason }) =>
      this.logger.warn(
        `[${operationName}] Failed on "${entries[index].name}": ${reason?.message ?? reason}`,
      ),
    );

    if (fulfilled.length === 0) {
      throw new Error(
        `[${operationName}] Failed on all ${entries.length} connection(s).`,
      );
    }

    if (rejected.length > 0) {
      this.logger.warn(
        `[${operationName}] ${fulfilled.length}/${results.length} replicas updated. ` +
          `The sync service will reconcile failed replicas.`,
      );
    }

    // Prefer the primary connection result (index 0 in availableEntries when
    // primary is alive). Fall back to the first successful secondary result.
    const primaryResult = fulfilled.find(({ index }) => index === 0);
    return (primaryResult ?? fulfilled[0]).value;
  }

  // ── Document hydration ────────────────────────────────────────────────────

  private hydrate(raw: AnyObject): T & BaseEntity {
    const classObject = new this._class() as AnyObject;
    return objectAssign(classObject, raw?._doc ?? raw) as T & BaseEntity;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  CRUD Operations
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a document and replicate to all connections.
   * Does NOT mutate the original `document` argument.
   */
  create(
    document: Record<string, any> | Partial<T & BaseEntity>,
  ): Observable<T & BaseEntity> {
    return from(
      this.replicatedWrite((model) => model.create(document), 'create'),
    ).pipe(
      map((result: AnyObject) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const raw = result._doc ?? result;
        // FIX: return a new hydrated instance without mutating the input
        return this.hydrate({ ...document, ...raw });
      }),
    );
  }

  /** Insert multiple documents and replicate to all connections */
  createMany(
    documents: Array<Record<string, any> | Partial<T & BaseEntity>>,
    options: InsertManyOptions = {},
  ): Observable<any> {
    return from(
      this.replicatedWrite(
        (model) => model.insertMany(documents, options),
        'createMany',
      ),
    );
  }

  // ── Read Operations (primary first, then fallback chain) ──────────────────

  find(
    query: FindQuery<T>,
    project?: ProjectionType<T & BaseEntity>,
    queryOptions?: QueryOptions<T & BaseEntity>,
  ): Observable<Array<T & BaseModelDoc>> {
    const { model: primary, name: primaryName } = this.primaryEntry;

    return from(primary.find(query, project, queryOptions)).pipe(
      map((docs: any[]) => docs.map((d) => this.hydrate(d))),
      catchError((err) =>
        this.fallbackRead(err, primaryName, 'find', (m) =>
          m
            .find(query as AnyObject, project, queryOptions)
            .then((docs: any[]) => docs.map((d) => this.hydrate(d))),
        ),
      ),
    ) as Observable<Array<T & BaseModelDoc>>;
  }

  count(query: FindQuery<T>): Observable<number> {
    const { model: primary, name: primaryName } = this.primaryEntry;
    return from(primary.countDocuments(query as any)).pipe(
      map((n) => n),
      catchError((err) =>
        this.fallbackRead(err, primaryName, 'count', (m) =>
          m.countDocuments(query as any),
        ),
      ),
    );
  }

  findOne(
    query: FindQuery<T>,
    project?: ProjectionType<T & { _id: number } & BaseEntity>,
    queryOptions?: QueryOptions<T & BaseEntity>,
  ): Observable<T & BaseEntity> {
    const { model: primary, name: primaryName } = this.primaryEntry;
    return from(primary.findOne(query, project, queryOptions)).pipe(
      map((doc) => (doc ? this.hydrate(doc) : {})),
      catchError((err) =>
        this.fallbackRead(err, primaryName, 'findOne', (m) =>
          m
            .findOne(query as AnyObject, project, queryOptions)
            .then((d: any) => (d ? this.hydrate(d) : undefined)),
        ),
      ),
    ) as Observable<T & BaseModelDoc>;
  }

  aggregate<R = AnyObject>(
    pipeline: PipelineStage[],
    transformInClass = false,
  ): Observable<R[]> {
    const { model: primary, name: primaryName } = this.primaryEntry;

    return from(primary.aggregate(pipeline)).pipe(
      map((results: AnyObject[]) =>
        transformInClass ? results.map((r: any) => this.hydrate(r)) : results,
      ),
      catchError((err) =>
        this.fallbackRead(err, primaryName, 'aggregate', (m) =>
          m
            .aggregate(pipeline)
            .then((results: AnyObject[]) =>
              transformInClass ? results.map((r) => this.hydrate(r)) : results,
            ),
        ),
      ),
    ) as Observable<R[]>;
  }

  // ── Write + Replicate ──────────────────────────────────────────────────────

  /**
   * FIX: `updatedTime` is now injected consistently, matching updateOne/updateMany.
   */
  findOneAndUpdate(
    query: FindQuery<T>,
    document: Record<string, any> | Partial<T & BaseEntity>,
    options?: QueryOptions<T> | null,
  ): Observable<T & BaseModelDoc> {
    delete (document as AnyObject)._id;
    const updateDoc = injectUpdatedTime(document as Record<string, any>);
    return from(
      this.replicatedWrite(
        (m) => m.findOneAndUpdate(query, updateDoc, options ?? {}),
        'findOneAndUpdate',
      ),
    ) as Observable<T & BaseModelDoc>;
  }

  findOneAndDelete(
    query: FindQuery<T>,
    options?: QueryOptions<T> | null,
  ): Observable<T & BaseModelDoc> {
    return from(
      this.replicatedWrite(
        (m) => m.findOneAndDelete(query, options ?? {}),
        'findOneAndDelete',
      ),
    ) as Observable<T & BaseModelDoc>;
  }

  updateMany(
    query: FindQuery<T>,
    document: Record<string, any> | Partial<T & BaseEntity>,
  ): Observable<T & BaseModelDoc> {
    delete (document as AnyObject)._id;
    const updateDoc = injectUpdatedTime(document as Record<string, any>);
    return from(
      this.replicatedWrite((m) => m.updateMany(query, updateDoc), 'updateMany'),
    ) as unknown as Observable<T & BaseModelDoc>;
  }

  updateOne(
    query: FindQuery<T>,
    document:
      | Record<string, any>
      | Partial<T & BaseEntity>
      | UpdateQuery<T & BaseEntity>,
  ): Observable<
    QueryWithHelpers<
      UpdateWriteOpResult,
      Record<string, any>,
      Record<string, any>,
      T & BaseModelDoc
    >
  > {
    delete (document as AnyObject)._id;

    const updateDoc = injectUpdatedTime(document as Record<string, any>);
    return from(
      this.replicatedWrite((m) => m.updateOne(query, updateDoc), 'updateOne'),
    ) as unknown as Observable<
      QueryWithHelpers<
        UpdateWriteOpResult,
        Record<string, any>,
        Record<string, any>,
        T & BaseModelDoc
      >
    >;
  }

  /**
   * FIX: Guard against _id being undefined/null before issuing the query.
   */
  updateObject(
    object: (Document & Partial<T & BaseEntity>) | UpdateQuery<T & BaseEntity>,
  ): Observable<AnyObject> {
    const { _id, ...rest } = object as AnyObject;

    if (_id === undefined || _id === null) {
      return throwError(
        () =>
          new Error('[updateObject] The object must have a valid _id field.'),
      );
    }

    return this.updateOne({ _id }, rest);
  }

  deleteMany(query: FindQuery<T>): Observable<any> {
    return from(this.replicatedWrite((m) => m.deleteMany(query), 'deleteMany'));
  }

  upsert(
    query: FindQuery<T>,
    data: Record<string, any> | Partial<T>,
  ): Observable<Record<string, any>> {
    const updateDoc = injectUpdatedTime(data as Record<string, any>);
    return from(
      this.replicatedWrite(
        (m) => m.updateOne(query, updateDoc, { upsert: true }),
        'upsert',
      ),
    );
  }

  upsertBulk(
    bulkData: UpdateBulkData<T>[],
  ): Observable<mongodb.BulkWriteResult> {
    return from(
      this.replicatedWrite(
        (m) =>
          m.bulkWrite(
            bulkData.map((d) => ({
              updateMany: {
                filter: d.query as Record<string, any>,
                upsert: true,
                update: d.document as Record<string, any>,
              },
            })),
          ),
        'upsertBulk',
      ),
    );
  }

  updateBulk(
    bulkData: UpdateBulkData<T>[],
  ): Observable<mongodb.BulkWriteResult> {
    return from(
      this.replicatedWrite(
        (m) =>
          m.bulkWrite(
            bulkData.map((d) => ({
              updateMany: {
                filter: d.query as Record<string, any>,
                update: d.document as Record<string, any>,
              },
            })),
          ),
        'updateBulk',
      ),
    );
  }

  // ── Fallback read helper ───────────────────────────────────────────────────

  /**
   * Iterates through every available connection **except** the one that already
   * failed (`excludedName`), trying each in order until one succeeds.
   *
   * FIX: Previously always tried `availableModels[1]`, which could skip the
   * only valid secondary when the primary connection was already down (not in
   * `availableEntries`).
   */
  private fallbackRead<R>(
    primaryErr: AnyObject,
    excludedName: string,
    op: string,
    fn: (model: Model<AnyObject>) => Promise<R>,
  ): Observable<R> {
    this.logger.warn(
      `[${op}] Primary ("${excludedName}") failed: ${primaryErr?.message ?? primaryErr}. ` +
        `Trying remaining connections…`,
    );

    const fallbacks = this.availableEntries.filter(
      (e) => e.name !== excludedName,
    );

    if (fallbacks.length === 0) {
      return throwError(() => primaryErr);
    }

    // Chain fallbacks sequentially; stop at the first success
    const tryNext = (index: number): Promise<R> => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      if (index >= fallbacks.length) return Promise.reject(primaryErr);

      const { model, name } = fallbacks[index];
      return fn(model).catch((err) => {
        this.logger.warn(
          `[${op}] Fallback "${name}" also failed: ${(err as AnyObject)?.message ?? err}`,
        );
        return tryNext(index + 1);
      });
    };

    return from(tryNext(0));
  }
}
