# @deorta/nestjs-multi-mongoose

A NestJS module built on top of `@nestjs/mongoose` that adds **multi-connection MongoDB support** with automatic write replication, graceful degradation, and startup data synchronisation across all databases — behaving like a software-level replica set.

## Features

- **Write replication** — every create / update / delete runs on all connections in parallel via `Promise.allSettled`
- **Graceful degradation** — if some connections fail the app keeps running; only if _all_ fail does the app refuse to start
- **Startup sync** — on boot, the library compares all databases and reconciles differences using `updatedTime` as the version vector
- **Periodic sync** — optional interval-based reconciliation to keep replicas in check
- **Fallback reads** — reads target the primary; if it is down, the service chains through remaining connections until one succeeds
- **Per-schema connection filtering** — restrict replication to a specific subset of connections via `connectionNames`
- **Identical entity / schema API** — reuses `@Schema`, `@Prop`, and `SchemaFactory` from `@nestjs/mongoose` unchanged
- **Operator-aware writes** — `$set`, `$inc`, and other MongoDB update operators are handled correctly; `updatedTime` is injected without breaking operator syntax

---

## Installation

```bash
npm install @deorta/nestjs-multi-mongoose mongoose @nestjs/mongoose rxjs
```

---

## Quick Start

### 1 · Register the module — `AppModule`

**Synchronous**

```typescript
import { MultiMongooseModule } from '@your-org/nestjs-multi-mongoose';

@Module({
  imports: [
    MultiMongooseModule.forRoot({
      connections: [
        { name: 'primary',   uri: 'mongodb://host1:27017/mydb' },
        { name: 'secondary', uri: 'mongodb://host2:27017/mydb' },
        { name: 'tertiary',  uri: 'mongodb://host3:27017/mydb' },
      ],
      syncOnStart:    true,        // default: true
      syncInterval:   5 * 60_000, // re-sync every 5 min; 0 = disabled (default)
      retryAttempts:  3,           // default: 3
      retryDelay:     3_000,       // ms between retries (default: 3000)
    }),
  ],
})
export class AppModule {}
```

**Asynchronous** (e.g. with `ConfigService`)

```typescript
MultiMongooseModule.forRootAsync({
  imports: [ConfigModule],
  useFactory: (cfg: ConfigService) => ({
    connections: [
      { name: 'primary',   uri: cfg.get('MONGO_PRIMARY') },
      { name: 'secondary', uri: cfg.get('MONGO_SECONDARY') },
    ],
    syncOnStart: true,
  }),
  inject: [ConfigService],
}),
```

You can also use `useClass` or `useExisting` by implementing `MultiMongooseOptionsFactory`:

```typescript
@Injectable()
export class MongoConfigService implements MultiMongooseOptionsFactory {
  createMultiMongooseOptions(): MultiMongooseModuleOptions {
    return {
      connections: [
        { name: 'primary', uri: process.env.MONGO_PRIMARY },
      ],
    };
  }
}

MultiMongooseModule.forRootAsync({ useClass: MongoConfigService })
```

---

### 2 · Define entities — unchanged from `@nestjs/mongoose`

```typescript
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

@Schema({ timestamps: { createdAt: 'createdTime', updatedAt: 'updatedTime' } })
export class User {
  @Prop({ required: true })
  name: string;

  @Prop({ required: true, unique: true })
  email: string;

  @Prop()
  age: number;

  _id?: any;
  createdTime?: Date;
  updatedTime?: Date;  // used as the sync version vector — do not remove
}

export const UserSchema = SchemaFactory.createForClass(User);
```

> **Important:** The `updatedTime` field is the sync version vector. Every write operation injects it automatically. Entities should declare it so TypeScript does not complain when the field appears in results.

---

### 3 · Register schemas in a feature module

**Replicate to all connections (default)**

```typescript
@Module({
  imports: [
    MultiMongooseModule.forFeature([
      { name: User.name, schema: UserSchema, entity: User },
    ]),
  ],
  providers: [UserService],
  exports: [UserService],
})
export class UsersModule {}
```

**Replicate to specific connections only**

```typescript
@Module({
  imports: [
    MultiMongooseModule.forFeature([
      {
        name: SportBet.name,
        schema: SportBetSchema,
        entity: SportBet,
        connectionNames: ['primary', 'secondary'], // ← only these two
      },
    ]),
  ],
  providers: [SportBetRepositoryService],
  exports: [SportBetRepositoryService],
})
export class SportBetRepositoryModule {}
```

`connectionNames` values must match the `name` fields configured in `forRoot`. If the array is provided but none of the names match, the module throws at startup with a descriptive error.

---

### 4 · Inject and use the repository

**Composition pattern (recommended)**

```typescript
import { Injectable } from '@nestjs/common';
import { InjectMultiModel, MultiBaseRepositoryService } from '@your-org/nestjs-multi-mongoose';
import { Observable } from 'rxjs';

@Injectable()
export class UserService {
  constructor(
    @InjectMultiModel(User.name)
    private readonly repo: MultiBaseRepositoryService<User>,
  ) {}

  findAll(): Observable<User[]> {
    return this.repo.find({});
  }

  findById(id: string): Observable<User> {
    return this.repo.findOne({ _id: id });
  }

  create(dto: Partial<User>): Observable<User> {
    return this.repo.create(dto);
  }

  // Works correctly with MongoDB operators — updatedTime is injected safely
  updateName(id: string, name: string): Observable<any> {
    return this.repo.updateOne({ _id: id }, { $set: { name } });
  }

  remove(id: string): Observable<any> {
    return this.repo.deleteMany({ _id: id });
  }
}
```

**Inheritance pattern (if you prefer to extend)**

```typescript
@Injectable()
export class SportBetRepositoryService extends MultiBaseRepositoryService<SportBet> {
  constructor(
    @InjectMultiModel(SportBet.name)
    repo: MultiBaseRepositoryService<SportBet>,
  ) {
    super(
      (repo as any)['managedConnections'],
      (repo as any)['models'],
      SportBet,
    );
  }
}
```

> The composition pattern is preferred: it is cleaner, easier to test, and avoids internal casting. Use inheritance only when you need to override a base method directly.

---

## API Reference

### `MultiBaseRepositoryService<T>`

All methods return `Observable<T>`. Writes are replicated; reads target the primary with automatic fallback.

| Method | Replicates? | Description |
|---|---|---|
| `create(doc)` | ✅ All | Insert one document |
| `createMany(docs, opts?)` | ✅ All | Insert many documents |
| `find(q, proj?, opts?)` | ❌ Read | Query multiple documents |
| `findOne(q, proj?, opts?)` | ❌ Read | Query a single document |
| `count(q)` | ❌ Read | Count matching documents |
| `aggregate(pipeline, hydrate?)` | ❌ Read | MongoDB aggregation pipeline |
| `findOneAndUpdate(q, doc, opts?)` | ✅ All | Atomic find-and-update |
| `findOneAndDelete(q, opts?)` | ✅ All | Atomic find-and-delete |
| `updateOne(q, doc)` | ✅ All | Update first matching document |
| `updateMany(q, doc)` | ✅ All | Update all matching documents |
| `updateObject(obj)` | ✅ All | Update by `_id` extracted from the object itself |
| `upsert(q, data)` | ✅ All | Update if found, insert if not |
| `upsertBulk(data[])` | ✅ All | Bulk upsert operations |
| `updateBulk(data[])` | ✅ All | Bulk update operations |
| `deleteMany(q)` | ✅ All | Delete all matching documents |

**Notes on writes:**
- `_id` is automatically stripped from update documents to prevent accidental immutable field errors.
- `updatedTime: new Date()` is injected on every write. For operator-style documents (`{ $set: {...} }`), it is injected inside `$set` to keep syntax valid.
- `updateObject` throws an observable error if the object has no `_id`.

---

### `SyncService`

Injected automatically by the module. You can also inject it in your own services to trigger manual syncs.

```typescript
constructor(private readonly syncService: SyncService) {}

// Sync all collections across all connections
await this.syncService.syncAll();

// Sync only specific collections (e.g. after a bulk import)
await this.syncService.syncCollections(['users', 'orders']);
```

---

### `ConnectionManagerService`

```typescript
constructor(private readonly cm: ConnectionManagerService) {}

cm.getActiveConnections()   // ManagedConnection[] — only alive connections
cm.getAllConnections()       // ManagedConnection[] — all, including down ones
cm.getPrimaryConnection()   // ManagedConnection | undefined
```

`ManagedConnection` shape:

```typescript
interface ManagedConnection {
  name:        string;
  config:      MultiMongooseConnectionConfig;
  connection:  mongoose.Connection;
  isAvailable: boolean;  // updated in real time by connection events
  isPrimary:   boolean;  // true for the first connection in the list
}
```

---

### `@InjectMultiModel(modelName)`

Parameter decorator that injects a `MultiBaseRepositoryService<T>` pre-wired to the connections and models registered for that schema.

```typescript
@InjectMultiModel(User.name)
private readonly repo: MultiBaseRepositoryService<User>
```

---

### Token helpers

Useful when building custom providers.

```typescript
import { getMultiModelToken, getConnectionToken } from '@your-org/nestjs-multi-mongoose';

getMultiModelToken('User')       // → 'MultiMongooseModel:User'
getConnectionToken('primary')    // → 'MultiMongooseConnection:primary'
```

---

## Configuration reference

### `MultiMongooseModuleOptions`

| Field | Type | Default | Description |
|---|---|---|---|
| `connections` | `MultiMongooseConnectionConfig[]` | — | **Required.** List of MongoDB connections. First one is the primary. |
| `syncOnStart` | `boolean` | `true` | Perform a full sync across all databases 2 s after the module initialises. |
| `syncInterval` | `number` (ms) | `0` | Repeat sync every N ms. Set to `0` to disable. |
| `retryAttempts` | `number` | `3` | How many times to retry a failing connection before marking it unavailable. |
| `retryDelay` | `number` (ms) | `3000` | Delay between retries. |

### `MultiMongooseConnectionConfig`

| Field | Type | Default | Description |
|---|---|---|---|
| `uri` | `string` | — | **Required.** MongoDB connection URI. |
| `name` | `string` | `'primary'` / `'conn_N'` | Human-readable identifier. Used in logs and in `connectionNames` filtering. |
| `options` | `ConnectOptions` | — | Native Mongoose / MongoDB driver options (e.g. `serverSelectionTimeoutMS`). |

### `MultiMongooseSchemaDefinition`

| Field | Type | Description |
|---|---|---|
| `name` | `string` | **Required.** Entity class name, e.g. `User.name`. |
| `schema` | `Schema` | **Required.** Mongoose schema. |
| `entity` | `Function` | Entity class used to hydrate query results. When omitted, plain objects are returned. |
| `connectionNames` | `string[]` | Restrict this schema to a subset of connections. Omit to target all connections. |

---

## Sync strategy

On startup and at every `syncInterval`:

1. List all collections from the primary (or first available) connection.
2. For each collection, determine the **master** — the connection with the highest document count and the most recent `updatedTime` on its latest record.
3. Upsert all master documents into lagging replicas. A document is updated in a replica only if the master's `updatedTime` is strictly newer, preventing older data from overwriting newer writes.
4. System collections (`system.users`, `system.version`) are always excluded.

---

## Degraded-mode behaviour

| Situation | Behaviour |
|---|---|
| All connections OK | Reads → primary. Writes → all connections in parallel. |
| Primary fails on read | Chains through remaining available connections in order until one succeeds. |
| Secondary fails on write | Write skipped and logged. `SyncService` reconciles on the next pass. |
| **All** connections fail | `ConnectionManagerService.onModuleInit` throws — app does **not** start. |
| Connection recovers | `isAvailable` flipped to `true` on the Mongoose `reconnected` event. Subsequent reads and writes automatically route through it again. |

---

## Exported symbols

```typescript
// Module
MultiMongooseModule

// Services
ConnectionManagerService
SyncService
MultiBaseRepositoryService

// Decorator
InjectMultiModel

// Interfaces
MultiMongooseConnectionConfig
MultiMongooseModuleOptions
MultiMongooseModuleAsyncOptions
MultiMongooseOptionsFactory
MultiMongooseSchemaDefinition
ManagedConnection
BaseEntity
UpdateBulkData
MultiMongooseOrmInterface

// Token helpers
getMultiModelToken(modelName: string): string
getConnectionToken(name: string): string
```

---

## Peer dependencies

| Package | Version |
|---|---|
| `@nestjs/common` | `^10.0.0` |
| `@nestjs/core` | `^10.0.0` |
| `mongoose` | `^8.0.0` |
| `rxjs` | `^7.0.0` |

---

## License

MIT