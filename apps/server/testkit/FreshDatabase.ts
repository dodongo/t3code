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

/** Opens a private copy of an empty, fully migrated database for each layer build. */
export const freshDatabase = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: yield* databaseRoot.parse(ConfigProvider.fromEnv()).pipe(Effect.orDie),
      prefix: "t3-test-db-",
    });
    const file = path.join(directory, "state.sqlite");
    if (migrated === undefined) {
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql`VACUUM INTO ${file}`).pipe(
        Effect.provide(Layer.fresh(Sqlite.layerMemory)),
      );
      migrated = yield* fs.readFile(file);
    } else {
      yield* fs.writeFile(file, migrated);
    }
    return Sqlite.layerFromPath(file).pipe(
      Layer.provide(
        Layer.succeed(Sqlite.SqliteClientLayer, (config) =>
          NodeSqliteClient.layer({ ...config, readerWorker: false, writerWorker: false }),
        ),
      ),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));
