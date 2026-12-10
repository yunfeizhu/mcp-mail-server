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

const chineseHeadings: Record<string, string> = {
  Features: '新功能',
  Added: '新增',
  'Bug Fixes': '修复',
  Fixed: '修复',
  'Performance Improvements': '性能优化',
  Performance: '性能优化',
  'BREAKING CHANGES': '不兼容变更',
  '⚠ BREAKING CHANGES': '不兼容变更',
  'Breaking Changes': '不兼容变更',
  Changed: '变更',
  Deprecated: '弃用',
  Removed: '移除',
  Security: '安全',
  Documentation: '文档',
  Changes: '其他变更',
};

function prose(value: unknown, title: boolean): string {
  assert.ok(typeof value === 'string' && value.trim(), 'Each change needs a title and description');
  const text = value.trim();
  assert.ok(text.length <= (title ? 160 : 3000), 'Generated change prose is too large');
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
  if (title) assert.doesNotMatch(text, /\*\*/, 'Change titles cannot contain bold delimiters');
  return text;
}

/** Keep categories, source order and citations in code; the model supplies only the explanation. */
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
    for (const language of ['english', 'chinese'] as const) {
      const localized = entry[language] as { title?: unknown; description?: unknown } | undefined;
      assert.ok(localized && typeof localized === 'object', 'Each change needs both languages');
      const title = prose(localized.title, true);
      const description = prose(localized.description, false);
      const normalize = (text: string) => text.toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
      assert.ok(
        normalize(title) !== normalize(description),
        'Change descriptions must explain more than the title',
      );
      const heading =
        language === 'english' ? change.heading : (chineseHeadings[change.heading] ?? '其他变更');
      if (heading !== previous[language]) {
        bodies[language] += `\n\n### ${heading}`;
        previous[language] = heading;
      }
      const references = change.references.length ? ` (${change.references.join(', ')})` : '';
      const colon = language === 'chinese' ? '：' : ':';
      bodies[language] +=
        `\n\n- **${title.replace(/[:：]$/, '')}${colon}** ${description}${references}`;
    }
  }
  return { english: bodies.english.trim(), chinese: bodies.chinese.trim() };
}

/** Add only verified PR associations, retaining the original commit citation and maintainer links. */
function withPullRequestLinks(body: string, context: readonly ReleaseNoteContext[]): string {
  return body
    .split('\n')
    .map(line => {
      const existing = new Set([...line.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]));
      return line.replace(/\[[^\]\n]+\]\(([^)\n]+)\)/g, (citation, url: string) => {
        const additions: string[] = [];
        for (const pr of context) {
          if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || !pr.references.includes(url))
            continue;
          const target = `${repositoryUrl}/pull/${pr.number}`;
          if (existing.has(target)) continue;
          existing.add(target);
          additions.push(`[#${pr.number}](${target})`);
        }
        return [...additions, citation].join(', ');
      });
    })
    .join('\n');
}

/** Render English first, a collapsible translation, and a source-derived comparison link. */
export function renderReleaseNotePresentation(
  version: string,
  changelog: string,
  chinese: string,
  context: readonly ReleaseNoteContext[] = [],
): string {
  const release = englishRelease(version, changelog);
  const english = withPullRequestLinks(release.body, context);
  const translated = withPullRequestLinks(chinese, context);
  const heading = changelog.match(/^## .+$/m)![0];
  const url = /^## \[[^\]]+\]\(([^)]+)\)/.exec(heading)?.[1];
  const range = url?.startsWith(`${repositoryUrl}/compare/`)
    ? url.slice(`${repositoryUrl}/compare/`.length)
    : undefined;
  const validRange =
    range && /^v\d+\.\d+\.\d+\.\.\.v\d+\.\d+\.\d+$/.test(range) && range.endsWith(`...v${version}`);
  return `${english}\n\n<details>\n<summary>简体中文</summary>\n\n${translated}\n\n</details>${validRange ? `\n\n**Full Changelog**: [${range}](${url})` : ''}`;
}
