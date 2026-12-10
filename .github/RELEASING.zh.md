# CI 与 npm 自动发布

每次推送分支代码或提交 PR，都会在 Node.js 22 和 24 上自动运行现有质量门禁：格式、ESLint、TypeScript、发布构建和测试。CI 还会检查 package、lockfile、Release Please manifest、两份 changelog 和两份 README 的版本一致性，并预览 npm 包内容。

合并 Release Please 发布 PR 后，会创建稳定版 `vX.Y.Z` 标签和 GitHub Release，再显式从该标签触发 `publish-npm.yml`。标签必须指向 `main` 上的提交，且所有发布版本一致。流水线会重新执行质量检查，构建 tarball 并记录校验和，再由独立任务校验和发布这份 tarball，使用 npm OIDC 认证和 provenance。手动推送稳定版标签也会触发同一发布流水线。

普通代码推送只验证，不发布。npm 既有版本不可覆盖；此流程暂不支持预发布标签。

## PR 预览与评审机器人

这些集成与正式 npm 发版相互独立：

| 集成                                                                        | 用途                                                          | 配置                                                                                                      |
| --------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [pkg.pr.new](https://github.com/stackblitz-labs/pkg.pr.new)                 | 生成预览包，在同一条 PR 评论中更新绑定提交的 `npx` 试用命令。 | `preview-package.yml`；为本仓库安装 [GitHub App](https://github.com/apps/pkg-pr-new)。                    |
| [CodeRabbit](https://docs.coderabbit.ai/reference/configuration)            | 自动用中文评审 PR，跳过草稿。                                 | `.coderabbit.yaml`；安装 [GitHub App](https://github.com/apps/coderabbitai)。未启用自动批准、修复或合并。 |
| GitHub Actions 体积评论                                                     | 对比单一压缩构建入口 `dist/index.js` 的原始大小和 gzip 大小。 | `bundle-analysis.yml`、`bundle-comment.yml` 和 `scripts/bundle-size.ts`。                                 |
| [Codecov Bundle Analysis](https://docs.codecov.com/docs/rollup-quick-start) | 展示模块/产物体积分布、看板和 PR 包体积报告，不是测试覆盖率。 | `codecov.yml`、显式启用的 Rollup 插件及 [GitHub App](https://github.com/apps/codecov)。                   |

预览和体积工作流仅在 `yunfeizhu/mcp-mail-server` 中运行，触发条件为 `main` 推送或面向 `main` 的非草稿 PR。预览先执行质量检查，使用独立的 `0.0.0-preview-<sha>` 版本，上传至 **pkg.pr.new，而非 npm**；不修改仓库版本，也不创建正式版本。预览链接是尚未评审的开发构建，请使用测试邮箱，不要提供生产凭据。CodeRabbit 的功能与额度取决于账号方案；这些配置不会购买订阅。

Codecov 按事件区分认证方式，不保存 `CODECOV_TOKEN`，也不使用 npm 凭据：

- 公开仓库 PR 使用官方支持的[临时免 Token 分支标识](https://docs.codecov.com/docs/codecov-tokens#commits-on-unprotected-branches)：`pr<PR 编号>:<head 分支>`，同时明确传递 head 提交和 PR 编号。它只改变 Codecov 元数据，不创建或修改 GitHub 分支。PR 构建不提供 secret 或 OIDC 权限，账号级 Token 校验保持开启。
- `bundle-baseline.yml` 仅在可信 `main` 推送时运行，使用官方 SDK 的 GitHub OIDC 认证。只有这个基线任务申请 `id-token: write`，不允许从 PR 或任意分支手动触发。npm 发布流程不变。

`CODECOV_BUNDLE_ANALYSIS=true` 只让官方 Rollup 插件输出离线分析文件，随后由专用工作流执行 `npm run bundle:upload`。`scripts/upload-codecov.ts` 验证事件身份，并开启 SDK 的严格错误传递；申请上传地址或上传报告失败时，该分析任务会明确失败，不再静默忽略。普通本地构建、测试和正式 npm 发布都不会上传分析，插件遥测已关闭。完成账号/仓库引导后，在[体积看板](https://app.codecov.io/github/yunfeizhu/mcp-mail-server/bundles)核对接收结果。首次 `main` OIDC 基线上传及默认分支评论工作流，需要配置合并后才能实测验收。

两种体积报告都只测量已打包的 CLI 代码，**不包含外部运行时依赖**，不代表安装总大小、npm tarball 下载大小或运行性能。Codecov 采用信息提示模式和 5% 警告阈值，不新增必须通过的门禁。Actions 评论在 Node.js 24 上分别使用 PR head/base 精确提交及各自 lockfile 构建，gzip 使用级别 9。

PR 构建只有只读令牌，不提供仓库 secret。独立的 `workflow_run` 评论任务只执行可信 `main` 代码，将有大小限制的 JSON 报告与源工作流、当前打开的 PR 逐项核对，并只更新自己的标记评论；不会带着写权限执行下载文件或 PR 代码。过期结果会跳过，下次推送 PR 时刷新。Fork 的运行可能需要 GitHub 常规的维护者批准。评论工作流必须先进入 `main`，才能接收运行完成事件；配置合并后，用新 PR/新提交验收四项集成。机器人不替代原有 CI 或维护者的合并决定。

## 一次性配置

1. 在 GitHub **Settings → Actions → General → Workflow permissions** 启用 **Allow GitHub Actions to create and approve pull requests**。发布任务单独申请所需写权限，仓库默认权限可以保持只读。流水线不会自动批准或合并 PR。
2. 在 GitHub **Settings → Environments** 创建名为 `npm` 的环境。在 **Deployment branches and tags** 中选择 **Selected branches and tags**，添加类型为 **Tag**、名称为 `v*` 的规则。是否设置审核人由维护者决定；不设置审核人时，标签检查通过后会自动发布。
3. 使用包所有者账号打开 [npm 包设置](https://www.npmjs.com/package/mcp-mail-server/access)，添加 **Trusted Publisher → GitHub Actions**，准确填写：

   | 字段                 | 值                |
   | -------------------- | ----------------- |
   | Organization or user | `yunfeizhu`       |
   | Repository           | `mcp-mail-server` |
   | Workflow filename    | `publish-npm.yml` |
   | Environment name     | `npm`             |

4. 在允许的操作中启用直接 **`npm publish`**。新配置默认允许 staged publishing，但仅有该权限不能执行此流程中的直接发布命令。

无需配置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN` secret。发布任务使用 GitHub 托管 runner、Node.js 24 和 npm 11.17.0。账号设置与故障排查见 [npm Trusted Publishing 文档](https://docs.npmjs.com/trusted-publishers/)。

## 准备一个版本

1. 正常合并业务 PR，提交信息遵守 [Conventional Commits](https://www.conventionalcommits.org/)：`fix:` 生成补丁版，`feat:` 生成次版本，`!` 或 `BREAKING CHANGE:` 生成主版本。仅文档或 CI 变更不会独立触发发版。
2. **Prepare release** 创建或更新一个草稿发布 PR。Release Please 更新版本号、锁文件、manifest 和原始英文变更清单。可信 `main` 脚本先缓存已有双语说明，再刷新发布分支，避免分支重建丢失文案。
3. 变更清单新增或变化时，模型根据英文清单和对应已合并 PR 的标题、描述生成英文说明及对应中文。每项来源分配固定 ID，生成以工具或模块名为前缀的简洁条目，同一个 PR 中独立的修复点可以分别列出；来源顺序、分类和引用由代码保留。说明、来源文件、两份 Changelog 和两份 README 的版本摘要在同一个非强制推送的原子提交中更新。无需先单独提中文说明 PR。
4. 流水线显式触发发布分支的只读 CI，等待最终提交通过后，将双语说明同步到发布 PR 正文，再把 PR 改为可评审。模型、格式、校验或 CI 失败，以及提交并发变化，都会使 PR 保持草稿。
5. 审核最终文案、版本和检查结果，**决定发布时才合并发布 PR**。下一次 `main` 流水线创建版本标签和双语 GitHub Release，再从该标签触发 npm 发布。不合并发布 PR 就不会发布。

`GITHUB_TOKEN` 推送不能可靠触发后续流水线，所以 CI 和 npm 发布都使用显式触发。只有独立的 npm 发布任务申请 OIDC 权限。README 自动同步的是版本摘要；功能用法和示例仍需随业务 PR 更新。历史手写记录及先前版本说明会保留。

### 一次性配置发布说明模型

在仓库 **Settings → Secrets and variables → Actions** 配置：

| 类型           | 名称                     | 值                                                                 |
| -------------- | ------------------------ | ------------------------------------------------------------------ |
| Secret         | `RELEASE_NOTES_API_KEY`  | 现有 DeepSeek API Key；不要提交到代码或发布说明                    |
| Variable，可选 | `RELEASE_NOTES_BASE_URL` | 默认 `https://api.deepseek.com`，也可使用其他 OpenAI 兼容 Base URL |
| Variable，可选 | `RELEASE_NOTES_MODEL`    | 默认 `deepseek-flash`，可替换为接口实际支持的模型                  |

接口使用 OpenAI 兼容 Chat Completions 和 JSON 输出，不额外安装 SDK。DeepSeek 的调用费用由现有 API 账号承担。只有可信 `main` 的发版准备步骤接收模型密钥，普通 PR CI、预览包、邮件服务器运行时和 npm 发布任务都不接收它。模型输入仅包含公开变更清单及相关已合并 PR 的文字，不提供 GitHub 写令牌、邮箱凭据或工具执行能力。API 错误响应正文不会写入日志。

缺少配置、接口不可用、输出截断或结构不符时，发布 PR 保持草稿；不会把英文直接当成中文，也不会自动合并。配置完成后可运行 **Actions → Prepare release → Run workflow**（选择 `main`），或执行 `gh workflow run release-please.yml --ref main`。

### 审核与修改生成的说明

发布说明直接描述影响的工具或模块及具体变化，不重复提交标题，也不额外堆叠营销式标题和长段落。每条优先用一句话说明新增能力，或修复的触发场景及结果，工具名、参数等使用行内代码。同一 PR 的独立问题分开列出，不把同一个行为改写成多条近义文案。不加入未经来源支持的承诺、内部 CI 细节或凑字数的描述。

每个来源 ID 返回一到十个中英对应的条目，包含相同的工具、协议或模块标识。分类图标和来源引用由代码添加。只有具有唯一引用的来源才能拆分；无引用或引用不唯一时保持原有条目数量。两种语言必须覆盖相同来源顺序且模块标识对应。遗漏或调换来源、空条目、完全重复条目、模型自行添加的 URL 以及不安全格式，都会使准备流程失败。

PR 与 GitHub Release 按“中文列表、分隔线、英文列表”直接展开，使用带图标的分类标题和行内代码模块前缀。提交引用在关联关系核实后替换为 PR 链接，作者署名只取 GitHub 元数据；无法核实时保留提交引用。Release Please 的版本标题保留用于解析。两份 README 和 Changelog 继续各自展示对应语言。

见[排版示例](RELEASE_NOTES_EXAMPLE.md)，以已发布 2.2.0 的真实改动演示下一次发布的格式，不改写该版本。参考 [TDesign 1.21.1](https://github.com/Tencent/tdesign-vue-next/releases/tag/tdesign-vue-next%401.21.1) 的简洁模块条目、双语列表和贡献者署名，以及 [Ant Design 6.7.3](https://github.com/ant-design/ant-design/releases/tag/6.7.3) 对独立行为修复点和关联 PR 的呈现。

发布 PR 中会包含 `release-notes/X.Y.Z.json` 双语草稿缓存，以及 `release-notes/X.Y.Z.zh.md` 中文来源文件。来源标记绑定对应英文内容，用于一致性检查，**不代表已经通过人工审核**。自动检查只筛查条目、链接和基本中文字符，不能证明翻译准确，也不能验证模型描述的所有事实。

变更输入未变化时复用已生成说明，不重复调用模型。新缓存还记录生成中文时对应的英文指纹；即使中文 Markdown 文件缺失，修改英文也会触发重新翻译。加载缓存先检查安全性与来源引用，再刷新过期的双语对应关系；新译文必须保留英文已有的模块前缀，旧自由格式缓存继续兼容。重新运行、发布日期变化或仅改变列表格式不会要求重写中文；新增可发版提交改变清单时重新生成双语稿。快照会在重建分支前作为 Actions artifact 持久保存 90 天；失败重跑时，只从本仓库同一 `main` 工作流的可信运行中恢复，避免丢失已编辑的英文和中文。存在恢复记录但内容缺失或损坏时，流程会停止，不会继续重建分支。

PR 背景包含对应来源的提交/PR 引用，用于将说明和补充 PR 链接关联到实际改动。背景文字按最终完整请求预算选取，保留完整变更清单。模型输出不允许代码围栏、遗漏条目或额外链接；人工中文的补充链接保留在 Markdown 来源中，不写回严格校验的模型缓存。合成后的 PR 正文还会在提交文档前检查 GitHub 长度上限。CI 使用固定版本及校验和的 actionlint 验证全部工作流，覆盖 Node 测试无法检查的 Actions 上下文规则。

需要修正中文时，在发布 PR 的 `release-notes/X.Y.Z.zh.md` 中修改正文，保留首行来源标记，然后刷新 **Prepare release**；符合当前英文来源的修改会保留并同步。需要修改英文时，可编辑 JSON 缓存中的 `english` 正文，刷新流程会在输入未变化时保留英文并重新生成对应中文。最终仍需维护者审核这份 PR 的全部变化。

已有缓存以及历史手工维护且与英文对应的中文来源继续兼容，不要求为了新排版调用模型或重写旧版本。仅刷新中文时逐字保留已审阅英文。保留 `npm run --silent release:notes:zh -- X.Y.Z [英文 Changelog 路径]` 作为打印手工模板的备用命令；它不会覆盖文件，也不会自动翻译正文。不要分别编辑自动生成的 README 摘要和 Changelog 中文段落。

## 重试失败的发布

标签正确且 npm 尚未接受包时，修复外部配置后重跑失败任务，也可以从相同版本标签手动触发：

```bash
gh workflow run publish-npm.yml --ref v2.1.1
```

从分支手动触发会被拒绝。不要移动发布标签，也不要尝试重新发布已经存在的 npm 版本。网络中断导致结果不明确时，先检查 [npm 版本列表](https://www.npmjs.com/package/mcp-mail-server?activeTab=versions) 和 Actions 日志，再决定是否重试。
