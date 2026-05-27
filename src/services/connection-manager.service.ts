import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
} from '@nestjs/common';
import { AnyObject } from 'mongoose';
import {
  MULTI_MONGOOSE_OPTIONS,
  MULTI_MONGOOSE_CONNECTIONS,
} from '../constants';
import * as types from '../types';

/**
 * Manages the lifecycle of every configured MongoDB connection.
 *
 * Rules
 * ──────
 * - Connections are attempted in parallel with configurable retries.
 * - If a connection fails after all retries it is marked `isAvailable = false`
 *   but the application keeps running.
 * - If **every** connection fails the module throws, crashing the app.
 * - Disconnection / reconnection events keep `isAvailable` up to date so that
 *   `MultiBaseRepositoryService` always routes to live connections.
 */
@Injectable()
export class ConnectionManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectionManagerService.name);

  constructor(
    @Inject(MULTI_MONGOOSE_OPTIONS)
    private readonly options: types.MultiMongooseModuleOptions,
    @Inject(MULTI_MONGOOSE_CONNECTIONS)
    private readonly managedConnections: types.ManagedConnection[],
  ) {}

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async onModuleInit(): Promise<void> {
    const { retryAttempts = 3, retryDelay = 3_000 } = this.options;

    await Promise.allSettled(
      this.managedConnections.map((mc) =>
        this.connectWithRetry(mc, retryAttempts, retryDelay),
      ),
    );

    const available = this.managedConnections.filter(
      (c) => c.isAvailable,
    ).length;
    const total = this.managedConnections.length;

    if (available === 0) {
      throw new Error(
        `[MultiMongoose] All ${total} database connection(s) failed. Cannot start application.`,
      );
    }

    if (available < total) {
      this.logger.warn(
        `[MultiMongoose] ${available}/${total} connections available. ` +
          `Running in degraded mode – failed connections will be retried automatically.`,
      );
    } else {
      this.logger.log(
        `[MultiMongoose] All ${total} database connection(s) established successfully.`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(
      this.managedConnections
        .filter((mc) => mc.connection)
        .map((mc) => mc.connection.close()),
    );
    this.logger.log('[MultiMongoose] All connections closed.');
  }

  // ── Public API ────────────────────────────────────────────────────────────

  getActiveConnections(): types.ManagedConnection[] {
    return this.managedConnections.filter((c) => c.isAvailable);
  }

  getAllConnections(): types.ManagedConnection[] {
    return this.managedConnections;
  }

  /**
   * Returns the primary connection if alive, falls back to the first
   * available connection.
   */
  getPrimaryConnection(): types.ManagedConnection | undefined {
    return (
      this.managedConnections.find((c) => c.isPrimary && c.isAvailable) ??
      this.managedConnections.find((c) => c.isAvailable)
    );
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private async connectWithRetry(
    mc: types.ManagedConnection,
    retryAttempts: number,
    retryDelay: number,
  ): Promise<void> {
    for (let attempt = 1; attempt <= retryAttempts; attempt++) {
      try {
        // Each ManagedConnection.connection was created with createConnection()
        // in forRoot() – we need to open the URI now.
        await mc.connection.openUri(mc.config.uri, {
          ...mc.config.options,
          serverSelectionTimeoutMS: 5_000,
        });

        mc.isAvailable = true;
        this.logger.log(
          `[${mc.name}] Connected (attempt ${attempt}/${retryAttempts})`,
        );

        this.attachConnectionEvents(mc);
        return;
      } catch (err) {
        this.logger.warn(
          `[${mc.name}] Connection attempt ${attempt}/${retryAttempts} failed: ${(err as AnyObject)?.message}`,
        );

        if (attempt < retryAttempts) {
          await this.sleep(retryDelay);
        }
      }
    }

    this.logger.error(
      `[${mc.name}] Exhausted ${retryAttempts} retries – this connection will be unavailable.`,
    );
    mc.isAvailable = false;
  }

  private attachConnectionEvents(mc: types.ManagedConnection): void {
    mc.connection.on('disconnected', () => {
      this.logger.warn(`[${mc.name}] Disconnected`);
      mc.isAvailable = false;
    });

    mc.connection.on('reconnected', () => {
      this.logger.log(`[${mc.name}] Reconnected`);
      mc.isAvailable = true;
    });

    mc.connection.on('error', (err: AnyObject) => {
      this.logger.error(`[${mc.name}] Error: ${err?.message}`);
      mc.isAvailable = false;
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
