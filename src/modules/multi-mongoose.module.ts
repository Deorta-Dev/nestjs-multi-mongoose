import { DynamicModule, Global, Module, Provider } from '@nestjs/common';
import { createConnection } from 'mongoose';

import {
  MULTI_MONGOOSE_OPTIONS,
  MULTI_MONGOOSE_CONNECTIONS,
} from '../constants';
import {
  ManagedConnection,
  MultiMongooseModuleOptions,
  MultiMongooseModuleAsyncOptions,
  MultiMongooseOptionsFactory,
  MultiMongooseSchemaDefinition,
} from '../types';
import {
  ConnectionManagerService,
  MultiBaseRepositoryService,
} from '../services';
import { SyncService } from '../services/sync.service';
import { getMultiModelToken } from '../functions';

@Global()
@Module({})
export class MultiMongooseModule {
  // ─── forRoot (sync) ────────────────────────────────────────────────────────

  static forRoot(options: MultiMongooseModuleOptions): DynamicModule {
    const managedConnections = MultiMongooseModule.buildConnections(options);

    const connectionsProvider: Provider = {
      provide: MULTI_MONGOOSE_CONNECTIONS,
      useValue: managedConnections,
    };

    const optionsProvider: Provider = {
      provide: MULTI_MONGOOSE_OPTIONS,
      useValue: options,
    };

    return {
      module: MultiMongooseModule,
      global: true,
      providers: [
        optionsProvider,
        connectionsProvider,
        ConnectionManagerService,
        SyncService,
      ],
      exports: [
        MULTI_MONGOOSE_CONNECTIONS,
        ConnectionManagerService,
        SyncService,
      ],
    };
  }

  // ─── forRootAsync ──────────────────────────────────────────────────────────

  static forRootAsync(
    asyncOptions: MultiMongooseModuleAsyncOptions,
  ): DynamicModule {
    const asyncProviders =
      MultiMongooseModule.buildAsyncProviders(asyncOptions);

    const connectionsProvider: Provider = {
      provide: MULTI_MONGOOSE_CONNECTIONS,
      useFactory: (options: MultiMongooseModuleOptions) =>
        MultiMongooseModule.buildConnections(options),
      inject: [MULTI_MONGOOSE_OPTIONS],
    };

    return {
      module: MultiMongooseModule,
      global: true,
      imports: asyncOptions.imports ?? [],
      providers: [
        ...asyncProviders,
        connectionsProvider,
        ConnectionManagerService,
        SyncService,
      ],
      exports: [
        MULTI_MONGOOSE_CONNECTIONS,
        ConnectionManagerService,
        SyncService,
      ],
    };
  }

  // ─── forFeature ────────────────────────────────────────────────────────────

  /**
   * Register one or more Mongoose schemas for a feature module.
   *
   * Each definition can optionally specify `connectionNames` to restrict
   * replication to a subset of the global connections. When `connectionNames`
   * is omitted (or empty) the schema is registered on **all** connections.
   *
   * @example – replicate to every connection
   * MultiMongooseModule.forFeature([
   *   { name: User.name, schema: UserSchema, entity: User },
   * ])
   *
   * @example – replicate only to specific connections
   * MultiMongooseModule.forFeature([
   *   {
   *     name: SportBet.name,
   *     schema: SportBetSchema,
   *     entity: SportBet,
   *     connectionNames: ['primary', 'secondary'],
   *   },
   * ])
   */
  static forFeature(schemas: MultiMongooseSchemaDefinition[]): DynamicModule {
    const providers: Provider[] = schemas.map((def) => ({
      provide: getMultiModelToken(def.name),
      useFactory: (allConnections: ManagedConnection[]) => {
        // ── Filter connections ─────────────────────────────────────────────
        const targetConnections =
          def.connectionNames && def.connectionNames.length > 0
            ? allConnections.filter((mc) =>
                def.connectionNames!.includes(mc.name),
              )
            : allConnections;

        if (targetConnections.length === 0) {
          throw new Error(
            `[MultiMongoose] forFeature("${def.name}"): none of the requested ` +
              `connections [${def.connectionNames?.join(', ')}] were found. ` +
              `Available: [${allConnections.map((c) => c.name).join(', ')}].`,
          );
        }

        // ── Register schema on each target connection ──────────────────────
        // createConnection() objects accept model registration before the
        // TCP link is established; Mongoose queues the operations internally.
        const models = targetConnections.map((mc) => {
          try {
            return (
              mc.connection.models[def.name] ??
              mc.connection.model(def.name, def.schema)
            );
          } catch {
            return mc.connection.model(def.name, def.schema);
          }
        });

        return new MultiBaseRepositoryService(
          targetConnections,
          models,
          def.entity ?? Object,
        );
      },
      inject: [MULTI_MONGOOSE_CONNECTIONS],
    }));

    return {
      module: MultiMongooseModule,
      providers,
      exports: providers,
    };
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private static buildConnections(
    options: MultiMongooseModuleOptions,
  ): ManagedConnection[] {
    return options.connections.map((config, index) => {
      const name = config.name ?? (index === 0 ? 'primary' : `conn_${index}`);
      const connection = createConnection();

      return {
        name,
        config,
        connection,
        isAvailable: false,
        isPrimary: index === 0,
      } satisfies ManagedConnection;
    });
  }

  private static buildAsyncProviders(
    asyncOptions: MultiMongooseModuleAsyncOptions,
  ): Provider[] {
    if (asyncOptions.useFactory) {
      return [
        {
          provide: MULTI_MONGOOSE_OPTIONS,
          useFactory: asyncOptions.useFactory,
          inject: asyncOptions.inject ?? [],
        },
      ];
    }

    if (asyncOptions.useClass) {
      return [
        {
          provide: asyncOptions.useClass,
          useClass: asyncOptions.useClass,
        },
        {
          provide: MULTI_MONGOOSE_OPTIONS,
          useFactory: (factory: MultiMongooseOptionsFactory) =>
            factory.createMultiMongooseOptions(),
          inject: [asyncOptions.useClass],
        },
      ];
    }

    if (asyncOptions.useExisting) {
      return [
        {
          provide: MULTI_MONGOOSE_OPTIONS,
          useFactory: (factory: MultiMongooseOptionsFactory) =>
            factory.createMultiMongooseOptions(),
          inject: [asyncOptions.useExisting],
        },
      ];
    }

    throw new Error(
      'MultiMongooseModule.forRootAsync() requires useFactory, useClass, or useExisting.',
    );
  }
}
