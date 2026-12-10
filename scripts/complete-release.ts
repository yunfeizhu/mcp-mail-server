import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  chineseReleaseNotesPath,
  englishRelease,
  readChineseReleaseNotes,
  synchronizeReleaseDocuments,
  type ReleaseDocuments,
} from './release-notes';
import { verifyReleaseMetadata } from './verify-release';
import {
  bilingualNotesPath,
  createNotesGenerator,
  resolveReleaseNotes,
  mergeNotesSnapshots,
  parseNotesSnapshot,
  type NotesGenerator,
  type NotesSnapshot,
} from './generate-release-notes';
import { renderReleaseNotePresentation, type ReleaseNoteContext } from './release-note-format';

const repository = 'yunfeizhu/mcp-mail-server';
const root = `/repos/${repository}`;
const releaseBranch = 'release-please--branches--main--components--mcp-mail-server';

export type GitHubRequest = (
  route: string,
  method?: 'GET' | 'POST' | 'PATCH',
  body?: unknown,
) => Promise<unknown>;

export class GitHubResponseError extends Error {
  constructor(
    readonly status: number,
    method: string,
    route: string,
  ) {
    super(`GitHub ${method} ${route} failed (${status}); check Actions permissions and logs`);
  }
}

interface PullRequest {
  number: number;
  node_id: string;
  state: string;
  draft: boolean;
  body?: string;
  user: { login: string };
  labels: { name: string }[];
  base: { ref: string; sha?: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } };
}

interface PreparedRelease {
  sha: string;
  notes?: { version: string; changelog: string; chinese: string; context?: ReleaseNoteContext[] };
}

/** Keep Release Please's parseable envelope while showing both generated languages for review and GitHub Release. */
export function renderReleasePullRequestBody(
  body: string,
  notes: NonNullable<PreparedRelease['notes']>,
): string {
  const divider = '\n---\n';
  const start = body.indexOf(divider);
  const end = body.indexOf(
    '\n---\nThis PR was generated with [Release Please](',
    start + divider.length,
  );
  assert.ok(
    start >= 0 && end > start,
    'Unexpected Release Please PR body; do not overwrite human text',
  );
  const heading = notes.changelog.match(/^## .+$/m)![0];
  const presentation = renderReleaseNotePresentation(
    notes.version,
    notes.changelog,
    notes.chinese,
    notes.context,
  );
  const rendered =
    body.slice(0, start + divider.length) +
    '\n' +
    heading +
    '\n\n' +
    presentation +
    '\n' +
    body.slice(end);
  assert.ok(
    Array.from(rendered).length <= 65_536,
    'Release PR body exceeds GitHub character limit',
  );
  return rendered;
}

interface WorkflowRun {
  id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

async function request<T>(
  api: GitHubRequest,
  route: string,
  method?: 'GET' | 'POST' | 'PATCH',
  body?: unknown,
): Promise<T> {
  const result = await api(route, method, body);
  if (route === '/graphql') {
    assert.ok(
      !(result as { errors?: unknown[] }).errors?.length,
      'GitHub GraphQL operation failed',
    );
  }
  return result as T;
}

async function getReleasePullRequest(api: GitHubRequest, number: number): Promise<PullRequest> {
  assert.ok(Number.isSafeInteger(number) && number > 0, 'Invalid release PR number');
  const pr = await request<PullRequest>(api, `${root}/pulls/${number}`);
  assert.equal(pr.state, 'open', 'Release PR must still be open');
  assert.equal(
    pr.user.login,
    'github-actions[bot]',
    'Only Actions-created release PRs are supported',
  );
  assert.equal(pr.base.repo.full_name, repository, 'Unexpected release base repository');
  assert.equal(pr.head.repo.full_name, repository, 'Do not write to a fork release branch');
  assert.equal(pr.base.ref, 'main', 'Release PR must target main');
  assert.equal(pr.head.ref, releaseBranch, 'Unexpected release PR branch');
  assert.ok(
    pr.labels.some(label => label.name === 'autorelease: pending'),
    'Missing pending-release label',
  );
  assert.match(pr.head.sha, /^[a-f0-9]{40}$/, 'Invalid release commit');
  return pr;
}

async function setDraft(api: GitHubRequest, pr: PullRequest, draft: boolean): Promise<void> {
  const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  await request(api, '/graphql', 'POST', {
    query: `mutation($id: ID!) { ${mutation}(input: {pullRequestId: $id}) { pullRequest { isDraft } } }`,
    variables: { id: pr.node_id },
  });
}

export async function draftExistingReleasePullRequest(
  api: GitHubRequest,
  cacheNotes = false,
  recovered?: NotesSnapshot,
): Promise<NotesSnapshot | undefined> {
  const prs = await request<{ number: number }[]>(
    api,
    `${root}/pulls?state=open&base=main&head=yunfeizhu%3A${releaseBranch}&per_page=100`,
  );
  assert.ok(prs.length <= 1, 'Expected at most one pending release PR');
  if (prs.length) {
    const pr = await getReleasePullRequest(api, prs[0].number);
    if (!pr.draft) {
      await setDraft(api, pr, true);
    }
    if (cacheNotes) {
      const manifest = JSON.parse(await readAtCommit(api, 'package.json', pr.head.sha)) as {
        version: string;
      };
      const version = manifest.version;
      const [cache, chinese, baseCache, baseChinese] = await Promise.all([
        readOptionalAtCommit(api, bilingualNotesPath(version), pr.head.sha),
        readOptionalAtCommit(api, chineseReleaseNotesPath(version), pr.head.sha),
        pr.base.sha
          ? readOptionalAtCommit(api, bilingualNotesPath(version), pr.base.sha)
          : undefined,
        pr.base.sha
          ? readOptionalAtCommit(api, chineseReleaseNotesPath(version), pr.base.sha)
          : undefined,
      ]);
      return mergeNotesSnapshots({ version, cache, chinese }, recovered, {
        version,
        cache: baseCache,
        chinese: baseChinese,
      });
    }
  }
}

/** Recover snapshots only from this canonical workflow's trusted main runs, including earlier rerun attempts. */
export async function findNotesSnapshotArtifact(
  api: GitHubRequest,
  currentRun: number,
): Promise<{ runId: number; name: string } | undefined> {
  assert.ok(Number.isSafeInteger(currentRun) && currentRun > 0, 'Invalid current workflow run');
  const { workflow_runs: runs } = await request<{
    workflow_runs: Array<
      WorkflowRun & {
        path?: string;
        head_repository?: { full_name: string };
      }
    >;
  }>(api, `${root}/actions/workflows/release-please.yml/runs?branch=main&per_page=30`);
  for (const run of runs) {
    if (
      !Number.isSafeInteger(run.id) ||
      run.id <= 0 ||
      run.head_branch !== 'main' ||
      !['push', 'workflow_dispatch'].includes(run.event) ||
      run.path !== '.github/workflows/release-please.yml' ||
      run.head_repository?.full_name !== repository ||
      (run.id !== currentRun && run.status !== 'completed')
    )
      continue;
    const { artifacts } = await request<{
      artifacts: Array<{
        id: number;
        name: string;
        expired: boolean;
        size_in_bytes: number;
      }>;
    }>(api, `${root}/actions/runs/${run.id}/artifacts?per_page=100`);
    const artifact = artifacts
      .filter(
        item =>
          !item.expired &&
          item.size_in_bytes <= 1_000_000 &&
          /^release-notes-snapshot-\d+$/.test(item.name),
      )
      .sort((a, b) => b.id - a.id)[0];
    if (artifact) return { runId: run.id, name: artifact.name };
  }
  return undefined;
}

async function readAtCommit(api: GitHubRequest, filename: string, sha: string): Promise<string> {
  const file = await request<{ type: string; encoding: string; content: string }>(
    api,
    `${root}/contents/${filename}?ref=${sha}`,
  );
  assert.ok(
    file.type === 'file' && file.encoding === 'base64',
    `Cannot read release file ${filename}`,
  );
  assert.ok(file.content.length <= 2_000_000, `Release file ${filename} is too large`);
  return Buffer.from(file.content, 'base64').toString('utf8');
}

async function readOptionalAtCommit(
  api: GitHubRequest,
  filename: string,
  sha: string,
): Promise<string | undefined> {
  try {
    return await readAtCommit(api, filename, sha);
  } catch (error) {
    if (error instanceof GitHubResponseError && error.status === 404) return undefined;
    throw error;
  }
}

/** Read public merged PR descriptions as data; no release-branch code is executed. */
export async function releaseNotesContext(
  api: GitHubRequest,
  english: string,
): Promise<ReleaseNoteContext[]> {
  const commits = [
    ...new Set(
      [
        ...english.matchAll(
          /https:\/\/github\.com\/yunfeizhu\/mcp-mail-server\/commit\/([a-f0-9]{40})\b/g,
        ),
      ].map(match => match[1]),
    ),
  ];
  const numbers = new Set(
    [...english.matchAll(/https:\/\/github\.com\/yunfeizhu\/mcp-mail-server\/pull\/(\d+)\b/g)].map(
      match => Number(match[1]),
    ),
  );
  type SourcePullRequest = {
    number: number;
    title: string;
    body: string;
    merged_at?: string;
    base?: { ref: string; repo?: { full_name: string } };
    user?: { login: string; type?: string };
  };
  const contexts = new Map<number, ReleaseNoteContext>();
  const include = (pr: SourcePullRequest, reference: string) => {
    if (
      !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 ||
      !pr.merged_at ||
      pr.base?.ref !== 'main' ||
      pr.base.repo?.full_name !== repository
    )
      return;
    const context = contexts.get(pr.number) ?? {
      number: pr.number,
      title: pr.title.slice(0, 500),
      body: (pr.body || '').slice(0, 4000),
      references: [],
      ...(pr.user?.type !== 'Bot' && pr.user?.login ? { author: pr.user.login } : {}),
    };
    if (!context.references.includes(reference)) context.references.push(reference);
    contexts.set(pr.number, context);
  };
  for (const sha of commits.slice(0, 50)) {
    const prs = await request<SourcePullRequest[]>(api, `${root}/commits/${sha}/pulls`);
    for (const pr of prs) include(pr, `https://github.com/${repository}/commit/${sha}`);
  }
  for (const number of [...numbers].slice(0, Math.max(0, 50 - commits.length))) {
    assert.ok(Number.isSafeInteger(number) && number > 0, 'Invalid source PR number');
    include(
      await request<SourcePullRequest>(api, `${root}/pulls/${number}`),
      `https://github.com/${repository}/pull/${number}`,
    );
  }
  return [...contexts.values()];
}

/** Generate or reuse bilingual drafts and atomically synchronize every release document. */
async function synchronizePullRequest(
  api: GitHubRequest,
  pr: PullRequest,
  options: { generateNotes?: NotesGenerator; notesSnapshot?: NotesSnapshot },
): Promise<PreparedRelease> {
  const filenames = [
    'package.json',
    'package-lock.json',
    '.release-please-manifest.json',
    'CHANGELOG.md',
    'CHANGELOG.zh.md',
    'README.md',
    'README-zh.md',
  ];
  const [packageText, lockText, manifestText, changelog, chineseChangelog, readme, chineseReadme] =
    await Promise.all(filenames.map(filename => readAtCommit(api, filename, pr.head.sha)));
  const manifest = JSON.parse(packageText) as { name: string; version: string; private?: boolean };
  const lockfile = JSON.parse(lockText);
  const chineseNotesPath = chineseReleaseNotesPath(manifest.version);
  const cachePath = bilingualNotesPath(manifest.version);
  const [currentChinese, currentCache] = await Promise.all([
    readOptionalAtCommit(api, chineseNotesPath, pr.head.sha),
    readOptionalAtCommit(api, cachePath, pr.head.sha),
  ]);
  const previous =
    options.notesSnapshot?.version === manifest.version ? options.notesSnapshot : undefined;
  let contextPromise: Promise<ReleaseNoteContext[]> | undefined;
  const loadContext = () =>
    (contextPromise ??= releaseNotesContext(api, englishRelease(manifest.version, changelog).body));
  const resolved = await resolveReleaseNotes(
    manifest.version,
    changelog,
    [previous?.chinese, ...(previous?.chineseAlternatives ?? []), currentChinese].filter(
      (item): item is string => item !== undefined,
    ),
    previous?.cache ?? currentCache,
    options.generateNotes
      ? async input =>
          options.generateNotes!({
            ...input,
            context: await loadContext(),
          })
      : undefined,
  );
  const chineseNotes = resolved.chinese;
  const documents: ReleaseDocuments = { changelog, chineseChangelog, readme, chineseReadme };
  const updated = await synchronizeReleaseDocuments(
    manifest.version,
    { ...documents, changelog: resolved.changelog },
    chineseNotes,
  );
  verifyReleaseMetadata(
    `v${manifest.version}`,
    manifest,
    lockfile,
    updated.changelog,
    updated.chineseChangelog,
    {
      readme: updated.readme,
      chineseReadme: updated.chineseReadme,
      releaseManifest: JSON.parse(manifestText) as Record<string, string>,
      chineseNotes,
    },
  );
  const notes = {
    version: manifest.version,
    changelog: updated.changelog,
    chinese: readChineseReleaseNotes(manifest.version, updated.changelog, chineseNotes),
    context: await loadContext(),
  };
  // Validate the complete description before any document write or CI dispatch.
  renderReleasePullRequestBody(pr.body ?? '', notes);
  const paths: Record<keyof ReleaseDocuments, string> = {
    changelog: 'CHANGELOG.md',
    chineseChangelog: 'CHANGELOG.zh.md',
    readme: 'README.md',
    chineseReadme: 'README-zh.md',
  };
  const changes = (Object.keys(paths) as (keyof ReleaseDocuments)[])
    .filter(key => updated[key] !== documents[key])
    .map(key => ({ path: paths[key], content: updated[key] }));
  if (chineseNotes !== currentChinese)
    changes.push({ path: chineseNotesPath, content: chineseNotes });
  if (resolved.cache !== undefined && resolved.cache !== currentCache) {
    changes.push({ path: cachePath, content: resolved.cache });
  }
  if (!changes.length) {
    return { sha: pr.head.sha, notes };
  }
  const current = await getReleasePullRequest(api, pr.number);
  assert.equal(current.head.sha, pr.head.sha, 'Release PR changed during documentation generation');
  const parent = await request<{ tree: { sha: string } }>(
    api,
    `${root}/git/commits/${pr.head.sha}`,
  );
  const tree = [];
  for (const change of changes) {
    const blob = await request<{ sha: string }>(api, `${root}/git/blobs`, 'POST', {
      content: change.content,
      encoding: 'utf-8',
    });
    tree.push({ path: change.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const nextTree = await request<{ sha: string }>(api, `${root}/git/trees`, 'POST', {
    base_tree: parent.tree.sha,
    tree,
  });
  const commit = await request<{ sha: string }>(api, `${root}/git/commits`, 'POST', {
    message: 'chore(release): synchronize release documentation',
    tree: nextTree.sha,
    parents: [pr.head.sha],
  });
  // A non-fast-forward update fails if another run advanced the release branch. Never force-push.
  await request(api, `${root}/git/refs/heads/${releaseBranch}`, 'PATCH', {
    sha: commit.sha,
    force: false,
  });
  return { sha: commit.sha, notes };
}

export async function completeReleasePullRequest(
  api: GitHubRequest,
  number: number,
  options: {
    sleep?: (milliseconds: number) => Promise<unknown>;
    attempts?: number;
    generateNotes?: NotesGenerator;
    notesSnapshot?: NotesSnapshot;
  } = {},
): Promise<void> {
  const pr = await getReleasePullRequest(api, number);
  if (!pr.draft) {
    await setDraft(api, pr, true);
  }
  const prepared = await synchronizePullRequest(api, pr, options);
  const sha = prepared.sha;
  const runsRoute = `${root}/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=${releaseBranch}&head_sha=${sha}&per_page=100`;
  const previous = await request<{ workflow_runs: WorkflowRun[] }>(api, runsRoute);
  const previousIds = new Set(previous.workflow_runs.map(run => run.id));
  // GITHUB_TOKEN pushes cannot be relied on to start CI. Dispatch the read-only CI workflow explicitly.
  await request(api, `${root}/actions/workflows/ci.yml/dispatches`, 'POST', { ref: releaseBranch });
  const sleep = options.sleep ?? delay;
  for (let attempt = 0; attempt < (options.attempts ?? 120); attempt++) {
    const { workflow_runs: runs } = await request<{ workflow_runs: WorkflowRun[] }>(api, runsRoute);
    const run = runs.find(
      candidate =>
        !previousIds.has(candidate.id) &&
        candidate.head_sha === sha &&
        candidate.head_branch === releaseBranch &&
        candidate.event === 'workflow_dispatch',
    );
    if (run?.status === 'completed') {
      assert.equal(run.conclusion, 'success', `Release CI did not pass: ${run.html_url}`);
      let current = await getReleasePullRequest(api, number);
      assert.equal(current.head.sha, sha, 'Release PR changed after CI; leave it in draft');
      if (prepared.notes) {
        const body = renderReleasePullRequestBody(current.body ?? '', prepared.notes);
        if (body !== current.body) {
          await request(api, `${root}/pulls/${number}`, 'PATCH', { body });
          current = await getReleasePullRequest(api, number);
          assert.equal(
            current.head.sha,
            sha,
            'Release PR changed before readiness; leave it in draft',
          );
        }
      }
      await setDraft(api, current, false);
      console.log(`Release PR #${number} is ready; CI passed for ${sha}: ${run.html_url}`);
      return;
    }
    await sleep(10_000);
  }
  throw new Error(`Timed out waiting for release PR #${number} CI; leave it in draft`);
}

export async function dispatchNpmPublication(
  api: GitHubRequest,
  tag: string,
  sha: string,
): Promise<void> {
  assert.match(tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Invalid npm release tag');
  assert.match(sha, /^[a-f0-9]{40}$/, 'Invalid npm release commit');
  let { object } = await request<{ object: { type: string; sha: string } }>(
    api,
    `${root}/git/ref/tags/${tag}`,
  );
  if (object.type === 'tag') {
    ({ object } = await request<{ object: { type: string; sha: string } }>(
      api,
      `${root}/git/tags/${object.sha}`,
    ));
  }
  assert.ok(
    object.type === 'commit' && object.sha === sha,
    'Release tag must point to the released commit',
  );
  // Bot-created tags do not trigger push workflows; the publish workflow still runs under the tag ref.
  await request(api, `${root}/actions/workflows/publish-npm.yml/dispatches`, 'POST', { ref: tag });
  console.log(`Started npm publishing for ${tag} (${sha})`);
}

export function createGitHubRequest(token: string): GitHubRequest {
  assert.ok(token, 'GH_TOKEN is required');
  return async (route, method = 'GET', body) => {
    assert.ok(route.startsWith(`${root}/`) || route === '/graphql', 'Unexpected GitHub API route');
    const response = await fetch(`https://api.github.com${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new GitHubResponseError(response.status, method, route);
    }
    return response.status === 204 ? undefined : response.json();
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(
    process.env.GITHUB_REPOSITORY,
    repository,
    'Run release automation only in the canonical repository',
  );
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main', 'Run release automation only from main');
  const api = createGitHubRequest(process.env.GH_TOKEN ?? '');
  const cachePath = process.env.RELEASE_NOTES_CACHE_PATH;
  if (process.argv[2] === '--snapshot-run') {
    const artifact = await findNotesSnapshotArtifact(api, Number(process.env.GITHUB_RUN_ID));
    assert.ok(process.env.GITHUB_OUTPUT, 'GITHUB_OUTPUT is required');
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `run_id=${artifact?.runId ?? ''}\nartifact_name=${artifact?.name ?? ''}\n`,
    );
  } else if (process.argv[2] === '--draft') {
    let restored: NotesSnapshot | undefined;
    if (process.env.RELEASE_NOTES_RESTORED_CACHE_PATH) {
      restored = parseNotesSnapshot(
        await readFile(process.env.RELEASE_NOTES_RESTORED_CACHE_PATH, 'utf8'),
      );
    }
    const snapshot = await draftExistingReleasePullRequest(api, Boolean(cachePath), restored);
    if (cachePath) await writeFile(cachePath, JSON.stringify(snapshot ?? null), { mode: 0o600 });
  } else {
    if (process.env.RELEASE_CREATED === 'true') {
      await dispatchNpmPublication(
        api,
        process.env.RELEASE_TAG ?? '',
        process.env.RELEASE_SHA ?? '',
      );
    }
    const prs = JSON.parse(process.env.RELEASE_PRS || '[]') as { number: number }[];
    assert.ok(
      Array.isArray(prs) && prs.length <= 1,
      'Expected at most one root-package release PR',
    );
    const snapshotText = prs.length && cachePath ? await readFile(cachePath, 'utf8') : 'null';
    const notesSnapshot = parseNotesSnapshot(snapshotText);
    const apiKey = process.env.RELEASE_NOTES_API_KEY;
    const generateNotes: NotesGenerator | undefined = apiKey
      ? input =>
          createNotesGenerator({
            apiKey,
            baseUrl: process.env.RELEASE_NOTES_BASE_URL,
            model: process.env.RELEASE_NOTES_MODEL,
          })(input)
      : undefined;
    for (const pr of prs) {
      await completeReleasePullRequest(api, pr.number, {
        generateNotes,
        notesSnapshot: notesSnapshot ?? undefined,
      });
    }
  }
}
