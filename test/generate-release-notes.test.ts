import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bilingualNotesPath,
  budgetNotesInput,
  createNotesGenerator,
  resolveReleaseNotes,
  validateBilingualNotes,
  parseNotesSnapshot,
  mergeNotesSnapshots,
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
const modelNotes = {
  changes: [
    {
      id: 'change-1',
      items: [
        {
          area: 'create_draft',
          english:
            'Add support for saving composed email to the IMAP Drafts folder without sending it.',
          chinese: '新增将撰写的邮件保存到 IMAP 草稿箱的功能，供检查后再发送。',
        },
      ],
    },
  ],
};
const formattedModelNotes = {
  english: `### 🚀 Features\n\n- \`create_draft\`: Add support for saving composed email to the IMAP Drafts folder without sending it. ${link}`,
  chinese: `### 🚀 新功能\n\n- \`create_draft\`: 新增将撰写的邮件保存到 IMAP 草稿箱的功能，供检查后再发送。 ${link}`,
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
  assert.equal(
    JSON.parse(result.cache!).chineseInputFingerprint,
    englishRelease('2.2.0', result.changelog).fingerprint,
  );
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
    assert.equal(JSON.parse(result.cache!).chinese, notes.chinese);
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

for (const keepSource of [true, false]) {
  test(`editing an English area refreshes stale Chinese with localized source ${keepSource}`, async () => {
    const first = await resolveReleaseNotes(
      '2.2.0',
      changelog,
      undefined,
      undefined,
      async () => formattedModelNotes,
    );
    const edited = JSON.parse(first.cache!);
    edited.english = edited.english.replace('`create_draft`:', '`IMAP`:');
    const chinese = formattedModelNotes.chinese.replace('`create_draft`:', '`IMAP`:');
    let calls = 0;
    const result = await resolveReleaseNotes(
      '2.2.0',
      changelog,
      keepSource ? first.chinese : undefined,
      JSON.stringify(edited),
      async input => {
        calls++;
        assert.equal(input.translateOnly, true);
        assert.equal(input.english, edited.english);
        return { english: input.english, chinese };
      },
    );
    assert.equal(calls, 1);
    assert.equal(JSON.parse(result.cache!).english, edited.english);
    assert.equal(readChineseReleaseNotes('2.2.0', result.changelog, result.chinese), chinese);
  });
}

test('stale cached areas without a Chinese source require translation instead of publishing stale text', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => formattedModelNotes,
  );
  const edited = JSON.parse(first.cache!);
  edited.english = edited.english.replace('`create_draft`:', '`IMAP`:');
  await assert.rejects(
    resolveReleaseNotes('2.2.0', changelog, undefined, JSON.stringify(edited)),
    /RELEASE_NOTES_API_KEY/,
  );
});

test('new translation responses cannot omit an existing English area', async () => {
  const missingArea = formattedModelNotes.chinese.replace('`create_draft`: ', '');
  const generator = createNotesGenerator({ apiKey: 'test' }, async () =>
    completion(JSON.stringify({ english: formattedModelNotes.english, chinese: missingArea })),
  );
  await assert.rejects(
    generator({ version: '2.2.0', english: formattedModelNotes.english, translateOnly: true }),
    /matching item areas/,
  );
});

test('resolver enforces matching areas even for an injected translation generator', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => formattedModelNotes,
  );
  let calls = 0;
  await assert.rejects(
    resolveReleaseNotes(
      '2.2.0',
      changelog,
      first.chinese.replace('sha256: ', 'sha256: 0'),
      first.cache,
      async input => {
        calls++;
        return {
          english: input.english,
          chinese: formattedModelNotes.chinese.replace('`create_draft`: ', ''),
        };
      },
    ),
    /matching item areas/,
  );
  assert.equal(calls, 1);
});

test('legacy free-form caches can still restore Chinese without newly required area prefixes', async () => {
  const legacy = {
    version: '2.2.0',
    inputFingerprint: englishRelease('2.2.0', changelog).fingerprint,
    english: formattedModelNotes.english,
    chinese: formattedModelNotes.chinese.replace('`create_draft`: ', ''),
  };
  const result = await resolveReleaseNotes('2.2.0', changelog, undefined, JSON.stringify(legacy));
  assert.equal(readChineseReleaseNotes('2.2.0', result.changelog, result.chinese), legacy.chinese);
});

test('English prose edits invalidate cached translation provenance even without a Chinese file', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => formattedModelNotes,
  );
  const edited = JSON.parse(first.cache!);
  edited.english = edited.english.replace('without sending it', 'for the sender to review');
  const chinese = formattedModelNotes.chinese.replace('供检查后再发送', '供发件人审核');
  let calls = 0;
  const result = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    JSON.stringify(edited),
    async input => {
      calls++;
      assert.equal(input.translateOnly, true);
      assert.equal(input.english, edited.english);
      return { english: input.english, chinese };
    },
  );
  assert.equal(calls, 1);
  assert.equal(readChineseReleaseNotes('2.2.0', result.changelog, result.chinese), chinese);
});

test('an edited English split refreshes the previous Chinese arity before reusing its cache', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => formattedModelNotes,
  );
  const edited = JSON.parse(first.cache!);
  edited.english += `\n- \`IMAP\`: Support selecting a Drafts folder. ${link}`;
  const chinese = formattedModelNotes.chinese + `\n- \`IMAP\`: 支持选择草稿目录。 ${link}`;
  let calls = 0;
  const result = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    JSON.stringify(edited),
    async input => {
      calls++;
      assert.equal(input.english, edited.english);
      return { english: input.english, chinese };
    },
  );
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.cache!).english, edited.english);
  assert.match(result.chinese, /支持选择草稿目录/);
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
    JSON.stringify({ ...JSON.parse(first.cache!), chineseInputFingerprint: 'invalid' }),
    'x'.repeat(162_001),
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
    { ...notes, english: '```text\n' + notes.english + '\n```' },
    { ...notes, english: '~~~text\n' + notes.english + '\n~~~' },
    { ...notes, english: notes.english + '\0' },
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
    const prompt = JSON.parse(body.messages[1].content);
    assert.equal(prompt.changes[0].id, 'change-1');
    assert.equal(prompt.changes[0].source, `add draft tool ${link}`);
    assert.match(body.messages[0].content, /do not just copy or translate the commit title/);
    return completion(JSON.stringify(modelNotes));
  });
  assert.deepEqual(await generator({ version: '2.2.0', english: raw }), formattedModelNotes);
});

test('OpenAI-compatible Base URLs and explicit model overrides do not get DeepSeek-only parameters', async () => {
  const generator = createNotesGenerator(
    { apiKey: 'test', baseUrl: 'https://models.example.com/v1/', model: 'custom-model' },
    async (url, init) => {
      assert.equal(String(url), 'https://models.example.com/v1/chat/completions');
      const body = JSON.parse(init!.body as string);
      assert.equal(body.model, 'custom-model');
      assert.equal('thinking' in body, false);
      return completion(JSON.stringify(modelNotes));
    },
  );
  await generator({ version: '2.2.0', english: raw });
});

test('translation refresh preserves reviewed English instead of forcing it through the new title schema', async () => {
  const generator = createNotesGenerator({ apiKey: 'test' }, async (_url, init) => {
    const body = JSON.parse(init!.body as string);
    const input = JSON.parse(body.messages[1].content);
    assert.equal(input.translateOnly, true);
    assert.equal(input.english, notes.english);
    assert.equal(input.changes, undefined);
    return completion(JSON.stringify(notes));
  });
  assert.deepEqual(
    await generator({ version: '2.2.0', english: notes.english, translateOnly: true }),
    notes,
  );
});

test('a provider returning the old title-only response cannot silently become a fresh release draft', async () => {
  const generator = createNotesGenerator({ apiKey: 'test' }, async () =>
    completion(JSON.stringify({ english: raw, chinese: notes.chinese })),
  );
  await assert.rejects(generator({ version: '2.2.0', english: raw }), /every source change/);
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
});

test('the prompt budget preserves the complete change list while dropping overflowing escaped context', () => {
  const english = raw + 'x'.repeat(35_000);
  const input = {
    version: '2.2.0',
    english,
    context: Array.from({ length: 30 }, (_, number) => ({
      number,
      title: 'PR title',
      body: '\n"\\'.repeat(1300),
    })),
  };
  const fitted = budgetNotesInput(input);
  assert.equal(fitted.english, english);
  assert.ok(fitted.context!.length > 0 && fitted.context!.length < input.context.length);
  assert.ok(JSON.stringify(fitted).length <= 100_000);
});

test('the actual structured provider request budgets escaped context after adding change IDs', async () => {
  const english = raw + 'x'.repeat(35_000);
  const context = Array.from({ length: 30 }, (_, index) => ({
    number: index + 1,
    title: 'Additional source details',
    body: '\n"\\'.repeat(1300),
    references: [`https://github.com/yunfeizhu/mcp-mail-server/pull/${index + 1}`],
  }));
  const generator = createNotesGenerator({ apiKey: 'test' }, async (_url, init) => {
    const body = JSON.parse(init!.body as string);
    const serialized = body.messages[1].content;
    const input = JSON.parse(serialized);
    assert.ok(serialized.length <= 100_000);
    assert.equal(input.changes[0].source, english.slice(english.indexOf('- ') + 2));
    assert.ok(input.context.length > 0 && input.context.length < context.length);
    assert.deepEqual(input.context[0].references, context[0].references);
    return completion(JSON.stringify(modelNotes));
  });
  await generator({ version: '2.2.0', english, context });
});

test('manual Chinese links are retained over repeated refreshes without poisoning the model cache', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  const edited = first.chinese + '\n[维护者补充](https://example.com/review)\n';
  const second = await resolveReleaseNotes('2.2.0', changelog, edited, first.cache);
  const third = await resolveReleaseNotes('2.2.0', changelog, second.chinese, second.cache);
  assert.equal(third.chinese, edited);
  assert.equal(JSON.parse(third.cache!).chinese, notes.chinese);
});

test('Chinese candidates are selected by final English provenance, preferring fresh PR edits', async () => {
  const first = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    undefined,
    undefined,
    async () => notes,
  );
  const edited = first.chinese.replace('供检查后再发送', '保留人工核对的修订');
  const stale = createChineseReleaseNotes('2.2.0', changelog, notes.chinese);
  const preferred = await resolveReleaseNotes(
    '2.2.0',
    changelog,
    [edited, first.chinese],
    first.cache,
  );
  assert.equal(preferred.chinese, edited);
  const fallback = await resolveReleaseNotes('2.2.0', changelog, [stale, edited], first.cache);
  assert.equal(fallback.chinese, edited);
});

test('snapshot restoration prefers PR edits, recovers main-baseline replacements, and rejects foreign versions', () => {
  const old = { version: '2.2.0', cache: 'main-cache', chinese: 'main-Chinese' };
  const saved = { version: '2.2.0', cache: 'edited-cache', chinese: 'edited-Chinese' };
  const recovered = mergeNotesSnapshots(old, saved, old);
  assert.equal(recovered.cache, saved.cache);
  assert.equal(recovered.chinese, saved.chinese);
  const fresh = mergeNotesSnapshots({ ...old, chinese: 'new PR edit' }, saved, old);
  assert.equal(fresh.chinese, 'new PR edit');
  assert.deepEqual(mergeNotesSnapshots(old, { ...saved, version: '3.0.0' }, old), old);
  assert.deepEqual(parseNotesSnapshot(JSON.stringify(recovered)), recovered);
  assert.equal(parseNotesSnapshot('null'), undefined);
  assert.throws(() => parseNotesSnapshot('{"version":"../unsafe"}'), /stable/);
});
