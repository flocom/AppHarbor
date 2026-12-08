/**
 * .dockerignore support for build contexts sent through the Engine API (the daemon does not apply
 * .dockerignore to an uploaded tar; the docker CLI normally does it client side).
 * Supports comments, negation (!), *, ?, ** and leading "/". The last matching rule wins, like
 * the Docker CLI. .git is always excluded.
 */

interface Rule {
  re: RegExp;
  negate: boolean;
}

function globToRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // "**/" matches zero or more directories; a trailing "**" matches everything.
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?:/.*)?$`);
}

export function parseDockerignore(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1).trim();
    }
    line = line.replace(/^\/+/, '').replace(/\/+$/, '').replace(/^\.\//, '');
    if (!line || line === '.') continue;
    rules.push({ re: globToRegex(line), negate });
  }
  return rules;
}

/** Returns an exclude predicate for tarDirectory. Never excludes the Dockerfile to build. */
export function dockerignoreFilter(text: string | null, keep: string[] = []): (rel: string) => boolean {
  const rules = text ? parseDockerignore(text) : [];
  const keepSet = new Set(keep);
  return (rel: string) => {
    if (keepSet.has(rel)) return false;
    if (rel === '.git' || rel.startsWith('.git/')) return true;
    let excluded = false;
    for (const r of rules) if (r.re.test(rel)) excluded = !r.negate;
    return excluded;
  };
}
