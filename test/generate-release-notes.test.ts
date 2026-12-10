import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bilingualNotesPath,
  createNotesGenerator,
  resolveReleaseNotes,
  validateBilingualNotes,
} from '../scripts/generate-release-notes';
import {
  createChineseReleaseNotes,
  readChineseReleaseNotes,
  englishRelease,
} from '../scripts/release-notes';

const link = '([abc](https://github.com/yunfeizhu/mcp-mail-server/commit/' + 'a'.repeat(40) + '))';
const raw = `### Features\n\n- add draft tool ${link}`;
const changelog = `# Changelog\n\n## [2.2.0] - 2026-12-10\n\n${raw}\n\n## [2.1.3] - 2026-11-13\n\n- Old release\n`;
const notes = {
  english: `### Features\n\n- Save composed email to the IMAP Drafts folder without sending it. ${link}`,
  chinese: `### 新增\n\n- 将撰写的邮件保存到 IMAP 草稿箱，供检查后再发送。${link}`,
};

test('bilingual generation binds Chinese to formatted English while preserving release history', async () => {
  const result = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async input => {
      assert.equal(input.english, raw);
      return notes;
    },
  );
  assert.ok(result.changelog.endsWith('## [2.1.3] - 2026-11-13\n\n- Old release\n'));
  assert.equal(englishRelease('2.2.0', result.changelog).body, notes.english);
  assert.equal(readChineseReleaseNotes('2.2.0', result.changelog, result.chinese), notes.chinese);
  assert.equal(
    JSON.parse(result.cache!).inputFingerprint,
    englishRelease('2.2.0', changelog).fingerprint,
  );
  assert.equal(bilingualNotesPath('2.2.0'), 'release-notes/2.2.0.json');
});

test('unchanged raw or enhanced English reuses generated drafts and retains localized maintainer edits', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  const edited = first.chinese.replace('供检查后再发送', '便于人工审核后发送');
  for (const english of [
    changelog,
    first.changelog,
    changelog.replace(/^- /gm, '* ').replace(/2026-12-10/, '2026-12-11'),
  ]) {
    const result = await resolveReleaseNotes('2.2.0', english, edited, first.cache, async () => {
      throw new Error('Must reuse unchanged notes');
    });
    assert.match(result.chinese, /便于人工审核后发送/);
    assert.match(JSON.parse(result.cache!).chinese, /便于人工审核后发送/);
  }
  const restored = await resolveReleaseNotes('2.2.0', changelog, undefined, first.cache);
  assert.equal(restored.chinese, first.chinese);
});

test('changed release input regenerates both languages, while stale Chinese alone refreshes only its translation', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  let calls = 0;
  const changed = await resolveReleaseNotes(
    '2.2.0',
    changelog.replace('add draft tool', 'add draft mailbox override'),
    first.chinese,
    first.cache,
    async input => {
      calls++;
      assert.equal(input.translateOnly, false);
      return notes;
    },
  );
  assert.equal(calls, 1);
  assert.notEqual(
    JSON.parse(changed.cache!).inputFingerprint,
    JSON.parse(first.cache!).inputFingerprint,
  );
  const stale = createChineseReleaseNotes('2.2.0', changelog, notes.chinese);
  await resolveReleaseNotes('2.2.0', changelog, stale, first.cache, async input => {
    calls++;
    assert.equal(input.translateOnly, true);
    assert.equal(input.english, notes.english);
    return notes;
  });
  assert.equal(calls, 2);
});

test('an existing valid manually written translation is retained without requiring model credentials', async () => {
  const chinese = createChineseReleaseNotes('2.2.0', changelog, notes.chinese);
  const result = await resolveReleaseNotes('2.2.0', changelog, chinese, undefined);
  assert.equal(result.changelog, changelog);
  assert.equal(result.chinese, chinese);
  assert.equal(result.cache, undefined);
  await assert.rejects(
    resolveReleaseNotes('2.2.0', changelog, undefined, undefined),
    /RELEASE_NOTES_API_KEY/,
  );
});

test('editing cached English preserves that draft and regenerates its Chinese translation', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  const edited = {
    ...JSON.parse(first.cache!),
    english: notes.english.replace('without sending it', 'for the sender to review before sending'),
  };
  const chinese = notes.chinese.replace('供检查后再发送', '供发件人审核后再发送');
  const result = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    first.chinese,
    JSON.stringify(edited),
    async input => {
      assert.equal(input.translateOnly, true);
      assert.equal(input.english, edited.english);
      return { english: input.english, chinese };
    },
  );
  assert.match(result.changelog, /for the sender to review/);
  assert.equal(readChineseReleaseNotes('2.2.0', result.changelog, result.chinese), chinese);
});

test('cache corruption, another version and oversized cache never silently overwrite drafts', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  for (const cache of [
    '{invalid',
    JSON.stringify({ ...JSON.parse(first.cache!), version: '3.0.0' }),
    JSON.stringify({ ...JSON.parse(first.cache!), inputFingerprint: 'invalid' }),
    'x'.repeat(81_001),
  ])
    await assert.rejects(resolveReleaseNotes('2.2.0', changelog, first.chinese, cache));
});

test('generated notes reject omissions, added links, release-heading injection and untranslated Chinese', () => {
  for (const bad of [
    { ...notes, english: '### Features' },
    { ...notes, english: notes.english + '\n- Another unsupported change' },
    { ...notes, english: notes.english.replace(link, '') },
    { ...notes, chinese: notes.chinese + ' [more](https://example.com)' },
    { ...notes, chinese: notes.english },
    { ...notes, english: '## [9.0.0]\n\n' + notes.english },
    { ...notes, chinese: notes.chinese + '\n<!-- release-notes:end -->' },
  ])
    assert.throws(() => validateBilingualNotes(raw, bad));
});

function completion(content: string, finish_reason = 'stop') {
  return new Response(JSON.stringify({ choices: [{ finish_reason, message: { content } }] }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

test('DeepSeek receives a bounded JSON request, with no GitHub credentials in the prompt', async () => {
  const generator = createNotesGenerator({ apiKey: 'provider-secret' }, async (url, init) => {
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(init!.redirect, 'error');
    const body = JSON.parse(init!.body as string);
    assert.equal(body.model, 'deepseek-flash');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(body.stream, false);
    assert.ok(body.max_tokens <= 8192);
    assert.doesNotMatch(init!.body as string, /provider-secret/);
    return completion(JSON.stringify(notes));
  });
  assert.deepEqual(await generator({ version: '2.2.0', english: raw }), notes);
});

test('OpenAI-compatible Base URLs and explicit model overrides do not get DeepSeek-only parameters', async () => {
  const generator = createNotesGenerator(
    { apiKey: 'test', baseUrl: 'https://models.example.com/v1/', model: 'custom-model' },
    async (url, init) => {
      assert.equal(String(url), 'https://models.example.com/v1/chat/completions');
      const body = JSON.parse(init!.body as string);
      assert.equal(body.model, 'custom-model');
      assert.equal('thinking' in body, false);
      return completion(JSON.stringify(notes));
    },
  );
  await generator({ version: '2.2.0', english: raw });
});

test('provider errors and malformed responses fail without echoing provider content or API keys', async () => {
  for (const response of [
    new Response('provider-secret', { status: 401 }),
    new Response('provider-secret', { status: 429 }),
    new Response('provider-secret'),
    completion('   '),
    completion('{"english":'),
    completion(JSON.stringify(notes), 'length'),
    new Response('x'.repeat(256_001)),
  ]) {
    const generator = createNotesGenerator({ apiKey: 'provider-secret' }, async () => response);
    await assert.rejects(generator({ version: '2.2.0', english: raw }), (error: Error) => {
      assert.doesNotMatch(error.message, /provider-secret/);
      return true;
    });
  }
});

test('invalid provider configuration and oversized requests fail before any network request', async () => {
  assert.throws(() => createNotesGenerator({ apiKey: '' }), /API_KEY/);
  for (const baseUrl of [
    'http://api.deepseek.com',
    'https://user:pass@api.deepseek.com',
    'https://api.deepseek.com?key=secret',
  ]) {
    assert.throws(() => createNotesGenerator({ apiKey: 'test', baseUrl }), /Base URL/);
  }
  const generator = createNotesGenerator({ apiKey: 'test' }, async () => {
    throw new Error('Must not call provider');
  });
  await assert.rejects(
    generator({ version: '2.2.0', english: 'x'.repeat(40_001) }),
    /input is too large/,
  );
  await assert.rejects(
    generator({ version: '2.2.0', english: raw, context: ['x'.repeat(100_001)] }),
    /context is too large/,
  );
});
