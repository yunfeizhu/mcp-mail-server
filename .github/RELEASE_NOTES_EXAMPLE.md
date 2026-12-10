# Release notes format preview

This example uses the real changes from 2.2.0 to illustrate the next-release format. It is a reviewed fixture, not a live model result, and does not change the published 2.2.0 release.

### Features

- **Email drafts:** `create_draft` saves a composed message to the IMAP Drafts folder for review before sending, without an SMTP connection. It supports attachments, reply headers and an explicit `mailbox` override. ([#30](https://github.com/yunfeizhu/mcp-mail-server/pull/30), [8ae80f1](https://github.com/yunfeizhu/mcp-mail-server/commit/8ae80f105edff3ad9c57901f2b02a7a069ce36a1))

### Bug Fixes

- **Draft text and mailbox discovery:** HTML-only drafts and reply quotes retain text after Unicode characters such as `İ`. Drafts and Sent discovery prefers server-advertised special-use folders, including localized names, and falls back to plain `LIST` when the extension is unsupported. ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32), [9ed5f83](https://github.com/yunfeizhu/mcp-mail-server/commit/9ed5f83945f99cae07c0358357394483a156bb79))

<details>
<summary>简体中文</summary>

### 新功能

- **邮件草稿：** `create_draft` 可将撰写的邮件保存到 IMAP 草稿箱，供发送前审核，无需建立 SMTP 连接。支持附件、回复头及通过 `mailbox` 显式指定目录。 ([#30](https://github.com/yunfeizhu/mcp-mail-server/pull/30), [8ae80f1](https://github.com/yunfeizhu/mcp-mail-server/commit/8ae80f105edff3ad9c57901f2b02a7a069ce36a1))

### 修复

- **草稿正文与目录识别：** 修复纯 HTML 草稿和回复引用在 `İ` 等 Unicode 字符后丢失文本的问题。草稿与已发送目录优先采用服务器声明的特殊用途目录，支持本地化目录名；服务器不支持扩展时回退到普通 `LIST`。 ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32), [9ed5f83](https://github.com/yunfeizhu/mcp-mail-server/commit/9ed5f83945f99cae07c0358357394483a156bb79))

</details>

**Full Changelog**: [v2.1.3...v2.2.0](https://github.com/yunfeizhu/mcp-mail-server/compare/v2.1.3...v2.2.0)
