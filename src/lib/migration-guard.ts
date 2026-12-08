/**
 * Migration safety guard (expand / contract rule).
 *
 * During a zero-downtime update the previous version keeps running for a few seconds against the
 * migrated schema. A migration must therefore never remove or rename something the previous
 * version still uses. Destructive statements are only allowed in a migration explicitly marked
 * as a contract step, which must ship in a release AFTER the code stopped using the object:
 *
 *   -- appharbor:contract <why it is safe, e.g. "column x unused since 0007">
 */
export interface MigrationIssue {
  file: string;
  line: number;
  statement: string;
  reason: string;
}

const RULES: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\bDROP\s+(TABLE|VIEW|MATERIALIZED\s+VIEW|SCHEMA|TYPE|FUNCTION|SEQUENCE)\b/i,
    reason: 'drops an object',
  },
  { re: /\bDROP\s+COLUMN\b/i, reason: 'drops a column' },
  { re: /\bRENAME\b/i, reason: 'renames an object or column' },
  { re: /\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i, reason: 'changes a column type' },
  { re: /\bALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL\b/i, reason: 'makes a column NOT NULL' },
  { re: /\bTRUNCATE\b/i, reason: 'truncates a table' },
  { re: /\bDELETE\s+FROM\b/i, reason: 'deletes rows' },
  { re: /\bDROP\s+CONSTRAINT\b/i, reason: 'drops a constraint' },
  {
    re: /\bADD\s+COLUMN\b(?![^;]*\bDEFAULT\b)(?=[^;]*\bNOT\s+NULL\b)/i,
    reason: 'adds a NOT NULL column without a DEFAULT (breaks inserts from the previous version)',
  },
];

const CONTRACT_MARKER = /^\s*--\s*appharbor:contract\s+\S+/im;

/** Remove comments and string literals so rules only see SQL. */
function stripSql(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/'(?:[^']|'')*'/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function checkMigration(file: string, sql: string): MigrationIssue[] {
  if (CONTRACT_MARKER.test(sql)) return [];
  const clean = stripSql(sql);
  const issues: MigrationIssue[] = [];
  let offset = 0;
  for (const stmt of clean.split(';')) {
    const trimmed = stmt.trim();
    if (trimmed) {
      for (const rule of RULES) {
        if (rule.re.test(trimmed)) {
          const before = clean.slice(0, offset + stmt.indexOf(trimmed));
          issues.push({
            file,
            line: before.split('\n').length,
            statement: trimmed.replace(/\s+/g, ' ').slice(0, 120),
            reason: rule.reason,
          });
        }
      }
    }
    offset += stmt.length + 1;
  }
  return issues;
}
