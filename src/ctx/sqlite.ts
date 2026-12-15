/**
 * Zero-dependency SQLite adapter supporting both Node.js >=22.5 (`node:sqlite`)
 * and Bun (`bun:sqlite`) transparently.
 */

export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export async function openSqlite(dbPath: string): Promise<SqliteDb> {
  // Prefer Bun's native driver when running under Bun
  if (typeof (globalThis as Record<string, unknown>).Bun !== "undefined") {
    const modName = "bun:sqlite";
    const mod = (await import(modName)) as {
      Database: new (path: string) => {
        exec(sql: string): void;
        query(sql: string): {
          run(...params: unknown[]): unknown;
          get(...params: unknown[]): Record<string, unknown> | null;
          all(...params: unknown[]): Record<string, unknown>[];
        };
        close(): void;
      };
    };
    const db = new mod.Database(dbPath);
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const stmt = db.query(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: (...params) => stmt.get(...params) ?? undefined,
          all: (...params) => stmt.all(...params),
        };
      },
      close: () => db.close(),
    };
  }

  // Node.js >=22.5 built-in `node:sqlite`
  try {
    const modName = "node:sqlite";
    const mod = (await import(modName)) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): SqliteStatement;
        close(): void;
      };
    };
    const db = new mod.DatabaseSync(dbPath);
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.prepare(sql),
      close: () => db.close(),
    };
  } catch (err) {
    throw new Error(
      `trimtok ctx requires Node.js >= 22.5.0 (built-in node:sqlite) or Bun. Current Node: ${process.version}. (${String(err)})`,
    );
  }
}

export async function checkSqliteFts5(): Promise<{ ok: boolean; driver: string; error?: string }> {
  const driver = typeof (globalThis as Record<string, unknown>).Bun !== "undefined" ? "bun:sqlite" : "node:sqlite";
  try {
    const db = await openSqlite(":memory:");
    db.exec("CREATE VIRTUAL TABLE _t USING fts5(x); INSERT INTO _t VALUES ('ok');");
    const rows = db.prepare("SELECT x FROM _t WHERE _t MATCH ?").all("ok");
    db.close();
    return { ok: rows.length === 1, driver };
  } catch (err) {
    return { ok: false, driver, error: err instanceof Error ? err.message : String(err) };
  }
}
