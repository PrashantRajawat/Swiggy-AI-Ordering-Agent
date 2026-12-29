import Database from "better-sqlite3";

const dbPath = process.env.SQLITE_DB_PATH ?? "swiggy-agent.db";

export const db = new Database(dbPath);

db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");
// Additive migrations preserve the original preferences/chats/reviews tables.
db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied INTEGER NOT NULL)");
const migrations = [
  `CREATE TABLE IF NOT EXISTS checkout_attempts (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, mode TEXT NOT NULL, review TEXT NOT NULL,
    version INTEGER NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL,
    payload TEXT NOT NULL, updated INTEGER NOT NULL, UNIQUE(review,version), UNIQUE(owner,request_id));
   CREATE INDEX IF NOT EXISTS attempts_pending ON checkout_attempts(mode,state);
   CREATE INDEX IF NOT EXISTS attempts_owner ON checkout_attempts(owner,updated);
   CREATE TABLE IF NOT EXISTS checkout_approvals (
    token TEXT PRIMARY KEY, owner TEXT NOT NULL, review TEXT NOT NULL, version INTEGER NOT NULL,
    expires INTEGER NOT NULL, payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS checkout_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt TEXT NOT NULL REFERENCES checkout_attempts(id),
    state TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS browser_scopes (
    browser TEXT NOT NULL, mode TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(browser,mode));`,
  `CREATE TABLE IF NOT EXISTS food_outcomes (
    attempt TEXT PRIMARY KEY REFERENCES checkout_attempts(id), owner TEXT NOT NULL,
    restaurant TEXT NOT NULL, items TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS outcomes_owner ON food_outcomes(owner,created);
   CREATE TABLE IF NOT EXISTS chat_requests (
    owner TEXT NOT NULL, message_id TEXT NOT NULL, chat TEXT NOT NULL, PRIMARY KEY(owner,message_id));`
  ,`CREATE TABLE IF NOT EXISTS browser_modes(browser TEXT PRIMARY KEY, mode TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scope_history(browser TEXT NOT NULL, scope TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(browser,scope));
    INSERT OR IGNORE INTO scope_history SELECT browser,scope,mode FROM browser_scopes;`
  ,`CREATE TABLE IF NOT EXISTS memory_sources(owner TEXT NOT NULL, chat TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(owner,chat,field));
    CREATE UNIQUE INDEX IF NOT EXISTS provider_order_unique ON checkout_attempts(mode,owner,json_extract(payload,'$.orderId')) WHERE json_extract(payload,'$.orderId') IS NOT NULL;`
];
for (const [index, sql] of migrations.entries()) db.transaction(() => {
  if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(index+1)) {
    db.exec(sql);
    db.prepare("INSERT INTO schema_migrations VALUES (?,?)").run(index+1,Date.now());
  }
})();

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget INTEGER,
      favoriteCuisine TEXT,
      favoriteDessert TEXT,
      dislikes TEXT,
      swiggyOne INTEGER,
      defaultAddress TEXT,
      lastUpdated TEXT
    )
  `);
}
