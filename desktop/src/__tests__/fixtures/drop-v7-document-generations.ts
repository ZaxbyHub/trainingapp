type SqlExec = { exec(sql: string): unknown };

/**
 * A fixture lowered from a current live store must remove the v7-only objects
 * as well as its schema-version stamp. That keeps the synthetic database's
 * actual shape consistent with the historical version under test.
 */
export function dropV7DocumentGenerations(db: SqlExec): void {
  db.exec(`
    DROP TRIGGER IF EXISTS document_generations_acquire_user;
    DROP TRIGGER IF EXISTS document_generations_release_user;
    DROP TRIGGER IF EXISTS document_generations_add;
    DROP TRIGGER IF EXISTS document_generations_remove;
    DROP TABLE IF EXISTS document_generations;
  `);
}
