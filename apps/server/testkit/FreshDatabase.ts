import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../src/persistence/Sqlite.ts";

const databaseRoot = Config.String("FORK_TEST_DB_ROOT").pipe(Config.withDefault(undefined));
let migrated: Uint8Array | undefined;

/** Opens a private copy of an empty, fully migrated database, without disk syncs, for each layer build. Test files run by fork-tests reuse the first published migration. */
export const freshDatabase = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* databaseRoot.parse(ConfigProvider.fromEnv()).pipe(Effect.orDie);
    const directory = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "t3-test-db-" });
    const file = path.join(directory, "state.sqlite");
    const shared = root === undefined ? undefined : path.join(root, "migrated.sqlite");
    if (migrated === undefined && shared !== undefined && (yield* fs.exists(shared)))
      migrated = yield* fs.readFile(shared);
    if (migrated === undefined) {
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql`VACUUM INTO ${file}`).pipe(
        Effect.provide(Layer.fresh(Sqlite.layerMemory)),
      );
      migrated = yield* fs.readFile(file);
      if (shared !== undefined) {
        const staged = path.join(directory, "migrated.sqlite");
        yield* fs.writeFile(staged, migrated);
        yield* fs.rename(staged, shared);
      }
    } else {
      yield* fs.writeFile(file, migrated);
    }
    return Layer.effectDiscard(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.andThen(sql`PRAGMA synchronous = OFF`, sql`PRAGMA checkpoint_fullfsync = OFF`),
      ),
    ).pipe(
      Layer.provideMerge(Sqlite.layerFromPath(file)),
      Layer.provide(
        Layer.succeed(Sqlite.SqliteClientLayer, (config) =>
          NodeSqliteClient.layer({ ...config, readerWorker: false, writerWorker: false }),
        ),
      ),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));
