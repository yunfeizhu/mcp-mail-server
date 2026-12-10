const repo = 'https://github.com/yunfeizhu/mcp-mail-server';
export const draftCommit = `${repo}/commit/8ae80f105edff3ad9c57901f2b02a7a069ce36a1`;
export const fixCommit = `${repo}/commit/9ed5f83945f99cae07c0358357394483a156bb79`;
export const source = `### Features\n\n- add create_draft tool for saving IMAP drafts ([8ae80f1](${draftCommit}))\n\n### Bug Fixes\n\n- preserve Unicode bodies and detect special-use mailboxes ([9ed5f83](${fixCommit}))`;

// Reviewed facts from merged #30 and #32, not a live provider response or a published-release edit.
export const response = {
  changes: [
    {
      id: 'change-1',
      items: [
        {
          area: 'create_draft',
          english:
            'Add support for saving messages with attachments and reply headers to a selected IMAP Drafts mailbox for review before sending, without an SMTP connection.',
          chinese:
            '新增邮件草稿工具，支持将含附件和回复头的邮件保存到指定 IMAP 草稿箱，供发送前审核，无需 SMTP 连接。',
        },
      ],
    },
    {
      id: 'change-2',
      items: [
        {
          area: 'HTML',
          english:
            'Fix text being lost after Unicode characters such as `İ` in HTML-only drafts and reply quotes.',
          chinese: '修复纯 HTML 草稿和回复引用在 `İ` 等 Unicode 字符后丢失正文的问题。',
        },
        {
          area: 'IMAP',
          english:
            'Prefer server-advertised Drafts and Sent folders, including localized names, and fall back to plain `LIST` when the extension is unsupported.',
          chinese:
            '优先使用服务器声明的草稿和已发送目录，正确识别本地化目录名；不支持扩展时回退到普通 `LIST`。',
        },
      ],
    },
  ],
};

export const context = [
  { number: 30, title: 'Drafts', body: '', references: [draftCommit], author: 'mcgeezy' },
  { number: 32, title: 'Fixes', body: '', references: [fixCommit], author: 'yunfeizhu' },
];

export const changelog = (body: string) =>
  `# Changelog\n\n## [2.2.0](${repo}/compare/v2.1.3...v2.2.0) (2026-12-10)\n\n${body}\n\n## [2.1.3] - 2026-11-13\n\n- Old release\n`;
