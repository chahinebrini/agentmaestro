import { join } from 'path';
import { getEntityDir } from '../paths.js';
import { getNextId } from '../counter.js';
import { readEntity, writeEntity } from '../files.js';
import { MessageSchema, type Message } from '../schema.js';
import { Index } from '../index.js';
import { agentIdentity, resolveAgentName } from './identityService.js';

function indexEntryFor(record: Message, filePath: string) {
  return {
    id: record.id,
    type: 'message',
    title: `${record.from} → ${record.to}`,
    content: record.text,
    filePath,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    status: record.status,
    fromAgent: record.from,
    toAgent: record.to,
    taskId: record.taskId,
  };
}

/** Send a direct message from one agent to another. */
export function createMessage(cwd: string, options: Partial<Message> = {}): Message {
  if (!options.from) throw new Error('Message requires a "from" agent');
  if (!options.to) throw new Error('Message requires a "to" agent');
  if (!options.text) throw new Error('Message requires text');

  const now = new Date().toISOString();
  const to = resolveAgentName(cwd, options.to);
  const record: Message = MessageSchema.parse({
    id: getNextId(cwd, 'message'),
    from: options.from,
    to,
    text: options.text,
    taskId: options.taskId,
    replyTo: options.replyTo,
    status: 'unread',
    createdAt: now,
    updatedAt: now,
  });

  const filePath = join(getEntityDir(cwd, 'messages'), `${record.id}.md`);
  writeEntity(filePath, record, `# ${record.from} → ${record.to}\n\n${record.text}`);

  const index = new Index(cwd);
  index.upsert(indexEntryFor(record, filePath));
  index.close();

  return record;
}

/** Agent aliases that should see the same inbox. Keep deliberately small. */
export function messageRecipientAliases(cwd: string, agent: string): Set<string> {
  return agentIdentity(cwd, agent).names;
}

export interface InboxMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  taskId?: string;
  status: string;
  createdAt: string;
}

/**
 * Messages addressed to `agent`, newest first.
 *
 * Read-receipt side effect: any still-`unread` message that passes the filter is
 * transitioned to `delivered` (a message the recipient has now been shown) AFTER
 * filtering and BEFORE returning, so the returned rows reflect the new status.
 * This is agent-scoped only — the architect-wide `listMessages` never mutates.
 *
 * Nothing auto-marks a message `read`: a delivered-but-unacked message stays
 * visible in the default inbox view until the recipient explicitly acks/reads
 * it (`message ack` / `message read`), so a message surfaced by a background
 * work loop is never silently lost. Callers that wake on new mail filter
 * `unreadOnly`, so a delivered message never re-wakes them (no spin).
 */
export function listInbox(cwd: string, agent: string, opts: { unreadOnly?: boolean } = {}): InboxMessage[] {
  const index = new Index(cwd);
  const all = index.list('message');
  index.close();
  const recipients = messageRecipientAliases(cwd, agent);
  const filtered = all
    .filter((m) => m.toAgent && recipients.has(String(m.toAgent).toLowerCase()))
    .filter((m) => !opts.unreadOnly || m.status === 'unread');

  return filtered.map((m) => {
    let status = m.status ?? 'unread';
    if (status === 'unread') {
      try {
        markMessageDelivered(cwd, m.id);
        status = 'delivered';
      } catch {
        /* best-effort: leave as unread if the file can't be updated */
      }
    }
    return {
      id: m.id,
      from: m.fromAgent ?? '',
      to: m.toAgent ?? '',
      text: m.content,
      taskId: m.taskId,
      status,
      createdAt: m.createdAt,
    };
  });
}

/** All messages (architect-visible view), newest first. */
export function listMessages(cwd: string): InboxMessage[] {
  const index = new Index(cwd);
  const all = index.list('message');
  index.close();
  return all.map((m) => ({
    id: m.id,
    from: m.fromAgent ?? '',
    to: m.toAgent ?? '',
    text: m.content,
    taskId: m.taskId,
    status: m.status ?? 'unread',
    createdAt: m.createdAt,
  }));
}

export function getMessage(cwd: string, id: string): { message: Message; body: string; filePath: string } {
  if (!id) throw new Error('Message ID is required');
  const filePath = join(getEntityDir(cwd, 'messages'), `${id}.md`);
  const { frontmatter, body } = readEntity(filePath);
  return { message: MessageSchema.parse(frontmatter), body, filePath };
}

/**
 * Transition a message from `unread` to `delivered` (the recipient has been
 * shown it). Idempotent: a message that is already delivered/read/acked is left
 * untouched — this never downgrades a stronger receipt.
 */
export function markMessageDelivered(cwd: string, id: string): Message {
  const filePath = join(getEntityDir(cwd, 'messages'), `${id}.md`);
  const { frontmatter, body } = readEntity(filePath);
  const message = MessageSchema.parse(frontmatter);
  if (message.status !== 'unread') return message;
  const updated: Message = { ...message, status: 'delivered', updatedAt: new Date().toISOString() };
  writeEntity(filePath, updated, body);

  const index = new Index(cwd);
  index.upsert(indexEntryFor(updated, filePath));
  index.close();

  return updated;
}

/** Mark a message as read. */
export function markMessageRead(cwd: string, id: string): Message {
  const filePath = join(getEntityDir(cwd, 'messages'), `${id}.md`);
  const { frontmatter, body } = readEntity(filePath);
  const message = MessageSchema.parse(frontmatter);
  const updated: Message = { ...message, status: 'read', updatedAt: new Date().toISOString() };
  writeEntity(filePath, updated, body);

  const index = new Index(cwd);
  index.upsert(indexEntryFor(updated, filePath));
  index.close();

  return updated;
}

/**
 * Acknowledge a message — the recipient has explicitly actioned it (the strongest
 * receipt). Optionally records who acked in the body trailer.
 */
export function ackMessage(cwd: string, id: string, by?: string): Message {
  const filePath = join(getEntityDir(cwd, 'messages'), `${id}.md`);
  const { frontmatter, body } = readEntity(filePath);
  const message = MessageSchema.parse(frontmatter);
  const updated: Message = { ...message, status: 'acked', updatedAt: new Date().toISOString() };
  const newBody = by ? `${body}\n\n_acked by ${by}_` : body;
  writeEntity(filePath, updated, newBody);

  const index = new Index(cwd);
  index.upsert(indexEntryFor(updated, filePath));
  index.close();

  return updated;
}
