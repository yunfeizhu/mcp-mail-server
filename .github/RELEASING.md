# CI and npm releases

Every branch push and pull request runs the existing quality gate on Node.js 22 and 24: formatting, ESLint, TypeScript, the release bundle, and tests. CI also checks the package, lockfile, Release Please manifest, both changelogs, and both README release versions, and previews the npm package contents.

Merging a Release Please release PR creates a stable `vX.Y.Z` tag and a GitHub Release, then explicitly starts `publish-npm.yml` from that tag. The tagged commit must be on `main`; all release versions must agree. The workflow repeats the quality gate, builds a tarball, and uploads it with a checksum. A separate job verifies and publishes that exact tarball using npm OIDC authentication and provenance. Manually pushed stable tags also start the same publish workflow.

Ordinary code pushes do not publish a package. Existing npm versions cannot be overwritten. Prerelease tags are not supported by this workflow.

## PR previews and review bots

These integrations are independent of stable npm publishing:

| Integration                                                                 | Purpose                                                                                  | Configuration                                                                                                                            |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [pkg.pr.new](https://github.com/stackblitz-labs/pkg.pr.new)                 | A preview package and one updated PR comment with an `npx` command pinned to the commit. | `preview-package.yml`; install the [GitHub App](https://github.com/apps/pkg-pr-new) for this repository.                                 |
| [CodeRabbit](https://docs.coderabbit.ai/reference/configuration)            | Automatic Chinese-language PR reviews; draft PRs are skipped.                            | `.coderabbit.yaml`; install the [GitHub App](https://github.com/apps/coderabbitai). No automatic approval, fixes, or merging is enabled. |
| GitHub Actions bundle-size comment                                          | Before/after raw and gzip sizes for the single minified `dist/index.js` entry.           | `bundle-analysis.yml`, `bundle-comment.yml`, and `scripts/bundle-size.ts`.                                                               |
| [Codecov Bundle Analysis](https://docs.codecov.com/docs/rollup-quick-start) | Module/asset breakdowns, a dashboard, and PR bundle reports. This is not test coverage.  | `codecov.yml`, the opt-in Rollup plugin, and the [GitHub App](https://github.com/apps/codecov).                                          |

Preview and bundle workflows run for `main` pushes and non-draft PRs targeting `main`, only in `yunfeizhu/mcp-mail-server`. Previews run the quality gate first, use a distinct `0.0.0-preview-<sha>` version, and are uploaded to **pkg.pr.new, not npm**. They do not change repository versions or create stable releases. Preview URLs are unreviewed development builds: use a test mailbox, not production credentials. CodeRabbit availability and limits depend on the account's plan; these files do not purchase a subscription.

Codecov authentication is scoped to the event, without storing `CODECOV_TOKEN` or using npm credentials:

- Public PRs use the official [temporary tokenless branch convention](https://docs.codecov.com/docs/codecov-tokens#commits-on-unprotected-branches): `pr<PR number>:<head branch>`, with the exact head commit and PR number. This changes only Codecov metadata, not GitHub branches. PR builds have no secrets or OIDC permission; account-level token authentication remains enabled.
- `bundle-baseline.yml` runs only for trusted `main` pushes and uses the official SDK's GitHub OIDC authentication. Only that baseline job requests `id-token: write`; it cannot be dispatched for a PR or arbitrary branch. The npm publishing workflow is unchanged.

`CODECOV_BUNDLE_ANALYSIS=true` makes the official Rollup plugin emit offline statistics. The dedicated workflows then call `npm run bundle:upload`; `scripts/upload-codecov.ts` validates the event and calls the SDK with strict error propagation. A failed upload-address request or report upload fails that analysis job instead of being silently ignored. Normal local builds, tests, and stable npm publication do not upload analysis. Plugin telemetry is disabled. Complete account/repository onboarding and check accepted reports in the [bundle dashboard](https://app.codecov.io/github/yunfeizhu/mcp-mail-server/bundles). The first authenticated `main` baseline and the default-branch comment workflow can only be validated after this configuration is merged.

Both size reports measure the bundled CLI code, **excluding external runtime dependencies**. They are not total installation size, download size of the npm tarball, or runtime-performance results. Codecov reports are informational with a 5% warning threshold, not new required checks. The Actions comment compares exact PR head/base commits, each built on Node.js 24 with its own lockfile, and uses gzip level 9.

PR builds have a read-only token and no repository secrets. The separate `workflow_run` reporter uses only trusted `main` code, validates a bounded JSON artifact against the source run and current open PR, and updates only its own marked comment. It never executes downloaded files or PR code with write permissions. Stale results are skipped; a new PR push refreshes them. Fork runs may need GitHub's normal maintainer approval. The comment workflow must exist on `main` before it can respond to completed runs; after the setup is merged, validate all four integrations with a new PR/update. Bots do not replace the existing CI quality gate or the maintainer's merge decision.

## One-time setup

1. In GitHub **Settings → Actions → General → Workflow permissions**, enable **Allow GitHub Actions to create and approve pull requests**. The release workflow requests its own limited write permissions; the repository default can remain read-only. It does not approve or merge PRs.
2. In GitHub **Settings → Environments**, create an environment named `npm`. Under **Deployment branches and tags**, select **Selected branches and tags** and add a **Tag** rule named `v*`. Required reviewers are optional; leaving them unset allows automatic publishing after the tag checks pass.
3. Open the [npm package settings](https://www.npmjs.com/package/mcp-mail-server/access) as a package owner and add a **Trusted Publisher → GitHub Actions** with these exact fields:

   | Field                | Value             |
   | -------------------- | ----------------- |
   | Organization or user | `yunfeizhu`       |
   | Repository           | `mcp-mail-server` |
   | Workflow filename    | `publish-npm.yml` |
   | Environment name     | `npm`             |

4. Enable the allowed action for direct **`npm publish`**. New trusted publishers permit staged publishing by default; that alone does not authorize this workflow's direct publish command.

No `NPM_TOKEN` or `NODE_AUTH_TOKEN` secret is needed. The publish job uses GitHub-hosted runners, Node.js 24, and npm 11.17.0. See [npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/) for account configuration and troubleshooting.

## Prepare a release

1. Merge code PRs using [Conventional Commits](https://www.conventionalcommits.org/): `fix:` produces a patch, `feat:` a minor release, and `!` or `BREAKING CHANGE:` a major release. Documentation/CI-only changes do not independently require a release.
2. **Prepare release** creates or refreshes one draft release PR. Release Please updates the versions, lockfile, manifest, and raw English change list. Trusted `main` scripts snapshot existing bilingual notes before the release branch is rebuilt.
3. For new or changed input, a model uses that change list and the associated merged PR titles/descriptions to draft English and Simplified Chinese release notes. Each source has an ID and produces concise, tool-prefixed atomic items. Independent fixes in one PR can be listed separately. Code retains source order, categories, and citations. Both sources, both changelogs, and both README release summaries are updated in one atomic, non-force-pushed commit. No preliminary Chinese-notes PR is required.
4. The workflow explicitly dispatches read-only CI for the final release commit. After it passes, the bilingual notes are copied into the release PR description and the PR becomes ready for review. Model, formatting, validation, or CI failures and concurrent head changes leave it in draft.
5. Review the final notes, version, and checks. Merge the release PR **only when you decide to publish**. The next `main` run creates the tag and bilingual GitHub Release, then dispatches npm publishing from the verified tag. Leaving the release PR open does not publish anything.

Explicit CI and publication dispatches avoid relying on `GITHUB_TOKEN` pushes to start follow-up workflows. Only the independent npm publish job has OIDC permission. README synchronization updates version summaries, not feature documentation or usage examples; update those with the relevant code PR. Handwritten history and previous releases remain intact.

### One-time model configuration

Under **Settings → Secrets and variables → Actions**, configure:

| Type              | Name                     | Value                                                                                   |
| ----------------- | ------------------------ | --------------------------------------------------------------------------------------- |
| Secret            | `RELEASE_NOTES_API_KEY`  | An existing DeepSeek API key; never commit it to source or notes                        |
| Optional variable | `RELEASE_NOTES_BASE_URL` | Defaults to `https://api.deepseek.com`; another OpenAI-compatible Base URL is supported |
| Optional variable | `RELEASE_NOTES_MODEL`    | Defaults to `deepseek-flash`; override with a model supported by your endpoint          |

The client uses Chat Completions with JSON output, without an additional SDK. Calls are billed to the existing provider account. Only the trusted `main` release-preparation step receives the model secret; PR CI, preview packages, the mail server runtime, and npm publishing do not. Model input contains public change-list and merged-PR text, without GitHub write tokens, mailbox credentials, or tool execution. Provider error response bodies are not logged.

Missing configuration, unavailable APIs, truncated output, or invalid notes keep the PR in draft; English is never silently substituted for Chinese and no PR is automatically merged. After configuration, run **Actions → Prepare release → Run workflow** on `main`, or `gh workflow run release-please.yml --ref main`.

### Review and edit generated notes

Release notes describe the affected tool or module and a concrete change, rather than repeating commit subjects or adding long introductory labels. Prefer one clear sentence per item: a feature's supported behavior, or a fix's triggering condition and corrected result. API/tool identifiers use inline code. Separate independent fixes from one PR; do not expand one behavior into several paraphrases. Avoid unsupported claims, internal CI details, and filler.

New model output supplies one to ten bilingual items per source ID, each with a shared tool/protocol/module identifier. Code adds category icons and source citations. Unique citations permit an atomic split; sources without unique citations retain exact counts. Both languages must cover the same ordered sources and matching item areas. Missing/reordered sources, empty or duplicated items, model-added URLs, and unsafe formatting fail preparation.

The PR and GitHub Release show Chinese lists first, a horizontal rule, then English lists. Emoji category headings and inline-code area prefixes keep entries compact. Verified merged PR links replace corresponding commit citations, and author profile links come from GitHub metadata; unavailable associations retain commit fallback. The version heading remains in the Release Please envelope for parsing. Each README and changelog keeps its own language.

See the [rendered-format example](RELEASE_NOTES_EXAMPLE.md), based on the already published 2.2.0 changes. It demonstrates the next-release layout without editing that release. References: [TDesign 1.21.1](https://github.com/Tencent/tdesign-vue-next/releases/tag/tdesign-vue-next%401.21.1) for concise component-prefixed bilingual lists and contributor credits, and [Ant Design 6.7.3](https://github.com/ant-design/ant-design/releases/tag/6.7.3) for separate behavior-level fixes and contributing PR links.

The release PR contains `release-notes/X.Y.Z.json` as the bilingual draft cache and `release-notes/X.Y.Z.zh.md` as the localized source. Source fingerprints bind Chinese text to its English input; they **do not certify human approval**. Structural checks cover entries, links, and basic Han-character presence, not translation accuracy or the truth of every model-generated claim.

Unchanged input reuses existing notes without another model call. New caches also fingerprint the English draft used for their Chinese translation; editing English triggers retranslation even when the localized Markdown file is missing. Cache loading checks safety and source references before refreshing stale translation alignment; newly generated translations must retain every English area prefix. Legacy free-form caches remain supported. Workflow retries, release-date changes, and harmless bullet formatting do not require retranslating. New releasable commits change the input and regenerate both drafts. Before rebuilding the branch, snapshots are persisted as Actions artifacts for 90 days. Failed runs can restore them only from trusted runs of the canonical repository's same `main` workflow, preserving edited English and Chinese. A declared recovery artifact with missing or corrupt contents stops the workflow before rebuilding.

PR context includes the source commit/PR references, so explanations and added PR links can be associated with their actual changes. Context is selected within the final serialized request budget without truncating the complete change list. Model output cannot contain code fences, missing entries, or extra links. Maintainer-added Chinese links stay in the Markdown source rather than the strictly validated model cache. The combined PR body is checked against GitHub's length limit before writing documents. CI runs a checksum-pinned actionlint version over every workflow, covering Actions context rules that Node tests cannot validate.

To correct Chinese, edit the release PR's `release-notes/X.Y.Z.zh.md` body, retain its first-line source marker, and refresh **Prepare release**. Edits matching the current English source are preserved and synchronized. To correct English, edit the JSON cache's `english` body; refreshing unchanged input preserves that English draft and regenerates Chinese. Maintainers still review the complete final PR.

Existing caches and manually maintained translations matching their English source remain supported without requiring model calls or rewriting old releases to match the new style. A translation refresh preserves reviewed English verbatim. `npm run --silent release:notes:zh -- X.Y.Z [English changelog path]` remains a manual template-printing fallback; it neither overwrites files nor translates prose. Do not separately edit the generated README summaries or Chinese changelog sections.

## Retry a failed publish

If the tag is correct and npm has not accepted the package, fix the external configuration and rerun the failed job. Alternatively, dispatch the workflow from the same version tag:

```bash
gh workflow run publish-npm.yml --ref v2.1.1
```

Dispatching from a branch is rejected. Do not move a release tag or attempt to republish an npm version that already exists. Check [the package versions](https://www.npmjs.com/package/mcp-mail-server?activeTab=versions) and the Actions logs before retrying after an ambiguous network failure.
