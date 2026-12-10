import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  formatGeneratedReleaseNotes,
  parseReleaseNoteChanges,
  releaseNoteSourceOrder,
  renderReleaseNotePresentation,
} from '../scripts/release-note-format';
import { resolveReleaseNotes, validateBilingualNotes } from '../scripts/generate-release-notes';
import {
  source,
  response,
  context,
  changelog,
  draftCommit,
  fixCommit,
} from './fixtures/release-note-style';

const repo = 'https://github.com/yunfeizhu/mcp-mail-server';

test('atomic tool-prefixed notes split independent fixes while preserving every source citation', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  assert.deepEqual(validateBilingualNotes(source, notes), notes);
  assert.match(notes.english, /^### 🚀 Features/);
  assert.match(notes.chinese, /^### 🚀 新功能/);
  assert.match(notes.english, /- `create_draft`: Add support/);
  assert.match(notes.chinese, /- `HTML`: 修复纯 HTML/);
  assert.match(notes.english, /- `IMAP`: Prefer server-advertised/);
  assert.match(notes.english, /### 🐞 Bug Fixes/);
  assert.doesNotMatch(notes.english, /\n\n- `IMAP`:/);
  assert.equal(notes.english.match(/^- /gm)?.length, 3);
  assert.equal(notes.chinese.match(/^- /gm)?.length, 3);
  assert.deepEqual(releaseNoteSourceOrder(source, notes.english), [0, 1, 1]);
  assert.doesNotMatch(notes.english, /\*\*|Email drafts:|- add create_draft/);
});

test('source IDs retain multiline input, duplicate descriptions and CRLF', () => {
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

test('missing, duplicated and reordered source groups or atomic items cannot become release notes', () => {
  for (const changes of [
    [],
    [response.changes[0]],
    [response.changes[1], response.changes[0]],
    [response.changes[0], response.changes[0]],
    [{ ...response.changes[0], items: [] }, response.changes[1]],
    [
      { ...response.changes[0], items: Array(11).fill(response.changes[0].items[0]) },
      response.changes[1],
    ],
    [
      {
        ...response.changes[0],
        items: [response.changes[0].items[0], response.changes[0].items[0]],
      },
      response.changes[1],
    ],
    [
      { ...response.changes[0], items: [{ ...response.changes[0].items[0], chinese: '' }] },
      response.changes[1],
    ],
  ])
    assert.throws(() => formatGeneratedReleaseNotes(source, { changes }));
});

test('model prose cannot inject URLs, paragraphs, HTML, bold labels or unsafe area identifiers', () => {
  for (const english of [
    'Read [docs](https://example.com).',
    'https://example.com',
    'Text\n- New item',
    '<details>hidden</details>',
    '```code```',
    '**Label:** long paragraph',
    'Thanks @invented-author for the fix.',
  ]) {
    const invalid = structuredClone(response);
    invalid.changes[0].items[0].english = english;
    assert.throws(() => formatGeneratedReleaseNotes(source, invalid));
  }
  const invalid = structuredClone(response);
  invalid.changes[0].items[0].area = 'HTML` [bad]';
  assert.throws(() => formatGeneratedReleaseNotes(source, invalid));
});

test('untranslated, omitted, cross-source and misaligned atomic entries are rejected in either language', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const drop = (body: string, area: string) =>
    body
      .split('\n')
      .filter(line => !line.startsWith('- `' + area + '`:'))
      .join('\n');
  for (const value of [
    { ...notes, chinese: notes.english },
    { ...notes, chinese: drop(notes.chinese, 'HTML') },
    { ...notes, english: drop(notes.english, 'create_draft') },
    { ...notes, english: notes.english.replace(fixCommit, draftCommit) },
    { ...notes, chinese: notes.chinese.replace('- `HTML`:', '- `IMAP`:') },
  ])
    assert.throws(() => validateBilingualNotes(source, value));
});

test('unlinked and ambiguous sources keep exact item counts instead of permitting unverifiable expansion', () => {
  assert.throws(() => releaseNoteSourceOrder('- Plain change', '- One\n- Two'), /cannot be split/);
  const duplicate = `- First ([fix](${fixCommit}))\n- Second ([fix](${fixCommit}))`;
  assert.deepEqual(releaseNoteSourceOrder(duplicate, duplicate), [0, 1]);
  assert.throws(
    () => releaseNoteSourceOrder(duplicate, duplicate + `\n- Extra ([fix](${fixCommit}))`),
    /cannot be split/,
  );
});

test('expanded drafts reuse old cache and fingerprints for both raw and synchronized changelogs', async () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog(source),
    undefined,
    undefined,
    async () => notes,
  );
  for (const input of [changelog(source), first.changelog]) {
    const reused = await resolveReleaseNotes(
      '2.2.0',
      input,
      first.chinese,
      first.cache,
      async () => {
        throw new Error('Must reuse');
      },
    );
    assert.equal(reused.changelog, first.changelog);
    assert.equal(reused.chinese, first.chinese);
    assert.equal(reused.cache, first.cache);
  }
});

test('older free-form cached translations remain valid without new mandatory area prefixes', () => {
  const english = `### Features\n\n- \`create_draft\`: Save messages to the Drafts mailbox. ([8ae80f1](${draftCommit}))`;
  const chinese = `### 新功能\n\n- 将邮件保存到草稿目录。 ([8ae80f1](${draftCommit}))`;
  assert.deepEqual(validateBilingualNotes(english, { english, chinese }), { english, chinese });
});

test('unknown categories retain their name without losing or merging independent points', () => {
  const notes = formatGeneratedReleaseNotes(source.replace('Features', 'Build System'), response);
  assert.match(notes.english, /^### 🔧 Build System/);
  assert.match(notes.chinese, /^### 🔧 其他变更/);
  assert.deepEqual(validateBilingualNotes(source, notes), notes);
});

test('presentation matches TDesign: Chinese first, divider, English, PR references and verified authors', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(notes.english),
    notes.chinese,
    context,
  );
  assert.ok(rendered.startsWith('### 🚀 新功能\n\n- `create_draft`:'));
  assert.match(rendered, /\n\n---\n\n### 🚀 Features/);
  assert.doesNotMatch(rendered, /<details|<summary|### English|### 简体中文|Full Changelog|\*\*/);
  assert.equal(rendered.split(`[@mcgeezy](https://github.com/mcgeezy)`).length - 1, 2);
  assert.equal(rendered.split(`${repo}/pull/30`).length - 1, 2);
  assert.equal(rendered.split(`${repo}/pull/32`).length - 1, 4);
  assert.doesNotMatch(rendered, /\/commit\//);
});

test('missing PR associations retain commit fallback; invalid or bot author names never become profile links', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  for (const author of [
    'github-actions[bot]',
    'bad/name',
    'bad](https://evil.example)',
    '-invalid',
  ]) {
    const rendered = renderReleaseNotePresentation(
      '2.2.0',
      changelog(notes.english),
      notes.chinese,
      [{ ...context[0], author }],
    );
    assert.ok(rendered.includes(`${repo}/pull/30`));
    assert.ok(rendered.includes(fixCommit));
    assert.doesNotMatch(rendered, /\[@|evil\.example/);
  }
});

test('existing PR citations are deduplicated and maintainer links remain intact', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const existing = notes.english.replace('([8ae80f1]', `([#30](${repo}/pull/30), [8ae80f1]`);
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(existing),
    notes.chinese,
    context,
  );
  assert.equal(rendered.split(`${repo}/pull/30`).length - 1, 2);
  const annotated = notes.chinese.replace(
    `[8ae80f1](${draftCommit})`,
    `[8ae80f1](${draftCommit}), [Details](https://example.com/details)`,
  );
  assert.match(
    renderReleaseNotePresentation('2.2.0', changelog(notes.english), annotated, context),
    /\[Details\]\(https:\/\/example.com\/details\)/,
  );
});

test('existing inline author and PR links are not repeated beside trailing commit citations', () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const inline = notes.english.replace(
    ` ([8ae80f1](${draftCommit}))`,
    ` [@mcgeezy](https://github.com/mcgeezy) [#30](${repo}/pull/30) ([8ae80f1](${draftCommit}))`,
  );
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(inline),
    notes.chinese,
    context,
  );
  assert.equal(rendered.split('https://github.com/mcgeezy)').length - 1, 2);
  assert.equal(rendered.split(`${repo}/pull/30`).length - 1, 2);
  assert.doesNotMatch(rendered, /\(\)/);
});

test('the reviewable preview is the production rendering of the factual fixture', async () => {
  const notes = formatGeneratedReleaseNotes(source, response);
  const rendered = renderReleaseNotePresentation(
    '2.2.0',
    changelog(notes.english),
    notes.chinese,
    context,
  );
  const preview = await readFile(
    new URL('../.github/RELEASE_NOTES_EXAMPLE.md', import.meta.url),
    'utf8',
  );
  assert.equal(preview.slice(preview.indexOf('### 🚀 新功能\n')).trim(), rendered);
});
