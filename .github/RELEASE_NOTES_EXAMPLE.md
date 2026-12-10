# Release notes format preview

This example uses reviewed facts from 2.2.0 to illustrate the next-release format. It is a fixture, not a live model result, and does not change the published release.

### 🚀 新功能

- `create_draft`: 新增邮件草稿工具，支持将含附件和回复头的邮件保存到指定 IMAP 草稿箱，供发送前审核，无需 SMTP 连接。 [@mcgeezy](https://github.com/mcgeezy) ([#30](https://github.com/yunfeizhu/mcp-mail-server/pull/30))

### 🐞 问题修复

- `HTML`: 修复纯 HTML 草稿和回复引用在 `İ` 等 Unicode 字符后丢失正文的问题。 [@yunfeizhu](https://github.com/yunfeizhu) ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32))
- `IMAP`: 优先使用服务器声明的草稿和已发送目录，正确识别本地化目录名；不支持扩展时回退到普通 `LIST`。 [@yunfeizhu](https://github.com/yunfeizhu) ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32))

---

### 🚀 Features

- `create_draft`: Add support for saving messages with attachments and reply headers to a selected IMAP Drafts mailbox for review before sending, without an SMTP connection. [@mcgeezy](https://github.com/mcgeezy) ([#30](https://github.com/yunfeizhu/mcp-mail-server/pull/30))

### 🐞 Bug Fixes

- `HTML`: Fix text being lost after Unicode characters such as `İ` in HTML-only drafts and reply quotes. [@yunfeizhu](https://github.com/yunfeizhu) ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32))
- `IMAP`: Prefer server-advertised Drafts and Sent folders, including localized names, and fall back to plain `LIST` when the extension is unsupported. [@yunfeizhu](https://github.com/yunfeizhu) ([#32](https://github.com/yunfeizhu/mcp-mail-server/pull/32))
