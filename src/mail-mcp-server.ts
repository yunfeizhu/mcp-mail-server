import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import path from 'path';
import {
  type EmailMessage,
  type AttachmentData,
  DeleteMessageError,
  type MailboxInfo,
  PartialMoveError,
  SentAppendError,
} from './imap-client';
import { type EmailOptions, type RawMessageBuildResult } from './smtp-client';
import { EMAIL_CONFIG } from './config';
import { SerialTaskQueue } from './async-queue';
import { FileAccessPolicy } from './file-access-policy';
import { assertPlainFilename } from './path-policy';
import {
  type MessageRef,
  parseMailboxName,
  parseMessageRef,
  parseMoveMessageRef,
  parseUidBatch,
} from './message-ref';
import { MAIL_TOOLS, type MailToolName } from './tool-definitions';
import {
  type ContinueEmailThreadArgs,
  type CreateDraftArgs,
  type DeleteMessagesArgs,
  type DraftFolderError,
  type FindUnrepliedMessagesArgs,
  type GetMessagesArgs,
  type MoveMessagesArgs,
  type ReplyInfo,
  type ReplyToEmailArgs,
  type SearchMessagesArgs,
  type SendEmailArgs,
  type SentFolderError,
  type SentFolderSaveResult,
} from './mail-types';
import {
  applyDefaultHtmlStyle,
  appendQuotedOriginal,
  appendSignature,
  buildReplyRecipients,
  cleanReplySubject,
  ensureHtmlAlternative,
  htmlToPlainText,
} from './mail-utils';
import { MailSearchService } from './search-service';
import { MailConnectionManager } from './mail-connection-manager';

const { version: packageVersion } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

export class MailMCPServer {
  private server: McpServer;
  private readonly toolQueue = new SerialTaskQueue();
  private readonly fileAccessPolicy = new FileAccessPolicy(EMAIL_CONFIG.FILES);
  private readonly connections = new MailConnectionManager();
  private readonly searchService: MailSearchService;
  private shutdownPromise: Promise<void> | null = null;

  private formatError(error: unknown, context: string): string {
    return `${context}: ${error instanceof Error ? error.message : String(error)}`;
  }

  constructor(options: { registerProcessHandlers?: boolean } = {}) {
    // 验证配置
    this.validateConfig();
    this.searchService = new MailSearchService({
      ensureIMAPConnection: () => this.connections.ensure(true, false),
      getIMAPClient: () => this.connections.imap,
      findSentMailbox: () => this.connections.findSentMailbox(),
      maxBodyCharacters: EMAIL_CONFIG.FILES.maxBodyCharacters,
      maxResponseCharacters: EMAIL_CONFIG.FILES.maxResponseCharacters,
      maxSearchCandidates: EMAIL_CONFIG.FILES.maxSearchCandidates,
      maxSearchHeaderBytes: EMAIL_CONFIG.FILES.maxSearchHeaderBytes,
    });
    this.server = new McpServer({
      name: 'mcp-mail',
      version: packageVersion,
    });

    this.setupToolHandlers();
    if (options.registerProcessHandlers !== false) this.setupErrorHandling();
  }

  private setupErrorHandling(): void {
    this.server.server.onerror = error => console.error('[MCP Error]', error);
    const shutdownAndExit = (reason: string) => {
      console.error(`[MCP] Shutting down: ${reason}`);
      void this.shutdown().finally(() => process.exit(0));
    };
    process.once('SIGINT', () => shutdownAndExit('SIGINT'));
    process.once('SIGTERM', () => shutdownAndExit('SIGTERM'));
    process.once('SIGHUP', () => shutdownAndExit('SIGHUP'));
    process.stdin.once('end', () => shutdownAndExit('stdin closed'));
  }

  private shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.shutdownPromise = (async () => {
        await this.connections.disconnectAll();
        await this.server.close();
      })();
    }
    return this.shutdownPromise;
  }

  private setupToolHandlers(): void {
    for (const tool of MAIL_TOOLS) {
      this.server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        },
        async (args: unknown): Promise<CallToolResult> =>
          this.toolQueue.run(async () => {
            try {
              return await this.executeTool(tool.name, args as unknown as Record<string, unknown>);
            } catch (error) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `Error: ${error instanceof Error ? error.message : String(error)}`,
                  },
                ],
                isError: true,
              };
            }
          }),
      );
    }
  }

  private async executeTool(
    name: MailToolName,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    switch (name) {
      case 'check_connection':
        return await this.handleCheckConnection();
      case 'list_mailboxes':
        return await this.handleListMailboxes();
      case 'search_messages':
        return await this.searchService.searchMessages(args as unknown as SearchMessagesArgs);
      case 'find_unreplied_messages':
        return await this.searchService.findUnrepliedMessages(
          args as unknown as FindUnrepliedMessagesArgs,
        );
      case 'get_messages':
        return await this.handleGetMessages(args as unknown as GetMessagesArgs);
      case 'get_message':
        return await this.handleGetMessage(args);
      case 'delete_message':
        return await this.handleDeleteMessage(args);
      case 'move_message':
        return await this.handleMoveMessage(args);
      case 'move_messages':
        return await this.handleMoveMessages(args as unknown as MoveMessagesArgs);
      case 'delete_messages':
        return await this.handleDeleteMessages(args as unknown as DeleteMessagesArgs);
      case 'save_attachment':
        return await this.handleSaveAttachment(args);
      case 'send_email':
        return await this.handleSendEmail(args as unknown as SendEmailArgs);
      case 'reply_to_email':
        return await this.handleReplyToEmail(args as unknown as ReplyToEmailArgs);
      case 'continue_email_thread':
        return await this.handleContinueEmailThread(args as unknown as ContinueEmailThreadArgs);
      case 'create_draft':
        return await this.handleCreateDraft(args as unknown as CreateDraftArgs);
      default: {
        const exhaustiveName: never = name;
        throw new Error(`Unknown tool: ${exhaustiveName}`);
      }
    }
  }

  private async openMessageRef(ref: MessageRef, readOnly: boolean): Promise<MailboxInfo> {
    const mailboxInfo = await this.connections.imap.openBox(ref.mailbox, readOnly);
    if (ref.uidValidity !== undefined && mailboxInfo.uidvalidity !== ref.uidValidity) {
      throw new Error(
        `Mailbox UIDVALIDITY changed for ${ref.mailbox}: expected ${ref.uidValidity}, got ${mailboxInfo.uidvalidity}. Refresh the message reference before retrying.`,
      );
    }
    return mailboxInfo;
  }

  private async getMessageByRef(ref: MessageRef, readOnly: boolean = true): Promise<EmailMessage> {
    await this.openMessageRef(ref, readOnly);
    return this.connections.imap.getMessage(ref.uid);
  }

  private messageForResponse<T extends EmailMessage>(
    message: T,
    budget?: { used: number; limit: number },
  ): T & { textTruncated?: boolean; htmlTruncated?: boolean } {
    const result = { ...message } as T & { textTruncated?: boolean; htmlTruncated?: boolean };
    const limit = EMAIL_CONFIG.FILES.maxBodyCharacters;
    if (result.text && result.text.length > limit) {
      result.text = `${result.text.slice(0, limit)}\n\n[truncated]`;
      result.textTruncated = true;
    }
    if (result.html && result.html.length > limit) {
      result.html = `${result.html.slice(0, limit)}<!-- truncated -->`;
      result.htmlTruncated = true;
    }
    if (budget) {
      const bodyCharacters = (result.text?.length || 0) + (result.html?.length || 0);
      const nextUsed = budget.used + bodyCharacters;
      if (nextUsed > budget.limit) {
        throw new Error(
          `Response bodies would contain ${nextUsed} characters, exceeding MAIL_MAX_RESPONSE_CHARACTERS=${budget.limit}. Request fewer messages or retrieve them individually.`,
        );
      }
      budget.used = nextUsed;
    }
    return result;
  }

  private createResponseBudget(): { used: number; limit: number } {
    return { used: 0, limit: EMAIL_CONFIG.FILES.maxResponseCharacters };
  }

  private validateOutgoingContent(text?: string, html?: string): void {
    const limit = EMAIL_CONFIG.FILES.maxBodyCharacters;
    if (text && text.length > limit) {
      throw new Error(`Text body exceeds the configured limit of ${limit} characters`);
    }
    if (html && html.length > limit) {
      throw new Error(`HTML body exceeds the configured limit of ${limit} characters`);
    }
  }

  private async handleListMailboxes(): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    try {
      const boxes = await this.connections.imap.getBoxes();

      // 处理循环引用，创建一个简化的邮箱列表
      const processMailbox = (box: any, path: string = '', visited = new Set()): any => {
        if (visited.has(box)) {
          return { name: path, circular: true };
        }

        visited.add(box);

        const result: any = {
          name: path,
          attribs: box.attribs || [],
          delimiter: box.delimiter || '.',
          selectable: !box.attribs?.some(
            (attribute: unknown) => String(attribute).toLowerCase() === '\\noselect',
          ),
        };

        if (box.children && Object.keys(box.children).length > 0) {
          result.children = {};
          for (const [childName, childBox] of Object.entries(box.children)) {
            const childPath = path ? `${path}${box.delimiter || '.'}${childName}` : childName;
            result.children[childName] = processMailbox(childBox, childPath, new Set(visited));
          }
        }

        visited.delete(box);
        return result;
      };

      const processedBoxes: any = {};
      for (const [boxName, boxData] of Object.entries(boxes)) {
        processedBoxes[boxName] = processMailbox(boxData, boxName);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(processedBoxes, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to list mailboxes'), { cause: error });
    }
  }

  private async handleGetMessages(args: GetMessagesArgs): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const uids = args.uids;
    if (!Array.isArray(uids) || uids.some(uid => !Number.isInteger(uid) || uid <= 0)) {
      throw new Error('uids must be an array of positive integers');
    }
    if (uids.length === 0 || uids.length > 50)
      throw new Error('uids must contain between 1 and 50 entries');
    if (new Set(uids).size !== uids.length) throw new Error('uids must not contain duplicates');
    if (args.markSeen !== undefined && typeof args.markSeen !== 'boolean') {
      throw new Error('markSeen must be a boolean');
    }

    const ref = parseMessageRef({
      mailbox: args.mailbox,
      uid: uids[0],
      uidValidity: args.uidValidity,
    });

    const markSeen = args.markSeen || false;

    try {
      await this.openMessageRef(ref, !markSeen);
      await this.connections.imap.assertUIDsExist(uids);
      const messages: EmailMessage[] = [];
      const responseBudget = this.createResponseBudget();
      for (const uid of uids) {
        const fetched = await this.connections.imap.fetchMessages([uid], { markSeen });
        if (fetched.length === 0) {
          throw new Error(`Message with UID ${uid} not found in mailbox ${ref.mailbox}`);
        }
        messages.push(...fetched.map(message => this.messageForResponse(message, responseBudget)));
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(messages, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to get messages'), { cause: error });
    }
  }

  private async handleGetMessage(args: any): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const ref = parseMessageRef(args);
    if (args.markSeen !== undefined && typeof args.markSeen !== 'boolean') {
      throw new Error('markSeen must be a boolean');
    }
    const markSeen = args.markSeen || false;

    try {
      await this.openMessageRef(ref, !markSeen);
      const messages = await this.connections.imap.fetchMessages([ref.uid], { markSeen });
      if (messages.length === 0) {
        throw new Error(`Message with UID ${ref.uid} not found in mailbox ${ref.mailbox}`);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              this.messageForResponse(messages[0], this.createResponseBudget()),
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to get message'), { cause: error });
    }
  }

  private async handleDeleteMessage(args: any): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const ref = parseMessageRef(args);
    let mailboxInfo: MailboxInfo | undefined;

    try {
      mailboxInfo = await this.openMessageRef(ref, false);
      await this.connections.imap.deleteMessage(ref.uid, mailboxInfo.uidvalidity);

      return {
        content: [
          {
            type: 'text',
            text: `Message ${ref.mailbox}/UID ${ref.uid} deleted successfully`,
          },
        ],
      };
    } catch (error) {
      if (error instanceof DeleteMessageError) {
        const response = {
          deleted: false,
          partial: error.outcome === 'unknown' || error.sourceDeletedFlag === true,
          outcome: error.outcome,
          stage: error.stage,
          sourceState: error.sourceState,
          sourceDeletedFlag: error.sourceDeletedFlag,
          sourceMailbox: ref.mailbox,
          sourceUid: ref.uid,
          sourceUidValidity: mailboxInfo?.uidvalidity,
          error: this.redactDiagnosticMessage(error.message),
          note:
            error.outcome === 'unknown'
              ? 'The server connection failed before deletion could be confirmed. Refresh the mailbox reference before deciding whether to retry.'
              : error.sourceDeletedFlag
                ? 'The message still exists with the \\Deleted flag set. Inspect it before any later expunge or retry.'
                : 'The message still exists and is not marked deleted; the permanent deletion did not complete.',
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
          isError: true,
        };
      }
      throw new Error(this.formatError(error, 'Failed to delete message'), { cause: error });
    }
  }

  private async handleMoveMessage(args: unknown): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const ref = parseMoveMessageRef(args);
    let sourceMailboxInfo: MailboxInfo | undefined;

    try {
      sourceMailboxInfo = await this.openMessageRef(ref, false);
      const result = await this.connections.imap.moveMessage(ref.uid, ref.targetMailbox);
      const response: Record<string, unknown> = {
        moved: true,
        sourceMailbox: ref.mailbox,
        sourceUid: ref.uid,
        sourceUidValidity: sourceMailboxInfo.uidvalidity,
        targetMailbox: ref.targetMailbox,
      };

      if (result.destinationUid !== undefined) {
        const destinationReference = await this.refreshDestinationReference(
          ref.targetMailbox,
          result.destinationUid,
        );
        Object.assign(response, destinationReference);
        if (destinationReference.destinationReferenceError) {
          response.note =
            'The message was moved, but the destination UIDVALIDITY could not be refreshed. Search the target mailbox before using the destination UID.';
        }
      } else {
        response.note =
          'The server did not return a destination UID. Search the target mailbox to refresh the message reference.';
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    } catch (error) {
      if (error instanceof PartialMoveError) {
        const destinationReference =
          error.destinationUid === undefined
            ? {}
            : await this.refreshDestinationReference(ref.targetMailbox, error.destinationUid);
        const response = {
          moved: false,
          partial: true,
          copySucceeded: error.copyOutcome === 'succeeded',
          copyOutcome: error.copyOutcome,
          sourceState: error.sourceState,
          sourceDeletedFlag: error.sourceDeletedFlag,
          sourceMailbox: ref.mailbox,
          sourceUid: ref.uid,
          sourceUidValidity: sourceMailboxInfo?.uidvalidity,
          targetMailbox: ref.targetMailbox,
          ...destinationReference,
          error: this.redactDiagnosticMessage(error.message),
          note:
            error.copyOutcome === 'unknown'
              ? 'The IMAP connection ended before the move or copy command could be confirmed. Do not retry blindly; refresh and inspect both mailboxes first.'
              : error.destinationUid === undefined
                ? 'A destination copy was created, but the server did not return its UID and source cleanup failed. Do not retry blindly; search the target mailbox and inspect the source first.'
                : 'A destination copy was created, but source cleanup failed or could not be confirmed. Do not retry blindly; inspect both mailboxes first to avoid duplicate copies.',
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
          isError: true,
        };
      }
      throw new Error(this.formatError(error, 'Failed to move message'), { cause: error });
    }
  }

  /**
   * Move several messages out of one mailbox in a single call.
   *
   * IMAP offers no atomic multi-message MOVE, so each UID is moved on its own
   * and reported on its own; one failure never aborts the remaining UIDs.
   *
   * Re-select the source read-write and check the batch's initial UIDVALIDITY
   * before each move: failure recovery can leave it read-only, unselected, or
   * in a new UIDVALIDITY epoch. Refresh the destination only after the loop,
   * because selecting it earlier would redirect later moves.
   */
  private async handleMoveMessages(args: MoveMessagesArgs): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const uids = parseUidBatch(args.uids);
    // Validate the mailbox pair and each UID up front so a bad request fails
    // before anything has been moved.
    const firstRef = parseMoveMessageRef({
      mailbox: args.mailbox,
      uid: uids[0],
      uidValidity: args.uidValidity,
      targetMailbox: args.targetMailbox,
    });
    const { mailbox, targetMailbox } = firstRef;

    const sourceMailboxInfo = await this.openMessageRef(firstRef, false);

    type MoveOutcome = {
      uid: number;
      moved: boolean;
      destinationUid?: number;
      partial?: boolean;
      copyOutcome?: string;
      sourceState?: unknown;
      sourceDeletedFlag?: boolean;
      error?: string;
    };

    const results: MoveOutcome[] = [];

    for (const uid of uids) {
      try {
        await this.openMessageRef(
          { mailbox, uid, uidValidity: sourceMailboxInfo.uidvalidity },
          false,
        );
        const result = await this.connections.imap.moveMessage(uid, targetMailbox);
        results.push({ uid, moved: true, destinationUid: result.destinationUid });
      } catch (error) {
        if (error instanceof PartialMoveError) {
          results.push({
            uid,
            moved: false,
            partial: true,
            copyOutcome: error.copyOutcome,
            sourceState: error.sourceState,
            sourceDeletedFlag: error.sourceDeletedFlag,
            destinationUid: error.destinationUid,
            error: this.redactDiagnosticMessage(error.message),
          });
          continue;
        }
        results.push({
          uid,
          moved: false,
          error: this.redactDiagnosticMessage(
            error instanceof Error ? error.message : String(error),
          ),
        });
      }
    }

    const movedUids = results.filter(entry => entry.moved).map(entry => entry.uid);
    const failed = results.filter(entry => !entry.moved);
    const partialUids = failed.filter(entry => entry.partial).map(entry => entry.uid);

    const response: Record<string, unknown> = {
      sourceMailbox: mailbox,
      sourceUidValidity: sourceMailboxInfo.uidvalidity,
      targetMailbox,
      requestedCount: uids.length,
      movedCount: movedUids.length,
      failedCount: failed.length,
      movedUids,
      results,
    };

    // One refresh after the loop; selecting the target here is safe.
    if (movedUids.length > 0) {
      const anyDestinationUid = results.find(
        entry => entry.moved && entry.destinationUid !== undefined,
      )?.destinationUid;
      if (anyDestinationUid !== undefined) {
        const destinationReference = await this.refreshDestinationReference(
          targetMailbox,
          anyDestinationUid,
        );
        if (destinationReference.destinationUidValidity !== undefined) {
          response.destinationUidValidity = destinationReference.destinationUidValidity;
        }
        if (destinationReference.destinationReferenceError !== undefined) {
          response.destinationReferenceError = destinationReference.destinationReferenceError;
        }
      } else {
        response.note =
          'The server did not return destination UIDs. Search the target mailbox to refresh message references.';
      }
    }

    if (partialUids.length > 0) {
      response.note =
        `Some messages reported an unconfirmed move (UIDs ${partialUids.join(', ')}). ` +
        'Do not retry those blindly; inspect both mailboxes first to avoid duplicate copies.';
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
      ...(failed.length > 0 ? { isError: true as const } : {}),
    };
  }

  /**
   * Permanently delete several messages from one mailbox in a single call.
   *
   * Each UID is expunged on its own and reported on its own; one failure never
   * aborts the remaining UIDs. Re-select the explicit source and check the
   * batch's initial UIDVALIDITY before each deletion, since failure recovery
   * can clear or change the selected mailbox state.
   */
  private async handleDeleteMessages(args: DeleteMessagesArgs): Promise<CallToolResult> {
    await this.connections.ensure(true, false);

    const uids = parseUidBatch(args.uids);
    const firstRef = parseMessageRef({
      mailbox: args.mailbox,
      uid: uids[0],
      uidValidity: args.uidValidity,
    });

    const mailboxInfo = await this.openMessageRef(firstRef, false);

    type DeleteOutcome = {
      uid: number;
      deleted: boolean;
      partial?: boolean;
      outcome?: string;
      stage?: string;
      sourceState?: unknown;
      sourceDeletedFlag?: boolean;
      error?: string;
    };

    const results: DeleteOutcome[] = [];

    for (const uid of uids) {
      try {
        await this.openMessageRef(
          { mailbox: firstRef.mailbox, uid, uidValidity: mailboxInfo.uidvalidity },
          false,
        );
        await this.connections.imap.deleteMessage(uid, mailboxInfo.uidvalidity);
        results.push({ uid, deleted: true });
      } catch (error) {
        if (error instanceof DeleteMessageError) {
          results.push({
            uid,
            deleted: false,
            partial: error.outcome === 'unknown' || error.sourceDeletedFlag === true,
            outcome: error.outcome,
            stage: error.stage,
            sourceState: error.sourceState,
            sourceDeletedFlag: error.sourceDeletedFlag,
            error: this.redactDiagnosticMessage(error.message),
          });
          continue;
        }
        results.push({
          uid,
          deleted: false,
          error: this.redactDiagnosticMessage(
            error instanceof Error ? error.message : String(error),
          ),
        });
      }
    }

    const deletedUids = results.filter(entry => entry.deleted).map(entry => entry.uid);
    const failed = results.filter(entry => !entry.deleted);
    const partialUids = failed.filter(entry => entry.partial).map(entry => entry.uid);

    const response: Record<string, unknown> = {
      sourceMailbox: firstRef.mailbox,
      sourceUidValidity: mailboxInfo.uidvalidity,
      requestedCount: uids.length,
      deletedCount: deletedUids.length,
      failedCount: failed.length,
      deletedUids,
      results,
    };

    if (partialUids.length > 0) {
      response.note =
        `Some messages reported an unconfirmed deletion (UIDs ${partialUids.join(', ')}). ` +
        'Refresh the mailbox reference and inspect those messages before retrying.';
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
      ...(failed.length > 0 ? { isError: true as const } : {}),
    };
  }

  private async refreshDestinationReference(
    targetMailbox: string,
    destinationUid: number,
  ): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = { destinationUid };
    try {
      const targetMailboxInfo = await this.connections.imap.openBox(targetMailbox, true);
      result.destinationUidValidity = targetMailboxInfo.uidvalidity;
    } catch (error) {
      result.destinationReferenceError = this.redactDiagnosticMessage(
        error instanceof Error ? error.message : String(error),
      );
    }
    return result;
  }

  private async handleSaveAttachment(args: any): Promise<CallToolResult> {
    const ref = parseMessageRef(args);
    const savePath = args.savePath;
    const attachmentIndex = args.attachmentIndex;
    const attachmentFilename = args.attachmentFilename;
    const saveAs = args.saveAs;
    const returnBase64 = args.returnBase64 || false;

    if (typeof savePath !== 'string' || !savePath) {
      throw new Error('savePath must be a non-empty string');
    }
    if (!path.isAbsolute(savePath)) {
      throw new Error('savePath must be an absolute path');
    }
    if (attachmentIndex !== undefined && attachmentFilename !== undefined) {
      throw new Error('attachmentIndex and attachmentFilename are mutually exclusive');
    }
    if (
      attachmentFilename !== undefined &&
      (typeof attachmentFilename !== 'string' || attachmentFilename.length === 0)
    ) {
      throw new Error('attachmentFilename must be a non-empty string');
    }
    if (saveAs !== undefined) assertPlainFilename(saveAs, 'saveAs');
    await this.connections.ensure(true, false);

    try {
      const message = await this.getMessageByRef(ref);
      if (message.size !== null && message.size > EMAIL_CONFIG.FILES.maxAttachmentBytes) {
        throw new Error(
          `Message size ${message.size} exceeds the configured attachment processing limit of ${EMAIL_CONFIG.FILES.maxAttachmentBytes} bytes`,
        );
      }

      // 获取附件内容
      const allAttachments = await this.connections.imap.fetchMessageAttachments(
        ref.uid,
        EMAIL_CONFIG.FILES.maxAttachmentBytes,
      );

      if (allAttachments.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  uid: ref.uid,
                  sourceMailbox: ref.mailbox,
                  note: 'This email has no attachments.',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      // 筛选要保存的附件
      let attachmentsToSave: AttachmentData[];
      if (attachmentIndex !== undefined) {
        if (
          !Number.isInteger(attachmentIndex) ||
          attachmentIndex < 0 ||
          attachmentIndex >= allAttachments.length
        ) {
          throw new Error(
            `Invalid attachmentIndex: ${attachmentIndex}. Valid range: 0-${allAttachments.length - 1}`,
          );
        }
        attachmentsToSave = [allAttachments[attachmentIndex]];
      } else if (attachmentFilename !== undefined) {
        const matchingAttachments = allAttachments.filter(
          attachment => attachment.filename === attachmentFilename,
        );
        if (matchingAttachments.length === 0) {
          throw new Error(`Attachment filename not found: ${JSON.stringify(attachmentFilename)}`);
        }
        if (matchingAttachments.length > 1) {
          throw new Error(
            `Multiple attachments are named ${JSON.stringify(attachmentFilename)}; use attachmentIndex to select one`,
          );
        }
        attachmentsToSave = matchingAttachments;
      } else {
        attachmentsToSave = allAttachments;
      }

      if (saveAs !== undefined) {
        if (attachmentsToSave.length !== 1) {
          throw new Error(
            'saveAs requires exactly one attachment; select it with attachmentIndex or attachmentFilename',
          );
        }
        const originalExtension = path.extname(attachmentsToSave[0].filename).toLowerCase();
        if (path.extname(saveAs).toLowerCase() !== originalExtension) {
          throw new Error(
            `saveAs must keep the original file extension: ${JSON.stringify(originalExtension)}`,
          );
        }
      }

      for (const att of attachmentsToSave) {
        if (att.size > EMAIL_CONFIG.FILES.maxAttachmentBytes) {
          throw new Error(
            `Attachment ${att.filename} exceeds the configured limit of ${EMAIL_CONFIG.FILES.maxAttachmentBytes} bytes`,
          );
        }
        if (returnBase64 && att.size > EMAIL_CONFIG.FILES.maxBase64Bytes) {
          throw new Error(
            `Attachment ${att.filename} is too large to return as base64 (limit: ${EMAIL_CONFIG.FILES.maxBase64Bytes} bytes)`,
          );
        }
      }

      const savedFiles: Array<{
        index: number;
        filename: string;
        contentType: string;
        size: number;
        savedPath: string;
        base64?: string;
      }> = [];

      for (const att of attachmentsToSave) {
        try {
          // Build the optional response payload before creating the file so a
          // Base64 allocation failure cannot leave an unreported file behind.
          const base64 = returnBase64 ? att.content.toString('base64') : undefined;
          const targetPath = await this.fileAccessPolicy.writeNewFile(
            savePath,
            saveAs ?? att.filename,
            att.content,
          );
          console.error(`[Attachment] Saved: ${targetPath} (${att.size} bytes)`);

          savedFiles.push({
            index: att.index,
            filename: att.filename,
            contentType: att.contentType,
            size: att.size,
            savedPath: targetPath,
            ...(base64 === undefined ? {} : { base64 }),
          });
        } catch (error) {
          const responseData = {
            uid: ref.uid,
            sourceMailbox: ref.mailbox,
            uidValidity: message.uidValidity,
            subject: message.subject,
            totalAttachments: allAttachments.length,
            requestedCount: attachmentsToSave.length,
            savedCount: savedFiles.length,
            savedFiles,
            partial: savedFiles.length > 0,
            failedAttachment: {
              index: att.index,
              filename: att.filename,
              contentType: att.contentType,
              size: att.size,
            },
            error: this.redactDiagnosticMessage(
              error instanceof Error ? error.message : String(error),
            ),
            note:
              savedFiles.length > 0
                ? 'Some attachments were saved before a later write failed. Inspect savedFiles before retrying to avoid duplicate files.'
                : 'No attachment was saved.',
          };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(responseData, null, 2) }],
            isError: true,
          };
        }
      }

      const responseData = {
        uid: ref.uid,
        sourceMailbox: ref.mailbox,
        uidValidity: message.uidValidity,
        subject: message.subject,
        totalAttachments: allAttachments.length,
        savedCount: savedFiles.length,
        savedFiles,
        note: `Successfully saved ${savedFiles.length} attachment(s) to ${savePath}`,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(responseData, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to save attachment'), { cause: error });
    }
  }

  private async handleCheckConnection(): Promise<CallToolResult> {
    const checks = await this.connections.connectAll();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              checks,
              ...this.connections.getStatus(),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  private async handleSendEmail(args: SendEmailArgs): Promise<CallToolResult> {
    if (!args || typeof args.to !== 'string' || !args.to.trim()) {
      throw new Error('to must be a non-empty string');
    }
    if (typeof args.subject !== 'string' || !args.subject.trim()) {
      throw new Error('subject must be a non-empty string');
    }

    if (!args.text && !args.html) {
      throw new Error('Either text or html content is required');
    }

    const signedContent = ensureHtmlAlternative(
      appendSignature(args.text, args.html, args.signature),
    );
    const emailOptions: EmailOptions = {
      to: args.to.trim(),
      subject: args.subject,
      text: signedContent.text,
      html: applyDefaultHtmlStyle(signedContent.html),
      cc: args.cc?.trim() || undefined,
      bcc: args.bcc?.trim() || undefined,
    };

    this.validateOutgoingContent(emailOptions.text, emailOptions.html);
    await this.connections.ensure(false, true);

    emailOptions.attachments = await this.readOutgoingAttachments(args.attachments);

    try {
      const result = await this.connections.smtp.sendMail(emailOptions);

      // 尝试保存已发送邮件到发件箱
      const sentFolderResult = await this.saveSentMessage(emailOptions, result.messageId);

      const responseWithSentInfo = {
        ...result,
        sentFolderSaved: sentFolderResult.saved,
        sentFolder: sentFolderResult.mailbox,
        sentFolderError: sentFolderResult.error,
        note: sentFolderResult.saved
          ? 'Email sent successfully and saved to sent folder'
          : 'Email sent successfully (note: could not save to sent folder)',
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(responseWithSentInfo, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to send email'), { cause: error });
    }
  }

  /** Send a threaded reply, keeping authored content intact while bounding the final styled quote. */
  private async handleReplyToEmail(args: ReplyToEmailArgs): Promise<CallToolResult> {
    const originalRef = parseMessageRef(args, 'originalUid');
    const originalUid = originalRef.uid;
    const replyText = args.text;
    const replyHtml = args.html;
    const replyToAll = args.replyToAll || false;
    const includeOriginal = args.includeOriginal !== false; // 默认为true

    if (!args.text && !args.html) {
      throw new Error('Either text or html content is required');
    }
    await this.connections.ensure(true, true);
    try {
      console.error(`[Reply] Fetching original message: ${originalRef.mailbox}/UID ${originalUid}`);
      const originalMessage = await this.getMessageByRef(originalRef);

      const recipients = buildReplyRecipients(
        originalMessage.from,
        originalMessage.replyTo,
        originalMessage.to,
        originalMessage.cc,
        [EMAIL_CONFIG.ACCOUNT.emailAddress, EMAIL_CONFIG.IMAP.username, EMAIL_CONFIG.SMTP.username],
        replyToAll,
      );
      const toRecipients = recipients.to;
      const ccRecipients = recipients.cc;
      if (toRecipients.length === 0) {
        throw new Error('Could not determine a reply recipient from the original message');
      }

      // 构建主题（添加Re:前缀）
      const subject = `Re: ${cleanReplySubject(originalMessage.subject || '')}`;

      // 构建回复内容
      const signedReply = ensureHtmlAlternative(
        appendSignature(replyText, replyHtml, args.signature),
      );
      this.validateOutgoingContent(signedReply.text, applyDefaultHtmlStyle(signedReply.html));
      let finalText: string | undefined = signedReply.text;
      let finalHtml: string | undefined = applyDefaultHtmlStyle(signedReply.html);

      if (includeOriginal && originalMessage) {
        const originalDate = originalMessage.date
          ? new Date(originalMessage.date).toLocaleString()
          : 'Unknown Date';
        const originalFromDisplay = originalMessage.from || 'Unknown Sender';
        const replyContent = appendQuotedOriginal(
          signedReply,
          originalMessage.text,
          originalMessage.html,
          originalDate,
          originalFromDisplay,
          EMAIL_CONFIG.FILES.maxBodyCharacters,
          html => applyDefaultHtmlStyle(html)!,
        );
        finalText = replyContent.text;
        finalHtml = replyContent.html;
      }

      this.validateOutgoingContent(finalText, finalHtml);

      // 构建邮件选项
      const emailOptions: EmailOptions = {
        to: toRecipients,
        cc: ccRecipients.length > 0 ? ccRecipients : undefined,
        subject: subject,
        text: finalText,
        html: finalHtml,
        inReplyTo: originalMessage.messageId,
        references: originalMessage.messageId
          ? [...(originalMessage.references || []), originalMessage.messageId]
          : originalMessage.references,
      };

      // 发送回复邮件
      console.error(
        `[Reply] Sending reply to: ${toRecipients.join(', ')}${ccRecipients.length > 0 ? ` (CC: ${ccRecipients.join(', ')})` : ''}`,
      );
      const result = await this.connections.smtp.sendMail(emailOptions);

      // 尝试保存已发送的回复邮件到发件箱
      const sentFolderResult = await this.saveSentMessage(emailOptions, result.messageId);

      const replyInfo: ReplyInfo = {
        originalUid: originalUid,
        sourceMailbox: originalRef.mailbox,
        uidValidity: originalMessage.uidValidity,
        originalFrom: originalMessage.from,
        originalSubject: originalMessage.subject,
        replyToAll: replyToAll,
        includeOriginal: includeOriginal,
        recipients: {
          to: toRecipients,
          cc: ccRecipients.length > 0 ? ccRecipients : undefined,
        },
      };

      const responseData = {
        ...result,
        replyInfo,
        sentFolderSaved: sentFolderResult.saved,
        sentFolder: sentFolderResult.mailbox,
        sentFolderError: sentFolderResult.error,
        note: sentFolderResult.saved
          ? 'Reply sent successfully and saved to sent folder'
          : 'Reply sent successfully (note: could not save to sent folder)',
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(responseData, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new Error(this.formatError(error, 'Failed to reply to email'), { cause: error });
    }
  }

  private async handleContinueEmailThread(args: ContinueEmailThreadArgs): Promise<CallToolResult> {
    if (!args.text && !args.html) {
      throw new Error('Either text or html content is required');
    }

    const latest = await this.searchService.findLatestSentMessage({
      subject: args.subject,
      recipient: args.recipient,
      since: args.since,
    });
    if (!latest) {
      throw new Error(
        `No sent message has the exact normalized subject "${args.subject.trim()}"${args.recipient ? ` for recipient ${args.recipient.trim()}` : ''}`,
      );
    }
    if (!latest.messageId) {
      throw new Error(
        `The latest matching sent message ${latest.sourceMailbox}/UID ${latest.uid} has no Message-ID and cannot be continued safely`,
      );
    }

    return this.handleReplyToEmail({
      mailbox: latest.sourceMailbox,
      originalUid: latest.uid,
      uidValidity: latest.uidValidity,
      text: args.text,
      html: args.html,
      signature: args.signature,
      replyToAll: args.replyToAll !== false,
      includeOriginal: args.includeOriginal !== false,
    });
  }

  private async readOutgoingAttachments(
    filePaths?: string[],
  ): Promise<Array<{ filename: string; content: Buffer; contentType?: string }> | undefined> {
    if (!filePaths || filePaths.length === 0) {
      return undefined;
    }

    const attachmentList: Array<{ filename: string; content: Buffer; contentType?: string }> = [];
    let totalAttachmentBytes = 0;
    for (const filePath of filePaths) {
      try {
        const allowedFile = await this.fileAccessPolicy.readAttachmentFile(filePath);
        totalAttachmentBytes += allowedFile.size;
        if (totalAttachmentBytes > EMAIL_CONFIG.FILES.maxAttachmentBytes) {
          throw new Error(
            `Total attachment size exceeds the configured limit of ${EMAIL_CONFIG.FILES.maxAttachmentBytes} bytes`,
          );
        }
        attachmentList.push({
          filename: path.basename(allowedFile.path),
          content: allowedFile.content,
        });
      } catch (error) {
        throw new Error(
          `Failed to read attachment file: ${filePath} - ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    return attachmentList;
  }

  private validateOptionalDraftHeader(
    value: unknown,
    fieldName: string,
    allowEmpty = false,
  ): string | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new Error(`${fieldName} must be a single-line string when provided`);
    }
    if (!allowEmpty && !value.trim()) {
      throw new Error(`${fieldName} must be a non-empty string when provided`);
    }
    return allowEmpty ? value : value.trim();
  }

  private async buildDraftRawMessage(
    args: CreateDraftArgs,
    finalText: string | undefined,
    finalHtml: string | undefined,
    explicitMailbox: string | undefined,
  ): Promise<RawMessageBuildResult | CallToolResult> {
    const attachments = await this.readOutgoingAttachments(args.attachments);
    const emailOptions: EmailOptions = {
      to: args.to?.trim(),
      cc: args.cc?.trim(),
      bcc: args.bcc?.trim(),
      subject: args.subject,
      text: finalText,
      html: finalHtml,
      inReplyTo: args.inReplyTo?.trim(),
      references: args.references?.map(ref => ref.trim()),
      attachments,
    };

    try {
      return await this.connections.buildRawMessageWithInfo(emailOptions);
    } catch (error) {
      return this.draftFolderFailureResult(
        'build',
        'RAW_MESSAGE_BUILD_FAILED',
        'Could not build the raw MIME message for the draft',
        error,
        explicitMailbox,
        'not-appended',
      );
    }
  }

  /** Save a MIME draft to the Drafts folder without touching SMTP or adding default wrapper styling. */
  private async handleCreateDraft(args: CreateDraftArgs): Promise<CallToolResult> {
    if (!args || (!args.text && !args.html)) {
      throw new Error('Either text or html content is required');
    }
    this.validateOptionalDraftHeader(args.to, 'to');
    this.validateOptionalDraftHeader(args.cc, 'cc');
    this.validateOptionalDraftHeader(args.bcc, 'bcc');
    this.validateOptionalDraftHeader(args.subject, 'subject', true);
    this.validateOptionalDraftHeader(args.inReplyTo, 'inReplyTo');
    if (
      args.references !== undefined &&
      (!Array.isArray(args.references) ||
        args.references.length === 0 ||
        args.references.some(ref => typeof ref !== 'string' || !ref.trim() || /[\r\n\0]/.test(ref)))
    ) {
      throw new Error(
        'references must be a non-empty array of single-line Message-ID strings when provided',
      );
    }

    const explicitMailbox =
      args.mailbox !== undefined ? parseMailboxName(args.mailbox, 'mailbox') : undefined;

    this.validateOutgoingContent(args.text, args.html);
    this.validateOutgoingContent(args.signature?.text, args.signature?.html);

    const signedContent = appendSignature(args.text, args.html, args.signature);
    const finalHtml = signedContent.html;
    this.validateOutgoingContent(signedContent.text, finalHtml);

    const explicitSigText =
      typeof args.signature?.text === 'string' && args.signature.text.trim()
        ? args.signature.text
        : undefined;
    const derivedSigText =
      !explicitSigText && typeof args.signature?.html === 'string' && args.signature.html.trim()
        ? htmlToPlainText(args.signature.html) || undefined
        : undefined;
    const plainSignature = explicitSigText ?? derivedSigText;

    let derivedText: string | undefined;
    if (args.text !== undefined) {
      derivedText = plainSignature ? `${args.text}\n\n${plainSignature}` : args.text;
    } else if (args.html !== undefined) {
      const bodyPlain = htmlToPlainText(args.html);
      if (bodyPlain && plainSignature) {
        derivedText = `${bodyPlain}\n\n${plainSignature}`;
      } else {
        derivedText = bodyPlain || plainSignature;
      }
    }
    const finalText = derivedText || undefined;

    this.validateOutgoingContent(finalText, finalHtml);

    const builtOrError = await this.buildDraftRawMessage(
      args,
      finalText,
      finalHtml,
      explicitMailbox,
    );
    if ('content' in builtOrError) {
      return builtOrError;
    }
    const builtDraft = builtOrError;

    try {
      await this.connections.ensure(true, false);
    } catch (error) {
      return this.draftFolderFailureResult(
        'connection',
        'IMAP_CONNECTION_FAILED',
        'Could not connect to IMAP before saving the draft',
        error,
        explicitMailbox,
        'not-appended',
      );
    }

    let candidateMailboxes: string[];
    if (explicitMailbox !== undefined) {
      candidateMailboxes = [explicitMailbox];
    } else {
      try {
        candidateMailboxes = await this.connections.getDraftsMailboxCandidates();
      } catch (error) {
        return this.draftFolderFailureResult(
          'detect',
          'DRAFTS_MAILBOX_NOT_FOUND',
          'Drafts mailbox detection failed',
          error,
          undefined,
          'not-appended',
        );
      }

      if (candidateMailboxes.length === 0) {
        return this.draftFolderFailureResult(
          'detect',
          'DRAFTS_MAILBOX_NOT_FOUND',
          'No Drafts mailbox candidate was found',
          undefined,
          undefined,
          'not-appended',
        );
      }
    }

    const flags = ['\\Draft', '\\Seen'] as const;
    const attempts: NonNullable<DraftFolderError['attempts']> = [];

    for (const draftFolder of candidateMailboxes) {
      try {
        const appendResult = await this.connections.imap.appendMessageToFolder(
          builtDraft.rawMessage,
          draftFolder,
          flags,
        );

        if (explicitMailbox === undefined) {
          this.connections.rememberDraftsMailbox(draftFolder);
        }

        const response: Record<string, unknown> = {
          saved: true,
          mailbox: draftFolder,
          uidValidity: appendResult.uidValidity,
          ...(appendResult.uid !== undefined ? { uid: appendResult.uid } : {}),
          messageId: builtDraft.messageId,
          requestedFlags: [...flags],
          note:
            appendResult.uid !== undefined
              ? `Draft saved to ${draftFolder}`
              : `Draft saved to ${draftFolder}. The server did not return APPENDUID; search ${draftFolder} to retrieve the draft UID.`,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(response, null, 2) }],
        };
      } catch (error) {
        if (explicitMailbox === undefined) {
          this.connections.invalidateDraftsMailbox(draftFolder);
        }
        const appendError = error instanceof SentAppendError ? error : null;
        const attempt = {
          mailbox: draftFolder,
          stage: appendError?.stage ?? ('append' as const),
          outcome: appendError?.outcome ?? ('unknown' as const),
          message: this.redactDiagnosticMessage(
            error instanceof Error ? error.message : String(error),
          ),
        };
        attempts.push(attempt);

        if (attempt.stage === 'connection') {
          return this.draftFolderFailureResult(
            'connection',
            'IMAP_CONNECTION_FAILED',
            'IMAP connection was lost before saving the draft',
            error,
            draftFolder,
            'not-appended',
            attempts,
          );
        }

        if (attempt.outcome === 'unknown') {
          return this.draftFolderFailureResult(
            'append',
            'IMAP_APPEND_FAILED',
            explicitMailbox !== undefined
              ? `IMAP APPEND outcome is unknown for ${draftFolder}`
              : 'IMAP APPEND outcome is unknown; no other Drafts mailbox was tried',
            error,
            draftFolder,
            'unknown',
            attempts,
          );
        }
      }
    }

    const lastAttempt = attempts.at(-1);
    const everyFailureWasSelection =
      attempts.length > 0 && attempts.every(attempt => attempt.stage === 'select');
    const summary =
      explicitMailbox !== undefined
        ? (lastAttempt?.message ?? `Could not save draft to ${explicitMailbox}`)
        : everyFailureWasSelection
          ? 'No Drafts mailbox candidate could be selected read-write'
          : 'Every selectable Drafts mailbox candidate rejected the draft';
    const detail = explicitMailbox !== undefined ? undefined : lastAttempt?.message;
    return this.draftFolderFailureResult(
      everyFailureWasSelection ? 'detect' : 'append',
      everyFailureWasSelection ? 'DRAFTS_MAILBOX_NOT_FOUND' : 'IMAP_APPEND_FAILED',
      summary,
      detail,
      lastAttempt?.mailbox,
      'not-appended',
      attempts,
    );
  }

  private validateConfig(): void {
    try {
      console.error('=== MCP Mail Server Configuration ===');
      console.error(
        `IMAP: ${EMAIL_CONFIG.IMAP.host}:${EMAIL_CONFIG.IMAP.port} (TLS: ${EMAIL_CONFIG.IMAP.tls})`,
      );
      console.error(
        `SMTP: ${EMAIL_CONFIG.SMTP.host}:${EMAIL_CONFIG.SMTP.port} (Secure: ${EMAIL_CONFIG.SMTP.secure})`,
      );
      console.error(`User: ${EMAIL_CONFIG.IMAP.username}`);
      console.error('Password: [CONFIGURED]');
      console.error('Configuration loaded successfully');
    } catch (error) {
      console.error('Configuration error:', error instanceof Error ? error.message : String(error));
      console.error(
        'Please ensure all required environment variables are set in your MCP server configuration.',
      );
      throw error;
    }
  }

  // 保存已发送邮件到发件箱
  private async saveSentMessage(
    emailOptions: EmailOptions,
    messageId?: string,
  ): Promise<SentFolderSaveResult> {
    try {
      await this.connections.ensure(true, false);
    } catch (error) {
      return this.sentFolderFailure(
        'connection',
        'IMAP_CONNECTION_FAILED',
        'Could not connect to IMAP before saving the sent copy',
        error,
      );
    }

    let rawMessage: Buffer;
    try {
      rawMessage = await this.connections.smtp.buildRawMessage(emailOptions, messageId);
    } catch (error) {
      return this.sentFolderFailure(
        'build',
        'RAW_MESSAGE_BUILD_FAILED',
        'Could not build the raw MIME message for the sent copy',
        error,
      );
    }

    let sentFolders: string[];
    try {
      sentFolders = await this.connections.getSentMailboxCandidates();
    } catch (error) {
      return this.sentFolderFailure(
        'detect',
        'SENT_MAILBOX_NOT_FOUND',
        'Sent mailbox detection failed',
        error,
      );
    }

    if (sentFolders.length === 0) {
      return this.sentFolderFailure(
        'detect',
        'SENT_MAILBOX_NOT_FOUND',
        'No sent mailbox candidate was found',
      );
    }

    const attempts: NonNullable<SentFolderError['attempts']> = [];
    for (const sentFolder of sentFolders) {
      try {
        await this.connections.imap.saveMessageToFolder(rawMessage, sentFolder);
        this.connections.rememberSentMailbox(sentFolder);
        console.error(`[Email] Message saved to sent folder successfully: ${sentFolder}`);
        return { saved: true, mailbox: sentFolder };
      } catch (error) {
        this.connections.invalidateSentMailbox(sentFolder);
        const appendError = error instanceof SentAppendError ? error : null;
        const attempt = {
          mailbox: sentFolder,
          stage: appendError?.stage ?? ('append' as const),
          outcome: appendError?.outcome ?? ('unknown' as const),
          message: this.redactDiagnosticMessage(
            error instanceof Error ? error.message : String(error),
          ),
        };
        attempts.push(attempt);

        // A read-write SELECT failure or tagged APPEND NO/BAD means no copy was
        // created, so trying the next candidate is safe. Transport failures are
        // ambiguous and must stop to avoid duplicating a message that may have
        // reached the first mailbox.
        if (attempt.stage === 'connection') {
          return this.sentFolderFailure(
            'connection',
            'IMAP_CONNECTION_FAILED',
            'IMAP connection was lost before saving the sent copy',
            error,
            sentFolder,
            attempts,
          );
        }

        if (attempt.outcome === 'unknown') {
          return this.sentFolderFailure(
            'append',
            'IMAP_APPEND_FAILED',
            'IMAP APPEND outcome is unknown; no other sent mailbox was tried',
            error,
            sentFolder,
            attempts,
          );
        }
      }
    }

    const lastAttempt = attempts.at(-1);
    const everyFailureWasSelection =
      attempts.length > 0 && attempts.every(attempt => attempt.stage === 'select');
    return this.sentFolderFailure(
      everyFailureWasSelection ? 'detect' : 'append',
      everyFailureWasSelection ? 'SENT_MAILBOX_NOT_FOUND' : 'IMAP_APPEND_FAILED',
      everyFailureWasSelection
        ? 'No sent mailbox candidate could be selected read-write'
        : 'Every selectable sent mailbox candidate rejected the sent copy',
      lastAttempt?.message,
      lastAttempt?.mailbox,
      attempts,
    );
  }

  private sentFolderFailure(
    stage: SentFolderError['stage'],
    code: SentFolderError['code'],
    summary: string,
    error?: unknown,
    mailbox?: string,
    attempts?: SentFolderError['attempts'],
  ): SentFolderSaveResult {
    const message = this.formatFolderFailureMessage(summary, error);
    const sentFolderError: SentFolderError = { stage, code, message };
    if (mailbox) sentFolderError.mailbox = mailbox;
    if (attempts && attempts.length > 0) sentFolderError.attempts = attempts;
    console.error(`[Email] ${message}`);
    return { saved: false, mailbox, error: sentFolderError };
  }

  private draftFolderFailureResult(
    stage: DraftFolderError['stage'],
    code: DraftFolderError['code'],
    summary: string,
    error?: unknown,
    mailbox?: string,
    outcome?: DraftFolderError['outcome'],
    attempts?: DraftFolderError['attempts'],
  ): CallToolResult {
    const message = this.formatFolderFailureMessage(summary, error);
    const draftFolderError: DraftFolderError = { stage, code, message };
    if (mailbox) draftFolderError.mailbox = mailbox;
    if (outcome) draftFolderError.outcome = outcome;
    if (attempts && attempts.length > 0) draftFolderError.attempts = attempts;
    console.error(`[Draft] ${message}`);
    const payload: Record<string, unknown> = {
      saved: false,
      ...(outcome === 'unknown'
        ? {
            partial: true,
            note: 'The IMAP connection failed before APPEND could be confirmed. Search the Drafts mailbox before retrying to avoid duplicate drafts.',
          }
        : {}),
      ...(mailbox ? { mailbox } : {}),
      error: draftFolderError,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      isError: true,
    };
  }

  private formatFolderFailureMessage(summary: string, error?: unknown): string {
    const detail =
      error instanceof Error ? error.message : error === undefined ? '' : String(error);
    return this.redactDiagnosticMessage(detail ? `${summary}: ${detail}` : summary);
  }

  private redactDiagnosticMessage(message: string): string {
    let redacted = message;
    const secrets = [EMAIL_CONFIG.IMAP.password, EMAIL_CONFIG.SMTP.password].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    for (const secret of new Set(secrets)) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
    return redacted.replace(
      /\b(password|passwd|pass|token|secret)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]',
    );
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('MCP Mail server running on stdio');
  }
}
