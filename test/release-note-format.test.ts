import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  formatGeneratedReleaseNotes,
  parseReleaseNoteChanges,
  renderReleaseNotePresentation,
} from '../scripts/release-note-format';
import { validateBilingualNotes } from '../scripts/generate-release-notes';

const repo = 'https://github.com/yunfeizhu/mcp-mail-server';
const draftCommit = `${repo}/commit/8ae80f105edff3ad9c57901f2b02a7a069ce36a1`;
const fixCommit = `${repo}/commit/9ed5f83945f99cae07c0358357394483a156bb79`;
const source = `### Features\n\n- add create_draft tool for saving IMAP drafts ([8ae80f1](${draftCommit}))\n\n### Bug Fixes\n\n- preserve Unicode bodies and detect special-use mailboxes ([9ed5f83](${fixCommit}))`;
// A factual fixture based on merged #30/#32, not a call to a provider or an edit to the published release.
const response = {
  changes: [
    {
      id: 'change-1',
      english: {
        title: 'Email drafts',
        description:
          '`create_draft` saves a composed message to the IMAP Drafts folder for review before sending, without an SMTP connection. It supports attachments, reply headers and an explicit `mailbox` override.',
      },
      chinese: {
        title: '邮件草稿',
        description:
          '`create_draft` 可将撰写的邮件保存到 IMAP 草稿箱，供发送前审核，无需建立 SMTP 连接。支持附件、回复头及通过 `mailbox` 显式指定目录。',
      },
    },
    {
      id: 'change-2',
      english: {
        title: 'Draft text and mailbox discovery',
        description:
          'HTML-only drafts and reply quotes retain text after Unicode characters such as `İ`. Drafts and Sent discovery prefers server-advertised special-use folders, including localized names, and falls back to plain `LIST` when the extension is unsupported.',
      },
      chinese: {
        title: '草稿正文与目录识别',
        description:
          '修复纯 HTML 草稿和回复引用在 `İ` 等 Unicode 字符后丢失文本的问题。草稿与已发送目录优先采用服务器声明的特殊用途目录，支持本地化目录名；服务器不支持扩展时回退到普通 `LIST`。',
      },
    },
  ],
};

const changelog = (body: string, url = `${repo}/compare/v2.1.3...v2.2.0`) =>
  `# Changelog\n\n## [2.2.0](${url}) (2026-12-10)\n\n${body}\n\n## [2.1.3] - 2026-11-13\n\n- Old release\n`;

test('fresh notes explain user behavior and preserve every source category, item and citation', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  assert.deepEqual(validateBilingualNotes(source, notes), notes);
  assert.match(notes.english, /\*\*Email drafts:\*\* `create_draft` saves/);
  assert.match(notes.english, /without an SMTP connection/);
  assert.match(notes.chinese, /无需建立 SMTP 连接/);
  assert.match(notes.english, /such as `İ`/);
  assert.match(notes.chinese, /回退到普通 `LIST`/);
  assert.equal(notes.english.match(/^- /gm)?.length, 2);
  assert.equal(notes.chinese.match(/^- /gm)?.length, 2);
  assert.ok(notes.english.indexOf(draftCommit) < notes.english.indexOf(fixCommit));
  assert.doesNotMatch(notes.english, /- add create_draft|- preserve Unicode/);
});

test('source IDs retain multiline input, duplicate descriptions and CRLF without dropping a change', () => {
  const changes = parseReleaseNoteChanges('- same\r\n  detail\r\n\r\n- same\r\n');
  assert.deepEqual(
    changes.map(({ id, source }) => ({ id, source })),
    [
      { id: 'change-1', source: 'same\n  detail' },
      { id: 'change-2', source: 'same' },
    ],
  );
  assert.throws(() => parseReleaseNoteChanges('### Features'), /source changes/);
});

test('missing, duplicate, reordered and untranslated structured entries are rejected', () => {
  for (const changes of [
    [],
    [response.changes[0]],
    [response.changes[1], response.changes[0]],
    [response.changes[0], response.changes[0]],
    [{ ...response.changes[0], chinese: undefined }, response.changes[1]],
    [
      { ...response.changes[0], english: { title: 'Drafts', description: 'Drafts.' } },
      response.changes[1],
    ],
    [
      { ...response.changes[0], english: { title: 'Drafts', description: '' } },
      response.changes[1],
    ],
  ])
    assert.throws(() => formatGeneratedReleaseNotes(source, { changes }));
  const untranslated = structuredClone(response);
  untranslated.changes[0].chinese = untranslated.changes[0].english;
  assert.throws(
    () => validateBilingualNotes(source, formatGeneratedReleaseNotes(source, untranslated)),
    /untranslated/,
  );
});

test('model prose cannot add links, paragraphs, HTML or formatting that escapes the entry', () => {
  for (const description of [
    'Read [docs](https://example.com).',
    'https://example.com',
    'Text\n- New item',
    '<details>hidden</details>',
    '```code```',
  ]) {
    const invalid = structuredClone(response);
    invalid.changes[0].english.description = description;
    assert.throws(() => formatGeneratedReleaseNotes(source, invalid));
  }
  const invalidTitle = structuredClone(response);
  invalidTitle.changes[0].english.title = '**bold**';
  assert.throws(() => formatGeneratedReleaseNotes(source, invalidTitle));
});

test('unknown categories retain their English heading and a Chinese fallback without losing entries', () => {
  const notes = formatGeneratedReleaseNotes(source.replace('Features', 'Build System'), response);
  assert.match(notes.english, /^### Build System/);
  assert.match(notes.chinese, /^### 其他变更/);
  assert.deepEqual(validateBilingualNotes(source, notes), notes);
});

test('Release presentation uses English first, collapsed Chinese, verified PR links and a full comparison', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const context = [
    { number: 30, title: 'Drafts', body: '', references: [draftCommit] },
    { number: 32, title: 'Fixes', body: '', references: [fixCommit] },
  ];
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(notes.english),
    notes.chinese,
    context,
  );
  assert.ok(rendered.startsWith('### Features\n\n- **Email drafts:**'));
  assert.match(rendered, /<details>\n<summary>简体中文<\/summary>\n\n### 新功能/);
  assert.doesNotMatch(rendered, /### English|### 简体中文|<details open>/);
  assert.equal(rendered.match(/<details>/g)?.length, 1);
  assert.equal(rendered.match(/<\/details>/g)?.length, 1);
  assert.equal(rendered.split(`[#30](${repo}/pull/30)`).length - 1, 2);
  assert.equal(rendered.split(draftCommit).length - 1, 2);
  assert.ok(
    rendered.endsWith(`**Full Changelog**: [v2.1.3...v2.2.0](${repo}/compare/v2.1.3...v2.2.0)`),
  );
});

test('presentation never duplicates existing PR links or uses invalid comparison ranges', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const existing = notes.english.replace('([8ae80f1]', `([#30](${repo}/pull/30), [8ae80f1]`);
  const context = [{ number: 30, title: '', body: '', references: [draftCommit] }];
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(existing),
    notes.chinese,
    context,
  );
  assert.equal(rendered.split(`${repo}/pull/30`).length - 1, 2);
  for (const url of [
    'https://example.com/compare/v2.1.3...v2.2.0',
    `${repo}/compare/v2.1.3...v3.0.0`,
    `${repo}/compare/v2.1.3...v2.2.0?secret=value`,
  ]) {
    assert.doesNotMatch(
      renderReleaseNotePresentation('2.2.0', changelog(notes.english, url), notes.chinese),
      /Full Changelog/,
    );
  }
});

test('the reviewable Markdown preview is the exact production presentation for the factual fixture', async () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const rendered = renderReleaseNotePresentation('2.2.0', changelog(notes.english), notes.chinese, [
    { number: 30, title: 'Drafts', body: '', references: [draftCommit] },
    { number: 32, title: 'Fixes', body: '', references: [fixCommit] },
  ]);
  const preview = await readFile(
    new URL('../.github/RELEASE_NOTES_EXAMPLE.md', import.meta.url),
    'utf8',
  );
  assert.equal(preview.slice(preview.indexOf('### Features\n')).trim(), rendered);
});
