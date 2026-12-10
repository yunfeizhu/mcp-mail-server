import assert from 'node:assert/strict';
import { englishRelease } from './release-notes';

const repositoryUrl = 'https://github.com/yunfeizhu/mcp-mail-server';

export interface ReleaseNoteChange {
  id: string;
  heading: string;
  source: string;
  references: string[];
}

export interface ReleaseNoteContext {
  number: number;
  title: string;
  body: string;
  references: string[];
  author?: string;
}

/** Assign stable input-order IDs so prose cannot silently move between source changes. */
export function parseReleaseNoteChanges(source: string): ReleaseNoteChange[] {
  const changes: ReleaseNoteChange[] = [];
  let heading = 'Changes';
  let current: ReleaseNoteChange | undefined;
  for (const line of source.replace(/\r\n/g, '\n').split('\n')) {
    const category = /^### (.+)$/.exec(line);
    if (category) {
      heading = category[1];
      current = undefined;
    } else if (/^[-*] /.test(line)) {
      current = {
        id: `change-${changes.length + 1}`,
        heading,
        source: line.slice(2),
        references: [],
      };
      changes.push(current);
    } else if (current) {
      current.source += '\n' + line;
    }
  }
  assert.ok(changes.length, 'Release notes must contain source changes');
  for (const change of changes) {
    change.source = change.source.trim();
    change.references = [...new Set(change.source.match(/\[[^\]\n]+\]\([^)\n]+\)/g) ?? [])];
  }
  return changes;
}

const categories: Record<string, [string, string, string]> = {
  Features: ['🚀', 'Features', '新功能'],
  Added: ['🚀', 'Features', '新功能'],
  'Bug Fixes': ['🐞', 'Bug Fixes', '问题修复'],
  Fixed: ['🐞', 'Bug Fixes', '问题修复'],
  'Performance Improvements': ['⚡️', 'Performance', '性能优化'],
  Performance: ['⚡️', 'Performance', '性能优化'],
  'BREAKING CHANGES': ['⚠️', 'Breaking Changes', '不兼容变更'],
  'Breaking Changes': ['⚠️', 'Breaking Changes', '不兼容变更'],
  Changed: ['🔧', 'Changes', '变更'],
  Deprecated: ['⚠️', 'Deprecated', '弃用'],
  Removed: ['🗑️', 'Removed', '移除'],
  Security: ['🔒', 'Security', '安全'],
  Documentation: ['📝', 'Documentation', '文档'],
  Changes: ['🔧', 'Changes', '其他变更'],
};

function referenceKey(change: ReleaseNoteChange): string {
  return JSON.stringify(
    [...new Set(change.references.map(reference => /\]\(([^)]+)\)/.exec(reference)![1]))].sort(),
  );
}

/** Allow atomic splits only when citations identify each source unambiguously; retain source order and coverage. */
export function releaseNoteSourceOrder(source: string, body: string): number[] {
  const originals = parseReleaseNoteChanges(source);
  const items = parseReleaseNoteChanges(body);
  const keys = originals.map(referenceKey);
  const unique =
    originals.every(change => change.references.length > 0) && new Set(keys).size === keys.length;
  if (!unique) {
    assert.equal(items.length, originals.length, 'Unlinked or ambiguous sources cannot be split');
    return items.map((item, index) => {
      assert.ok(referenceKey(item) === keys[index], 'Generated citations must retain source order');
      return index;
    });
  }
  const counts = new Map<number, number>();
  let previous = -1;
  const order = items.map(item => {
    const index = keys.indexOf(referenceKey(item));
    assert.ok(
      index >= 0 && (index === previous || index === previous + 1),
      'Generated notes must retain every source in order',
    );
    const count = (counts.get(index) ?? 0) + 1;
    assert.ok(count <= 10, 'Too many items for one source change');
    counts.set(index, count);
    previous = index;
    return index;
  });
  assert.equal(previous, originals.length - 1, 'Generated notes must retain every source change');
  return order;
}

function prose(value: unknown): string {
  assert.ok(typeof value === 'string' && value.trim(), 'Each item needs concrete change prose');
  const text = value.trim();
  assert.ok(text.length <= 1500, 'Generated change prose is too large');
  assert.doesNotMatch(
    text,
    /[\r\n]|`{3,}|~{3,}|\]\(|https?:\/\//i,
    'Change prose must be a paragraph without links',
  );
  assert.doesNotMatch(
    text.replace(/`[^`]*`/g, ''),
    /<[^>]*>/,
    'Change prose cannot contain raw HTML',
  );
  assert.doesNotMatch(
    text.replace(/`[^`]*`/g, ''),
    /(^|[\s(])@[A-Za-z0-9-]+\b/,
    'Contributor mentions must come from GitHub metadata',
  );
  assert.doesNotMatch(text, /\*\*/, 'Change prose cannot contain bold labels');
  return text;
}

/** Render atomic, concise tool-prefixed entries; code controls categories, source order and citations. */
export function formatGeneratedReleaseNotes(
  source: string,
  value: unknown,
): { english: string; chinese: string } {
  assert.ok(value && typeof value === 'object', 'Model must return a changes object');
  const entries = (value as { changes?: unknown }).changes;
  const changes = parseReleaseNoteChanges(source);
  assert.ok(
    Array.isArray(entries) && entries.length === changes.length,
    'Model must explain every source change',
  );
  const bodies = { english: '', chinese: '' };
  const previous = { english: '', chinese: '' };
  for (const [index, change] of changes.entries()) {
    const entry = entries[index] as Record<string, unknown> | null;
    assert.ok(
      entry && entry.id === change.id,
      'Generated changes must retain source IDs and order',
    );
    assert.ok(
      Array.isArray(entry.items) && entry.items.length > 0 && entry.items.length <= 10,
      'Each source change needs one to ten atomic items',
    );
    const key = change.heading.replace(/^[^\p{L}\p{N}]+/u, '');
    const [icon, englishHeading, chineseHeading] = categories[key] ?? ['🔧', key, '其他变更'];
    const seen = new Set<string>();
    for (const raw of entry.items) {
      assert.ok(raw && typeof raw === 'object', 'Invalid atomic change item');
      const item = raw as { area?: unknown; english?: unknown; chinese?: unknown };
      assert.ok(
        typeof item.area === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(item.area),
        'Item area must be a tool, protocol or module identifier',
      );
      const descriptions = { english: prose(item.english), chinese: prose(item.chinese) };
      const identity = JSON.stringify([item.area, descriptions.english, descriptions.chinese]);
      assert.ok(!seen.has(identity), 'Duplicate atomic change item');
      seen.add(identity);
      for (const language of ['english', 'chinese'] as const) {
        const description = descriptions[language];
        const heading = `${icon} ${language === 'english' ? englishHeading : chineseHeading}`;
        const newSection = heading !== previous[language];
        if (newSection) {
          bodies[language] += `\n\n### ${heading}`;
          previous[language] = heading;
        }
        const references = change.references.length ? ` (${change.references.join(', ')})` : '';
        bodies[language] +=
          `${newSection ? '\n\n' : '\n'}- \`${item.area}\`: ${description}${references}`;
      }
    }
  }
  const englishOrder = releaseNoteSourceOrder(source, bodies.english);
  assert.deepEqual(
    releaseNoteSourceOrder(source, bodies.chinese),
    englishOrder,
    'Both languages must cover the same atomic changes',
  );
  return { english: bodies.english.trim(), chinese: bodies.chinese.trim() };
}

/** Prefer verified PR citations and real author profiles; retain commit fallback and maintainer links. */
function withPullRequestLinks(body: string, context: readonly ReleaseNoteContext[]): string {
  return body
    .split('\n')
    .map(line => {
      const start = line.lastIndexOf(' (');
      if (start < 0 || !line.endsWith(')')) return line;
      const tail = line.slice(start + 2, -1);
      const references = tail.match(/\[[^\]\n]+\]\([^)\n]+\)/g) ?? [];
      if (!references.length || references.join(', ') !== tail) return line;
      const urls = references.map(reference => /\]\(([^)]+)\)/.exec(reference)![1]);
      const prs = context
        .filter(
          pr =>
            Number.isSafeInteger(pr.number) &&
            pr.number > 0 &&
            pr.references.some(url => urls.includes(url)),
        )
        .sort((a, b) => a.number - b.number);
      if (!prs.length) return line;
      const prefix = line.slice(0, start);
      const existing = new Set([...prefix.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]));
      const citations = new Set(
        prs
          .filter(pr => !existing.has(`${repositoryUrl}/pull/${pr.number}`))
          .map(pr => `[#${pr.number}](${repositoryUrl}/pull/${pr.number})`),
      );
      for (const [index, reference] of references.entries()) {
        const url = urls[index];
        const mappedCommit =
          url.startsWith(`${repositoryUrl}/commit/`) && prs.some(pr => pr.references.includes(url));
        const mappedPR = prs.some(pr => url === `${repositoryUrl}/pull/${pr.number}`);
        if (!mappedCommit && !mappedPR) citations.add(reference);
      }
      const authors = [
        ...new Set(
          prs
            .map(pr => pr.author)
            .filter(
              (author): author is string =>
                typeof author === 'string' &&
                /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(author),
            ),
        ),
      ];
      const credits = authors
        .filter(author => !existing.has(`https://github.com/${author}`))
        .map(author => `[@${author}](https://github.com/${author})`)
        .join(' ');
      return `${prefix}${credits ? ` ${credits}` : ''}${citations.size ? ` (${[...citations].join(', ')})` : ''}`;
    })
    .join('\n');
}

/** Follow the visible bilingual list layout: Chinese, a divider, then English. */
export function renderReleaseNotePresentation(
  version: string,
  changelog: string,
  chinese: string,
  context: readonly ReleaseNoteContext[] = [],
): string {
  const release = englishRelease(version, changelog);
  const english = withPullRequestLinks(release.body, context);
  const translated = withPullRequestLinks(chinese, context);
  return `${translated}\n\n---\n\n${english}`;
}
