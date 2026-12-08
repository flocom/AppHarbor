import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkMigration } from '../../src/lib/migration-guard.js';

describe('migration guard', () => {
  it('accepts expand-only changes', () => {
    const sql = `CREATE TABLE t (id int);
      ALTER TABLE t ADD COLUMN a text;
      ALTER TABLE t ADD COLUMN b int NOT NULL DEFAULT 0;
      CREATE INDEX t_a ON t (a);
      -- DROP TABLE old; (comment, ignored)
      INSERT INTO t VALUES (1) ; SELECT 'DROP COLUMN x';`;
    expect(checkMigration('x.sql', sql)).toEqual([]);
  });

  it.each([
    ['DROP TABLE users;', 'drops an object'],
    ['ALTER TABLE t DROP COLUMN a;', 'drops a column'],
    ['ALTER TABLE t RENAME COLUMN a TO b;', 'renames an object or column'],
    ['ALTER TABLE t ALTER COLUMN a TYPE bigint;', 'changes a column type'],
    ['ALTER TABLE t ALTER COLUMN a SET NOT NULL;', 'makes a column NOT NULL'],
    ['ALTER TABLE t ADD COLUMN c text NOT NULL;', 'adds a NOT NULL column without a DEFAULT'],
    ['TRUNCATE t;', 'truncates a table'],
  ])('rejects %s', (sql, reason) => {
    const issues = checkMigration('x.sql', `CREATE TABLE ok (id int);\n${sql}`);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.reason).toContain(reason);
    expect(issues[0]!.line).toBe(2);
  });

  it('allows destructive statements in an explicitly marked contract migration', () => {
    const sql = '-- appharbor:contract column a unused since 0007\nALTER TABLE t DROP COLUMN a;';
    expect(checkMigration('x.sql', sql)).toEqual([]);
  });

  it('every shipped migration passes', () => {
    for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql'))) {
      expect(checkMigration(f, readFileSync(`migrations/${f}`, 'utf8')), f).toEqual([]);
    }
  });
});
