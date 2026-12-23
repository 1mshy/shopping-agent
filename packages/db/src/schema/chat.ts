// S§4.2 What a chat stores (migration 0015): conversations, what was said in them, and the watch
// changes the assistant proposed. The migration's triggers hold what a column cannot: messages are
// append-only and numbered without a gap, a proposal moves only along its states, and either is
// deleted only with its conversation. One store reads and writes them (apps/server chat/store.ts).
import { sql } from 'drizzle-orm';
import { foreignKey, index, integer, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core';
import { run } from './operations.ts';
import { profileId, timestamp } from './profile.ts';

export const chatConversation = sqliteTable(
  'chat_conversation',
  {
    /** Never used again after a delete (AUTOINCREMENT). */
    id: integer('id').primaryKey({ autoIncrement: true }),
    profileId: profileId(),
    createdAt: timestamp('created_at').notNull(),
  },
  (t) => [unique().on(t.id, t.profileId)],
);

export const chatMessage = sqliteTable(
  'chat_message',
  {
    id: integer('id').primaryKey(),
    profileId: profileId(),
    conversationId: integer('conversation_id').notNull(),
    /** From 1, rising by 1 within the conversation. */
    seq: integer('seq').notNull(),
    author: text('author').$type<'user' | 'assistant'>().notNull(),
    text: text('text').notNull(),
    createdAt: timestamp('created_at').notNull(),
    /** The run that wrote an assistant text; null for a user text, and when no run was stored. */
    runId: integer('run_id'),
    /**
     * What the store keeps beside an assistant text (chat/store.ts): the searches and proposals that
     * run produced, the rows its prices were written from (`pins`), and whose words it is
     * (`ending`). Null exactly for a user text.
     */
    refs: text('refs_json', { mode: 'json' }),
  },
  (t) => [
    unique().on(t.conversationId, t.seq),
    foreignKey({
      columns: [t.conversationId, t.profileId],
      foreignColumns: [chatConversation.id, chatConversation.profileId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.runId, t.profileId],
      foreignColumns: [run.id, run.profileId],
    }).onDelete('restrict'),
    index('chat_message_run_idx').on(t.runId),
  ],
);

export const chatProposal = sqliteTable(
  'chat_proposal',
  {
    /** Never used again after a delete (AUTOINCREMENT). */
    id: integer('id').primaryKey({ autoIncrement: true }),
    profileId: profileId(),
    conversationId: integer('conversation_id').notNull(),
    runId: integer('run_id'),
    /** A WatchProposal, validated by the store that reads it. */
    proposal: text('proposal_json', { mode: 'json' }).notNull(),
    state: text('state')
      .$type<
        'pending' | 'applying' | 'applied' | 'refused' | 'dismissed' | 'expired' | 'interrupted'
      >()
      .notNull(),
    createdAt: timestamp('created_at').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    /** When a confirmation claimed it. */
    claimedAt: timestamp('claimed_at'),
    /** When it reached a state it never leaves. */
    decidedAt: timestamp('decided_at'),
    outcome: text('outcome_json', { mode: 'json' }),
  },
  (t) => [
    foreignKey({
      columns: [t.conversationId, t.profileId],
      foreignColumns: [chatConversation.id, chatConversation.profileId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.runId, t.profileId],
      foreignColumns: [run.id, run.profileId],
    }).onDelete('restrict'),
    index('chat_proposal_pending_idx')
      .on(t.profileId, t.expiresAt)
      .where(sql`${t.state} = 'pending'`),
    index('chat_proposal_conversation_idx').on(t.conversationId),
    index('chat_proposal_run_idx').on(t.runId),
  ],
);
