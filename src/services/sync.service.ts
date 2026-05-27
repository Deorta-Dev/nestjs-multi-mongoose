import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
} from '@nestjs/common';
import { AnyObject, Connection } from 'mongoose';
import { MULTI_MONGOOSE_OPTIONS } from '../constants';
import * as types from '../types';
import { ConnectionManagerService } from './connection-manager.service';

/**
 * Performs data synchronisation across all active connections, simulating a
 * software-level replica-set.
 *
 * Strategy
 * ────────
 * 1. Enumerate every collection on the primary connection.
 * 2. For each collection, identify the "master" (connection with the most
 *    recent / most complete data).
 * 3. Upsert missing documents into lagging connections; overwrite stale ones
 *    using `updatedTime` as the version field.
 *
 * The sync runs:
 *  - Once at startup (if `syncOnStart` is true, which is the default).
 *  - Periodically if `syncInterval` > 0.
 */
@Injectable()
export class SyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name);
  private intervalRef: NodeJS.Timeout | null = null;

  /** System collections that must never be replicated */
  private readonly SYSTEM_COLLECTIONS = new Set([
    'system.users',
    'system.version',
  ]);

  constructor(
    private readonly connectionManager: ConnectionManagerService,
    @Inject(MULTI_MONGOOSE_OPTIONS)
    private readonly options: types.MultiMongooseModuleOptions,
  ) {}

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  onModuleInit(): void {
    const { syncOnStart = true, syncInterval = 0 } = this.options;

    if (syncOnStart) {
      // Defer so that forFeature models are registered first
      setTimeout(() => {
        this.syncAll().then();
      }, 2_000);
    }

    if (syncInterval > 0) {
      this.intervalRef = setInterval(() => {
        this.syncAll().then();
      }, syncInterval);
    }
  }

  onModuleDestroy(): void {
    if (this.intervalRef) {
      clearInterval(this.intervalRef);
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Manually trigger a full sync. Useful for custom scheduling or after
   * a connection comes back online.
   */
  async syncAll(): Promise<void> {
    const active = this.connectionManager.getActiveConnections();

    if (active.length <= 1) {
      this.logger.debug('Only one active connection – skipping sync.');
      return;
    }

    const primary = this.connectionManager.getPrimaryConnection();
    if (!primary?.connection?.db) return;

    this.logger.log(`Starting sync across ${active.length} connection(s)…`);

    try {
      const collections = await primary.connection.db
        .listCollections()
        .toArray();

      for (const col of collections) {
        if (this.SYSTEM_COLLECTIONS.has(col.name)) continue;
        await this.syncCollection(col.name, primary, active);
      }

      this.logger.log('Sync completed successfully.');
    } catch (err) {
      this.logger.error(`Sync failed: ${(err as AnyObject)?.message}`);
    }
  }

  /**
   * Sync only specific collections. Handy after a targeted write operation.
   */
  async syncCollections(collectionNames: string[]): Promise<void> {
    const active = this.connectionManager.getActiveConnections();
    if (active.length <= 1) return;

    const primary = this.connectionManager.getPrimaryConnection();
    if (!primary?.connection?.db) return;

    for (const name of collectionNames) {
      await this.syncCollection(name, primary, active);
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private async syncCollection(
    collectionName: string,
    primary: types.ManagedConnection,
    allActive: types.ManagedConnection[],
  ): Promise<void> {
    try {
      // ① Find the "master" for this collection
      const master = await this.findMaster(collectionName, allActive);
      if (!master || !master.connection.db) return;

      // ② Pull all documents from master
      const masterDocs = await master.connection.db
        .collection(collectionName)
        .find({})
        .toArray();

      if (masterDocs.length === 0) return;

      this.logger.debug(
        `[${collectionName}] Syncing ${masterDocs.length} docs from master (${master.name})`,
      );

      // ③ Upsert into every other active connection
      const targets = allActive.filter((c) => c.name !== master.name);

      await Promise.allSettled(
        targets.map((target) =>
          this.upsertIntoTarget(collectionName, masterDocs, target.connection),
        ),
      );
    } catch (err) {
      this.logger.warn(
        `[${collectionName}] Sync error: ${(err as AnyObject)?.message}`,
      );
    }
  }

  /**
   * Picks the connection that has the most documents **and** the most recent
   * `updatedTime`. Falls back to document count when timestamps are missing.
   */
  private async findMaster(
    collectionName: string,
    active: types.ManagedConnection[],
  ): Promise<types.ManagedConnection | null> {
    let master: types.ManagedConnection | null = null;
    let bestScore = { count: -1, ts: new Date(0) };

    for (const mc of active) {
      try {
        if (!mc.connection.db) continue;

        const col = mc.connection.db.collection(collectionName);

        const count = await col.countDocuments();
        const latest = (await col
          .find({})
          .sort({ updatedTime: -1 })
          .limit(1)
          .toArray()) as AnyObject[];

        const ts: Date =
          latest[0]?.updatedTime instanceof Date
            ? latest[0].updatedTime
            : new Date(0);

        const betterCount = count > bestScore.count;
        const sameCountNewerTs = count === bestScore.count && ts > bestScore.ts;

        if (betterCount || sameCountNewerTs) {
          bestScore = { count, ts };
          master = mc;
        }
      } catch {
        // This connection is unreachable right now – skip it
      }
    }

    return master;
  }

  private async upsertIntoTarget(
    collectionName: string,
    docs: AnyObject[],
    connection: Connection,
  ): Promise<void> {
    if (!connection.db) return;

    const col = connection.db.collection(collectionName);

    const ops = docs
      .filter((doc) => doc)
      .flatMap((doc: AnyObject) => [
        // Insert if the _id does not exist at all
        {
          updateOne: {
            filter: {
              _id: doc._id as AnyObject,
              updatedTime: { $exists: false },
            },
            update: { $setOnInsert: doc },
            upsert: true,
          },
        },
        // Overwrite if our version is newer
        {
          updateOne: {
            filter: {
              _id: doc._id as AnyObject,
              $or: [
                {
                  updatedTime: {
                    $lt: (doc.updatedTime ?? new Date()) as AnyObject,
                  },
                },
                { updatedTime: { $exists: false } },
              ],
            },
            update: { $set: doc },
          },
        },
      ]);

    if (ops.length > 0) {
      await col.bulkWrite(ops, { ordered: false });
    }
  }
}
