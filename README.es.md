# @deorta/nestjs-multi-mongoose

Módulo NestJS construido sobre `@nestjs/mongoose` que agrega soporte para **múltiples conexiones MongoDB simultáneas** con replicación automática de escrituras, degradación elegante y sincronización de datos al arrancar — funcionando como un replica set a nivel de software.

## Características

- **Replicación de escrituras** — cada create / update / delete se ejecuta en todas las conexiones en paralelo vía `Promise.allSettled`
- **Degradación elegante** — si algunas conexiones fallan la aplicación sigue funcionando; solo si _todas_ fallan la app se niega a iniciar
- **Sincronización al arranque** — al iniciar, la librería compara todas las bases de datos y reconcilia diferencias usando `updatedTime` como vector de versión
- **Sincronización periódica** — reconciliación por intervalo configurable para mantener las réplicas actualizadas
- **Lecturas con fallback** — las lecturas apuntan a la primaria; si está caída, el servicio encadena las conexiones restantes hasta que una responda
- **Filtrado de conexiones por esquema** — restringe la replicación a un subconjunto de conexiones mediante `connectionNames`
- **API de entidades / esquemas idéntica** — reutiliza `@Schema`, `@Prop` y `SchemaFactory` de `@nestjs/mongoose` sin cambios
- **Escrituras compatibles con operadores** — `$set`, `$inc` y otros operadores MongoDB se manejan correctamente; `updatedTime` se inyecta sin romper la sintaxis de operadores

---

## Instalación

```bash
npm install @deorta/nestjs-multi-mongoose mongoose @nestjs/mongoose rxjs
```

---

## Inicio rápido

### 1 · Registrar el módulo — `AppModule`

**Configuración síncrona**

```typescript
import { MultiMongooseModule } from '@deorta/nestjs-multi-mongoose';

@Module({
  imports: [
    MultiMongooseModule.forRoot({
      connections: [
        { name: 'primary',   uri: 'mongodb://host1:27017/mydb' },
        { name: 'secondary', uri: 'mongodb://host2:27017/mydb' },
        { name: 'tertiary',  uri: 'mongodb://host3:27017/mydb' },
      ],
      syncOnStart:   true,        // por defecto: true
      syncInterval:  5 * 60_000, // re-sincronizar cada 5 min; 0 = desactivado (por defecto)
      retryAttempts: 3,           // por defecto: 3
      retryDelay:    3_000,       // ms entre reintentos (por defecto: 3000)
    }),
  ],
})
export class AppModule {}
```

**Configuración asíncrona** (p.ej. con `ConfigService`)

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

También puedes usar `useClass` o `useExisting` implementando `MultiMongooseOptionsFactory`:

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

### 2 · Definir entidades — igual que con `@nestjs/mongoose`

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
  updatedTime?: Date;  // vector de versión del sync — no eliminar
}

export const UserSchema = SchemaFactory.createForClass(User);
```

> **Importante:** El campo `updatedTime` es el vector de versión del sistema de sincronización. Cada operación de escritura lo inyecta automáticamente. Las entidades deben declararlo para que TypeScript no se queje cuando aparezca en los resultados.

---

### 3 · Registrar esquemas en un módulo de funcionalidad

**Replicar en todas las conexiones (comportamiento por defecto)**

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

**Replicar solo en conexiones específicas**

```typescript
@Module({
  imports: [
    MultiMongooseModule.forFeature([
      {
        name: SportBet.name,
        schema: SportBetSchema,
        entity: SportBet,
        connectionNames: ['primary', 'secondary'], // ← solo estas dos
      },
    ]),
  ],
  providers: [SportBetRepositoryService],
  exports: [SportBetRepositoryService],
})
export class SportBetRepositoryModule {}
```

Los valores de `connectionNames` deben coincidir con los campos `name` configurados en `forRoot`. Si el array está presente pero ningún nombre coincide, el módulo lanza un error descriptivo al iniciar.

---

### 4 · Inyectar y usar el repositorio

**Patrón de composición (recomendado)**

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

  // Funciona correctamente con operadores MongoDB
  updateName(id: string, name: string): Observable<any> {
    return this.repo.updateOne({ _id: id }, { $set: { name } });
  }

  remove(id: string): Observable<any> {
    return this.repo.deleteMany({ _id: id });
  }
}
```

**Patrón de herencia (si prefieres extender)**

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

> El patrón de composición es preferido: es más limpio, más fácil de testear y evita casteos internos. Usa herencia solo cuando necesites sobreescribir un método de la clase base directamente.

---

## Referencia de API

### `MultiBaseRepositoryService<T>`

Todos los métodos retornan `Observable<T>`. Las escrituras se replican; las lecturas apuntan a la primaria con fallback automático.

| Método | ¿Replica? | Descripción |
|---|---|---|
| `create(doc)` | ✅ Todas | Insertar un documento |
| `createMany(docs, opts?)` | ✅ Todas | Insertar múltiples documentos |
| `find(q, proj?, opts?)` | ❌ Lectura | Consultar múltiples documentos |
| `findOne(q, proj?, opts?)` | ❌ Lectura | Consultar un único documento |
| `count(q)` | ❌ Lectura | Contar documentos que coincidan |
| `aggregate(pipeline, hydrate?)` | ❌ Lectura | Pipeline de agregación MongoDB |
| `findOneAndUpdate(q, doc, opts?)` | ✅ Todas | Búsqueda y actualización atómica |
| `findOneAndDelete(q, opts?)` | ✅ Todas | Búsqueda y eliminación atómica |
| `updateOne(q, doc)` | ✅ Todas | Actualizar el primer documento que coincida |
| `updateMany(q, doc)` | ✅ Todas | Actualizar todos los documentos que coincidan |
| `updateObject(obj)` | ✅ Todas | Actualizar usando el `_id` extraído del propio objeto |
| `upsert(q, data)` | ✅ Todas | Actualizar si existe, insertar si no |
| `upsertBulk(data[])` | ✅ Todas | Operaciones de upsert en lote |
| `updateBulk(data[])` | ✅ Todas | Operaciones de update en lote |
| `deleteMany(q)` | ✅ Todas | Eliminar todos los documentos que coincidan |

**Notas sobre escrituras:**
- `_id` se elimina automáticamente de los documentos de actualización para evitar errores de campo inmutable.
- `updatedTime: new Date()` se inyecta en cada escritura. Para documentos con operadores (`{ $set: {...} }`), se inyecta dentro de `$set` para mantener la sintaxis válida.
- `updateObject` emite un error observable si el objeto no tiene `_id`.

---

### `SyncService`

Se inyecta automáticamente por el módulo. También puedes inyectarlo en tus propios servicios para disparar sincronizaciones manuales.

```typescript
constructor(private readonly syncService: SyncService) {}

// Sincronizar todas las colecciones en todas las conexiones
await this.syncService.syncAll();

// Sincronizar solo colecciones específicas (p.ej. después de una importación masiva)
await this.syncService.syncCollections(['users', 'orders']);
```

---

### `ConnectionManagerService`

```typescript
constructor(private readonly cm: ConnectionManagerService) {}

cm.getActiveConnections()   // ManagedConnection[] — solo conexiones activas
cm.getAllConnections()       // ManagedConnection[] — todas, incluidas las caídas
cm.getPrimaryConnection()   // ManagedConnection | undefined
```

Estructura de `ManagedConnection`:

```typescript
interface ManagedConnection {
  name:        string;
  config:      MultiMongooseConnectionConfig;
  connection:  mongoose.Connection;
  isAvailable: boolean;  // actualizado en tiempo real por eventos de conexión
  isPrimary:   boolean;  // true para la primera conexión en la lista
}
```

---

### `@InjectMultiModel(modelName)`

Decorador de parámetro que inyecta un `MultiBaseRepositoryService<T>` pre-configurado con las conexiones y modelos registrados para ese esquema.

```typescript
@InjectMultiModel(User.name)
private readonly repo: MultiBaseRepositoryService<User>
```

---

### Helpers de tokens

Útiles al construir providers personalizados.

```typescript
import { getMultiModelToken, getConnectionToken } from '@your-org/nestjs-multi-mongoose';

getMultiModelToken('User')       // → 'MultiMongooseModel:User'
getConnectionToken('primary')    // → 'MultiMongooseConnection:primary'
```

---

## Referencia de configuración

### `MultiMongooseModuleOptions`

| Campo | Tipo | Por defecto | Descripción |
|---|---|---|---|
| `connections` | `MultiMongooseConnectionConfig[]` | — | **Requerido.** Lista de conexiones MongoDB. La primera es la primaria. |
| `syncOnStart` | `boolean` | `true` | Realiza una sincronización completa 2 s después de que el módulo inicializa. |
| `syncInterval` | `number` (ms) | `0` | Repite la sincronización cada N ms. `0` para desactivar. |
| `retryAttempts` | `number` | `3` | Número de reintentos antes de marcar una conexión como no disponible. |
| `retryDelay` | `number` (ms) | `3000` | Espera entre reintentos. |

### `MultiMongooseConnectionConfig`

| Campo | Tipo | Por defecto | Descripción |
|---|---|---|---|
| `uri` | `string` | — | **Requerido.** URI de conexión MongoDB. |
| `name` | `string` | `'primary'` / `'conn_N'` | Identificador legible. Se usa en logs y en el filtrado de `connectionNames`. |
| `options` | `ConnectOptions` | — | Opciones nativas de Mongoose / driver MongoDB (p.ej. `serverSelectionTimeoutMS`). |

### `MultiMongooseSchemaDefinition`

| Campo | Tipo | Descripción |
|---|---|---|
| `name` | `string` | **Requerido.** Nombre de la clase de entidad, p.ej. `User.name`. |
| `schema` | `Schema` | **Requerido.** Esquema Mongoose. |
| `entity` | `Function` | Clase de entidad para hidratar los resultados. Si se omite, se retornan objetos planos. |
| `connectionNames` | `string[]` | Restringe este esquema a un subconjunto de conexiones. Omitir para apuntar a todas. |

---

## Estrategia de sincronización

Al arrancar y en cada `syncInterval`:

1. Se listan todas las colecciones de la conexión primaria (o la primera disponible).
2. Para cada colección se determina el **master** — la conexión con el mayor número de documentos y el `updatedTime` más reciente en su último registro.
3. Se hace upsert de todos los documentos del master en las réplicas rezagadas. Un documento se actualiza en una réplica solo si el `updatedTime` del master es estrictamente más nuevo, evitando que datos viejos sobreescriban escrituras recientes.
4. Las colecciones del sistema (`system.users`, `system.version`) siempre se excluyen.

---

## Comportamiento en modo degradado

| Situación | Comportamiento |
|---|---|
| Todas las conexiones activas | Lecturas → primaria. Escrituras → todas en paralelo. |
| Primaria falla en lectura | Encadena las conexiones disponibles restantes en orden hasta que una responda. |
| Secundaria falla en escritura | Escritura omitida y logueada. `SyncService` reconcilia en el siguiente ciclo. |
| **Todas** las conexiones fallan | `ConnectionManagerService.onModuleInit` lanza error — la app **no** inicia. |
| Conexión se recupera | `isAvailable` cambia a `true` en el evento `reconnected` de Mongoose. Las lecturas y escrituras la incluyen automáticamente. |

---

## Símbolos exportados

```typescript
// Módulo
MultiMongooseModule

// Servicios
ConnectionManagerService
SyncService
MultiBaseRepositoryService

// Decorador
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

// Helpers de tokens
getMultiModelToken(modelName: string): string
getConnectionToken(name: string): string
```

---

## Dependencias entre pares (peer dependencies)

| Paquete | Versión |
|---|---|
| `@nestjs/common` | `^10.0.0` |
| `@nestjs/core` | `^10.0.0` |
| `mongoose` | `^8.0.0` |
| `rxjs` | `^7.0.0` |

---

## Licencia

MIT