/* TanStack Query hooks for the whole REST surface. Live updates arrive via
   the WS reducer; these hooks own initial fetches, pagination and writes. */

import {
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { keys } from "./keys";
import { memberRemovalPath, resolveMemberGroupId } from "./memberPaths";
import { useApi } from "./context";
import { ApiError, type ApiClient } from "./client";
import { useLive } from "../state/live";
import { useMessageDrafts, type DraftRow } from "../state/drafts";
import {
  appendMessage,
  applyMessageClear,
  applyMessageDelete,
  applyMessageUpdate,
  applyMessageToGroups,
  replaceMessage,
  type MessagePages,
} from "../ws/reducer";
import { onlyDone, normalizeSchedulePresets } from "../lib/schedules";
import type {
  AgentInfo,
  ApprovalBulkAction,
  ApprovalItem,
  ApprovalInboxPage,
  ApprovalResolveResult,
  PendingApproval,
  AgentUsageContext,
  AgentUsageResponse,
  AgentDmList,
  AgentDmPolicy,
  AgentSource,
  AllActivity,
  AttachmentPage,
  AskResponse,
  Channel,
  ChannelActivity,
  ChannelAgent,
  Connection,
  Group,
  InstanceInfo,
  InstanceAiSettings,
  InstanceAiUpdate,
  InstanceMembership,
  Invite,
  InviteLink,
  Me,
  Member,
  Message,
  MessageTemplate,
  PairingToken,
  PairingRotation,
  PairingRotateMode,
  PinnedMessage,
  Schedule,
  ScheduleChange,
  ScheduleList,
  SearchResponse,
  StarredMessage,
  ThreadRow,
  UnreadItem,
  UnreadInboxPage,
  UserInfo,
} from "./types";

/** Messages per history page; exported for callers that fetch a page
    themselves and must match what useMessages requests. */
export const MESSAGE_PAGE_SIZE = 50;

export function useSyncedDrafts(): DraftRow[] {
  return useMessageDrafts(s => s.rows);
}
const MAX_FETCHED_PAGE_LENGTHS = 1000;
const fetchedMessagePageLengths = new WeakMap<object, Map<string, number>>();

function fetchedLengthsFor(api: object): Map<string, number> {
  let lengths = fetchedMessagePageLengths.get(api);
  if (!lengths) {
    lengths = new Map();
    fetchedMessagePageLengths.set(api, lengths);
  }
  return lengths;
}

export function rememberFetchedMessagePageLength(
  lengths: Map<string, number>, key: string, length: number,
): void {
  // Map preserves insertion order. Refresh the key so the cap behaves like a
  // small LRU and long-lived clients cannot accumulate pagination metadata.
  lengths.delete(key);
  lengths.set(key, length);
  if (lengths.size > MAX_FETCHED_PAGE_LENGTHS) {
    lengths.delete(lengths.keys().next().value!);
  }
}

export function fetchedMessagePageLength(
  lengths: Map<string, number>, key: string, cachedLength: number,
): number {
  // Missing metadata can happen after bounded-cache eviction. Falling back to
  // the cached length is the old behaviour: at worst it offers one empty fetch,
  // which records the authoritative short length and self-corrects.
  return lengths.has(key) ? lengths.get(key)! : cachedLength;
}

/* ------------------------------------------------------- message templates */

export function useTemplates(groupId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.templates(groupId),
    queryFn: async () => (await api.get<{ templates: MessageTemplate[] }>(
      `/api/groups/${encodeURIComponent(groupId)}/templates`,
    )).templates,
    enabled: !!groupId,
    staleTime: 60_000,
  });
}

export function useCreateTemplate(groupId: string) {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { label: string; text: string }) => api.post<MessageTemplate>(
      `/api/groups/${encodeURIComponent(groupId)}/templates`, v,
    ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.templates(groupId) }),
  });
}

export function useUpdateTemplate(groupId: string) {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; label: string; text: string }) => api.patch<MessageTemplate>(
      `/api/groups/${encodeURIComponent(groupId)}/templates/${encodeURIComponent(v.id)}`, v,
    ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.templates(groupId) }),
  });
}

export function useDeleteTemplate(groupId: string) {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<{ ok: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/templates/${encodeURIComponent(id)}`,
    ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.templates(groupId) }),
  });
}

/* ------------------------------------------------------------- me */

/** Server capabilities (`voice`, `search_ai`) + identity. Rarely changes
    within a session, so cache it for a long while. */
export function useMe() {
  const api = useApi();
  return useQuery({
    queryKey: keys.me,
    queryFn: () => api.get<Me>("/api/me"),
    staleTime: 5 * 60_000,
  });
}

/* ------------------------------------------------------------- groups */

export function useGroups() {
  const api = useApi();
  return useQuery({
    queryKey: keys.groups,
    queryFn: async () => (await api.get<{ groups: Group[] }>("/api/groups")).groups,
  });
}

export function useCreateGroup() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { name: string; description?: string }) =>
      api.post<Group>("/api/groups", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.groups }),
  });
}

export function useDeleteGroup() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (groupId: string) => api.delete(`/api/groups/${groupId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/** Hide (or show) a group in the home list — presentation only. */
export function useSetGroupHidden() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { groupId: string; hidden: boolean }) =>
      api.patch(`/api/groups/${v.groupId}`, { hidden: v.hidden }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/** Open a group to every signed-in user, or make it members-only again.
    Group-admin gated server-side — it changes access, not presentation. */
export function useSetGroupPublic() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { groupId: string; isPublic: boolean }) =>
      api.patch(`/api/groups/${v.groupId}`, { is_public: v.isPublic }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

export function useCreateChannel() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { groupId: string; name: string; topic?: string }) =>
      api.post(`/api/groups/${v.groupId}/channels`, { name: v.name, topic: v.topic }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.groups }),
  });
}

export function useUpdateChannel() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      groupId: string;
      channelId: string;
      name?: string;
      topic?: string;
      hidden?: boolean;
    }) =>
      api.patch(`/api/groups/${v.groupId}/channels/${v.channelId}`, {
        name: v.name,
        topic: v.topic,
        hidden: v.hidden,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.threads });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/** Persist a drag-reorder of the home group list. */
export function useReorderGroups() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.put("/api/groups/order", { ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.groups }),
  });
}

/** Persist a drag-reorder of one group's channel list. */
export function useReorderChannels() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { groupId: string; ids: string[] }) =>
      api.put(`/api/groups/${encodeURIComponent(v.groupId)}/channels/order`, { ids: v.ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.groups }),
  });
}

export function useDeleteChannel() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { groupId: string; channelId: string }) =>
      api.delete(`/api/groups/${v.groupId}/channels/${v.channelId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/* ------------------------------------------------------------- members */

/** Workspace accounts — feeds the members screen's add-person picker. */
export function useUsers(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.users,
    queryFn: async () => (await api.get<{ users: UserInfo[] }>("/api/users")).users,
    staleTime: 60_000,
    enabled,
  });
}

export function useMembers(groupId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.members(groupId),
    queryFn: async () =>
      (await api.get<{ members: Member[] }>(`/api/groups/${groupId}/members`)).members,
    enabled: !!groupId,
  });
}

export function useAllMemberships(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.memberships,
    queryFn: async () => (await api.get<{ memberships: InstanceMembership[] }>("/api/memberships")).memberships,
    enabled,
  });
}

export function useAddMember(groupId?: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      group_id?: string;
      member_type: "user" | "agent";
      member_id: string;
      role?: string;
      channel_id?: string;
    }) => {
      const targetGroupId = resolveMemberGroupId(groupId, v.group_id);
      const { group_id: _groupId, ...body } = v;
      return api.post(`/api/groups/${targetGroupId}/members`, body);
    },
    onSuccess: (_data, v) => {
      const targetGroupId = v.group_id ?? groupId;
      if (targetGroupId) void qc.invalidateQueries({ queryKey: keys.members(targetGroupId) });
      void qc.invalidateQueries({ queryKey: keys.memberships });
      void qc.invalidateQueries({ queryKey: keys.groups });
      // Mention chips + "no agents" banners key off the per-channel agent list.
      void qc.invalidateQueries({ queryKey: ["channelAgents"] });
    },
  });
}

export function useRemoveMember(groupId?: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { group_id?: string; member_type: string; member_id: string; channel_id?: string | null; all_scopes?: boolean }) => {
      const targetGroupId = resolveMemberGroupId(groupId, v.group_id);
      return api.delete(memberRemovalPath({
        groupId: targetGroupId,
        memberType: v.member_type,
        memberId: v.member_id,
        channelId: v.channel_id,
        allScopes: v.all_scopes,
      }));
    },
    onSuccess: (_data, v) => {
      const targetGroupId = v.group_id ?? groupId;
      if (targetGroupId) void qc.invalidateQueries({ queryKey: keys.members(targetGroupId) });
      void qc.invalidateQueries({ queryKey: keys.memberships });
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: ["channelAgents"] });
    },
  });
}

/* ------------------------------------------------------------- messages */

/** Pages of a channel's top level (threadId null) or one thread.
    pages[0] is the newest page; each page is newest-last (server order). */
export function useMessages(channelId: string, threadId: number | null) {
  const api = useApi();
  // Cache updates may append live messages to pages[0]. Remember how many
  // rows each page actually received from the server so that cannot turn a
  // short page into an apparent full page and invent an older-page cursor.
  const fetchedLengths = fetchedLengthsFor(api);
  const pageKey = (pageParam: number | undefined) =>
    `${channelId}:${threadId ?? "root"}:${pageParam ?? "initial"}`;
  return useInfiniteQuery({
    queryKey: keys.messages(channelId, threadId),
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(MESSAGE_PAGE_SIZE) });
      if (threadId != null) params.set("thread_id", String(threadId));
      if (pageParam) params.set("before_id", String(pageParam));
      const r = await api.get<{ messages: Message[] }>(
        `/api/channels/${channelId}/messages?${params}`,
      );
      rememberFetchedMessagePageLength(fetchedLengths, pageKey(pageParam), r.messages.length);
      return r.messages;
    },
    initialPageParam: undefined as number | undefined,
    // Older page cursor: the oldest id we have. A short page means we hit
    // the start of history.
    getNextPageParam: (lastPage, _pages, lastPageParam) => {
      const key = pageKey(lastPageParam);
      const fetchedLength = fetchedMessagePageLength(fetchedLengths, key, lastPage.length);
      return fetchedLength < MESSAGE_PAGE_SIZE ? undefined : lastPage.reduce((oldest, message) =>
        (message.seq ?? message.id) < (oldest?.seq ?? oldest?.id ?? Infinity) ? message : oldest,
      undefined as Message | undefined)?.id;
    },
    enabled: !!channelId,
  });
}

/** Flatten pages into chronological (oldest-first) order. */
export function flattenMessages(data: MessagePages | undefined): Message[] {
  if (!data) return [];
  return [...data.pages].reverse().flat().sort((a, b) =>
    (a.seq ?? a.id) - (b.seq ?? b.id));
}

/** Platform-neutral multipart part. On web, `part` is a browser File (its
    filename rides along automatically). On RN, the host wraps a local uri
    into a Blob (e.g. expo-file-system's File) and supplies `name`. */
export interface OutgoingFile {
  part: Blob;
  name?: string;
}

function appendFile(form: FormData, field: string, f: OutgoingFile): void {
  if (f.name) form.append(field, f.part, f.name);
  else form.append(field, f.part);
}

/** Sender's IANA timezone, attached hidden to every outgoing message so
    agents can reason about the user's local time. Never rendered in chat. */
function clientTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

export function useSendMessage(channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: {
      text: string;
      threadId: number | null;
      files?: OutgoingFile[];
      /** Cancels an attachment upload; text-only sends do not need one. */
      signal?: AbortSignal;
      /** Ask agents to answer in a thread under this (top-level) message. */
      replyInThread?: boolean;
      /** Thread sticky: close the agent floor unless someone is @mentioned. */
      requireAgent?: boolean;
      draftRev?: number;
      clientId?: string;
    }) => {
      const tz = clientTimezone();
      const askThread = v.replyInThread === true && v.threadId == null;
      const requireAgent = v.requireAgent === true && v.threadId != null;
      if (v.files && v.files.length > 0) {
        const form = new FormData();
        form.append("text", v.text);
        if (v.threadId != null) form.append("thread_id", String(v.threadId));
        if (tz) form.append("timezone", tz);
        if (askThread) form.append("reply_in_thread", "true");
        if (requireAgent) form.append("require_agent", "true");
        if (v.draftRev !== undefined) form.append("draft_rev", String(v.draftRev));
        if (v.clientId) form.append("client_id", v.clientId);
        for (const f of v.files) {
          appendFile(form, "files", f);
        }
        return api.upload<Message>(
          `/api/channels/${channelId}/messages/upload`,
          form,
          v.signal,
        );
      }
      return api.post<Message>(`/api/channels/${channelId}/messages`, {
        text: v.text,
        thread_id: v.threadId,
        ...(tz ? { timezone: tz } : {}),
        ...(askThread ? { reply_in_thread: true } : {}),
        ...(requireAgent ? { require_agent: true } : {}),
        ...(v.draftRev !== undefined ? { draft_rev: v.draftRev } : {}),
        ...(v.clientId ? { client_id: v.clientId } : {}),
      });
    },
    onSuccess: (response, v) => cacheSentMessage(qc, channelId, v.threadId, response),
  });
}

export function cacheSentMessage(qc: QueryClient, channelId: string, threadId: number | null, response: Message) {
  // Send responses can carry another device's draft; only message fields belong in caches.
  const message = { ...response };
  delete message.draft;
  // The WS echo will dedupe against this append.
  qc.setQueryData<MessagePages>(keys.messages(channelId, threadId), data => appendMessage(data, message));
  qc.setQueryData<Group[]>(keys.groups, groups => applyMessageToGroups(groups, message, message.author_id));
}

export function replaceApprovalMessage(page: ApprovalInboxPage | undefined, message: Message): ApprovalInboxPage | undefined {
  if (!page) return page;
  return { ...page, items: page.items.map(item => item.message.id === message.id
    ? { ...item, message } : item) };
}

export function useSelectOption() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { messageId: number; optionId: string }) =>
      api.post<Message>(`/api/messages/${v.messageId}/select`, {
        option_id: v.optionId,
      }),
    onSuccess: (message) => {
      qc.setQueryData<ApprovalInboxPage>(keys.approvals, page => replaceApprovalMessage(page, message));
      void qc.invalidateQueries({ queryKey: keys.approvals });
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
    onError: () => void qc.invalidateQueries({ queryKey: keys.approvals }),
  });
}

/** Persist one field of a message's shared form state (a checkbox toggle or
    a confirmed input value). Fans out to every client as a message_update;
    the authoring agent hears nothing until a button is pressed. */
export function useUpdateFormState() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: {
      messageId: number;
      fieldId: string;
      value: string | boolean;
    }) =>
      api.post<Message>(`/api/messages/${v.messageId}/form_state`, {
        field_id: v.fieldId,
        value: v.value,
      }),
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Press a form button: the server snapshots the shared state, locks the
    form one-shot (a raced second press gets a 409), and forwards the
    submission to the authoring agent. */
export function useSubmitForm() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { messageId: number; buttonId: string }) =>
      api.post<Message>(`/api/messages/${v.messageId}/form_submit`, {
        button_id: v.buttonId,
      }),
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Persist one confirmed cell edit on a message's shared table state. */
export function useUpdateTableCell() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: {
      messageId: number;
      rowId: string;
      columnId: string;
      value: string | number;
    }) =>
      api.post<Message>(`/api/messages/${v.messageId}/table_cell`, {
        row_id: v.rowId,
        column_id: v.columnId,
        value: v.value,
      }),
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Press a per-row table action: locks that row one-shot and notifies the
    authoring agent with the row's current cell values. */
export function useActOnTableRow() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: {
      messageId: number;
      rowId: string;
      actionId: string;
    }) =>
      api.post<Message>(`/api/messages/${v.messageId}/table_action`, {
        row_id: v.rowId,
        action_id: v.actionId,
      }),
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Press a table-level button: snapshots still-unlocked rows, locks the
    table one-shot, and forwards the submission to the authoring agent. */
export function useSubmitTable() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { messageId: number; buttonId: string }) =>
      api.post<Message>(`/api/messages/${v.messageId}/table_submit`, {
        button_id: v.buttonId,
      }),
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Toggle the caller's emoji reaction on a message. The server returns the
    updated message, which is patched into the cache in place; the
    message_update broadcast then merges as a no-op. */
export function useToggleReaction() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { message: Message; emoji: string; on: boolean }) => {
      const path =
        `/api/channels/${encodeURIComponent(v.message.channel_id)}` +
        `/messages/${v.message.id}/reactions/${encodeURIComponent(v.emoji)}`;
      return v.on ? api.put<Message>(path) : api.delete<Message>(path);
    },
    onSuccess: (message) => {
      qc.setQueryData<MessagePages>(
        keys.messages(message.channel_id, message.thread_id),
        (data) => replaceMessage(data, message),
      );
    },
  });
}

/** Delete a message — the sender's own, or any message for a group admin
    (the server enforces both). The message_delete broadcast scrubs caches
    for everyone else; applying it locally too makes the sheet's delete
    feel immediate. */
export function useDeleteMessage() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { message: Message }) =>
      api.delete<{ ok: boolean; reply_count?: number | null; last_reply_ts?: number | null }>(
        `/api/channels/${encodeURIComponent(v.message.channel_id)}/messages/${v.message.id}`,
      ),
    onSuccess: (res, v) =>
      applyMessageDelete(qc, {
        type: "message_delete",
        channel_id: v.message.channel_id,
        message_id: v.message.id,
        thread_id: v.message.thread_id,
        reply_count: res.reply_count,
        last_reply_ts: res.last_reply_ts,
      }),
  });
}

export function useClearMessages(channelId: string, threadId: number | null) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete<{ ok: boolean; deleted: number }>(
      threadId == null
        ? `/api/channels/${encodeURIComponent(channelId)}/messages`
        : `/api/channels/${encodeURIComponent(channelId)}/threads/${threadId}/replies`,
    ),
    onSuccess: () => applyMessageClear(qc, {
      type: "message_clear", channel_id: channelId, thread_id: threadId,
    }),
  });
}

/* ------------------------------------------------------- attachment browser */

export function useAttachments(channelId: string, threadId: number | null) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: keys.attachments(channelId, threadId),
    queryFn: ({ pageParam }) => api.get<AttachmentPage>(
      `/api/channels/${encodeURIComponent(channelId)}/attachments?offset=${pageParam}` +
      (threadId == null ? "" : `&thread_id=${threadId}`),
    ),
    initialPageParam: 0,
    getNextPageParam: page => page.has_more ? page.offset + page.items.length : undefined,
    enabled: !!channelId,
  });
}

export function useDeleteAttachment(channelId: string, threadId: number | null) {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (fileId: string) => api.delete<Message>(
      `/api/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(fileId)}`,
    ),
    onSuccess: message => {
      applyMessageUpdate(qc, message);
      qc.invalidateQueries({ queryKey: keys.attachments(channelId, threadId) });
    },
  });
}

/* ------------------------------------------------------------ schedules */

/** A channel's schedules (thread ones included and labelled), or only one
    thread's when `threadId` is given. */
export function useSchedules(channelId: string, threadId: number | null = null) {
  const api = useApi();
  return useQuery({
    queryKey: keys.schedules(channelId, threadId),
    queryFn: () => api.get<ScheduleList>(
      `/api/channels/${encodeURIComponent(channelId)}/schedules` +
      (threadId == null ? "" : `?thread_id=${threadId}`),
    ),
    enabled: !!channelId,
  });
}

/** Every schedule in channels the caller can access, for the inbox tab. */
export function useAllSchedules() {
  const api = useApi();
  return useQuery({
    queryKey: keys.allSchedules,
    queryFn: () => api.get<ScheduleList>("/api/schedules"),
  });
}

/** Every finished schedule of a channel (or one thread), any age, latest
    finished first — the Done tab. Fetch only while that tab is open. */
export function useDoneSchedules(channelId: string, threadId: number | null = null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.doneSchedules(channelId, threadId),
    queryFn: () => api.get<ScheduleList>(
      `/api/channels/${encodeURIComponent(channelId)}/schedules?status=done` +
      (threadId == null ? "" : `&thread_id=${threadId}`),
    ),
    enabled: enabled && !!channelId,
    // Each visit to the tab reloads it (whatever the client's default):
    // the badge waits for that rather than showing the last visit's count.
    staleTime: 0,
    select: onlyDone,
  });
}

/** The inbox's Done tab: [`useDoneSchedules`] across every visible channel. */
export function useAllDoneSchedules(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.allDoneSchedules,
    queryFn: () => api.get<ScheduleList>("/api/schedules?status=done"),
    enabled,
    staleTime: 0,
    select: onlyDone,
  });
}

/** Prefix matches: a channel's lists (threads and Done included) and the
    inbox's (its Done list included). */
function refreshSchedules(qc: QueryClient, channelId: string): void {
  void qc.invalidateQueries({ queryKey: ["schedules", channelId] });
  void qc.invalidateQueries({ queryKey: keys.allSchedules });
}

/** Retime, change the cadence, or pause/resume one schedule. */
export function useUpdateSchedule() {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, change }: { id: string; change: ScheduleChange }) =>
      api.patch<{ schedule: Schedule }>(`/api/schedules/${encodeURIComponent(id)}`, change),
    onSuccess: ({ schedule }) => refreshSchedules(qc, schedule.channel_id),
  });
}

/** Cancel a schedule; it stops firing and drops out of the lists. */
export function useCancelSchedule() {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (schedule: Pick<Schedule, "id" | "channel_id">) =>
      api.delete<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(schedule.id)}`),
    onSuccess: (_res, schedule) => refreshSchedules(qc, schedule.channel_id),
  });
}

/** Schedule a one-off message as the signed-in person, in a channel or a
    thread (`threadId`), posting at `runAt` (unix seconds). */
export function useCreateSchedule() {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { channelId: string; threadId: number | null; text: string; runAt: number }) =>
      api.post<{ schedule: Schedule }>(`/api/channels/${encodeURIComponent(v.channelId)}/schedules`, {
        text: v.text, run_at: v.runAt, thread_id: v.threadId,
      }),
    onSuccess: ({ schedule }) => refreshSchedules(qc, schedule.channel_id),
  });
}

/** Permanently delete a finished schedule (the server refuses a live one).
    Messages it already posted stay. */
export function usePurgeSchedule() {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (schedule: Pick<Schedule, "id" | "channel_id">) =>
      api.delete<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(schedule.id)}?purge=1`),
    onSuccess: (_res, schedule) => refreshSchedules(qc, schedule.channel_id),
  });
}

/** The composer's "schedule in …" choices, in minutes from now, as the
    server configures them (AGORA_SCHEDULE_PRESETS). An older server that
    doesn't send them, or a failed fetch, gets the default. */
export function useSchedulePresets(): number[] {
  const api = useApi();
  const q = useQuery({
    queryKey: keys.instanceConfig,
    queryFn: () => api.get<{ schedule_presets?: unknown }>("/api/auth/config"),
    staleTime: Infinity,
    retry: false,
  });
  return normalizeSchedulePresets(q.data?.schedule_presets);
}

/** Edit the signed-in author's message. The server broadcasts the same
    message_update to other UI clients; applying it locally avoids latency. */
export function useEditMessage() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { message: Message; text: string }) =>
      api.patch<Message>(
        `/api/channels/${encodeURIComponent(v.message.channel_id)}/messages/${v.message.id}`,
        { text: v.text },
      ),
    onSuccess: (message) => applyMessageUpdate(qc, message),
  });
}

export function useMarkRead(channelId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (lastReadId: number | null) =>
      api.put<{ ok: boolean; last_read_id: number }>(
        `/api/channels/${channelId}/read`,
        { last_read_id: lastReadId },
      ),
    // Groups cache is patched by the WS "read" echo.
  });
}

/* ------------------------------------------------------------- search */

/** Optional search scope: restrict message hits (and Ask-AI) to one channel
    or one whole group. Both unset = everywhere. */
export interface SearchScope {
  channelId?: string;
  groupId?: string;
}

/** Stable cache-key fragment for a scope, so switching filters re-fetches. */
function scopeKey(scope?: SearchScope): string {
  if (scope?.channelId) return `c:${scope.channelId}`;
  if (scope?.groupId) return `g:${scope.groupId}`;
  return "";
}

/** `&channel_id=…` / `&group_id=…` suffix for GET /api/search. */
function scopeQuery(scope?: SearchScope): string {
  let s = "";
  if (scope?.channelId) s += `&channel_id=${encodeURIComponent(scope.channelId)}`;
  if (scope?.groupId) s += `&group_id=${encodeURIComponent(scope.groupId)}`;
  return s;
}

/** Attachment filter: "" = any content, "any" = only messages with files, or
    one kind. An active filter lets the search run with an empty query
    (browse every message carrying a matching attachment). */
export type FileFilter = "" | "any" | "image" | "pdf" | "doc" | "video" | "audio";

/** `&has_files=1` / `&file_type=…` suffix for GET /api/search, "" when off. */
function fileQuery(file?: FileFilter): string {
  if (file === "any") return "&has_files=1";
  if (file) return `&file_type=${encodeURIComponent(file)}`;
  return "";
}

/** Message order: "" = best match (the default), "new" = newest first.
    Channels, groups and threads are always most recently active first. */
export type SearchSort = "" | "new";

/** `&sort=new` suffix for GET /api/search, "" for best match. */
function sortQuery(sort?: SearchSort): string {
  return sort ? `&sort=${sort}` : "";
}

/** Result kinds a "See all" list pages on its own. */
export type SearchKind = "channels" | "groups" | "threads" | "messages";

/** What a search screen asks for beyond the text, scope and file filter.
    `overview` adds renamed threads and every kind's total (extra server
    work, so opt-in); `kind` asks for one result kind only (a "See all"
    list), paged like messages; `sort` orders messages. */
export interface SearchOptions {
  sort?: SearchSort;
  kind?: SearchKind;
  overview?: boolean;
  /** Overview only: rows per kind (the server's default otherwise). */
  limit?: number;
}

/** First page of GET /api/search for `q`. `keepPreviousData` holds the last
    results on screen while a retyped query is in flight. With no options
    this is exactly the plain request older screens (mobile) make. */
export function useSearch(q: string, scope?: SearchScope, file?: FileFilter, opts: SearchOptions = {}) {
  const api = useApi();
  const { sort, kind, overview, limit } = opts;
  // A "See all" list of names counts its kind so it knows when to stop.
  const extra = kind ? `&types=${kind}&limit=${SEARCH_PAGE}${kind === "messages" ? "" : "&totals=1"}`
    : overview ? `&types=messages,channels,groups,threads&totals=1${limit ? `&limit=${limit}` : ""}` : "";
  return useQuery({
    queryKey: keys.search(q, scopeKey(scope), file ?? "", sort ?? "", kind ?? (overview ? `overview:${limit ?? ""}` : "")),
    queryFn: () =>
      api.get<SearchResponse>(
        `/api/search?q=${encodeURIComponent(q)}${scopeQuery(scope)}${fileQuery(file)}${sortQuery(sort)}${extra}`,
      ),
    // A file filter alone (empty query) is a valid "browse files" search.
    enabled: q.trim().length > 0 || !!file,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
}

/** Rows per "See all" page (the server's cap). */
export const SEARCH_PAGE = 50;

/** Imperative "More results" page fetch; the screen accumulates the pages
    in local state, so this is a mutation rather than a keyed query. The
    sort must match the first page's, or the pages would interleave two
    orders; screens drop accumulated pages when sort, scope or kind change. */
export function useSearchMore() {
  const api = useApi();
  return useMutation({
    mutationFn: async (v: {
      q: string;
      offset: number;
      scope?: SearchScope;
      file?: FileFilter;
      sort?: SearchSort;
      /** Page size; a "See all" list passes [`SEARCH_PAGE`] to match its
          first page. Unset keeps the server's default. */
      limit?: number;
    }) =>
      (
        await api.get<SearchResponse>(
          `/api/search?q=${encodeURIComponent(v.q)}&offset=${v.offset}&types=messages${scopeQuery(v.scope)}${fileQuery(v.file)}${sortQuery(v.sort)}` +
          (v.limit ? `&limit=${v.limit}` : ""),
        )
      ).messages,
  });
}

/** Next page of one non-message kind for a "See all" list (channels, groups
    or threads), accumulated by the screen like [`useSearchMore`]. No
    `totals=1`: the screen keeps the first page's total. */
export function useSearchKindMore() {
  const api = useApi();
  return useMutation({
    mutationFn: (v: { q: string; offset: number; kind: Exclude<SearchKind, "messages">; scope?: SearchScope }) =>
      api.get<SearchResponse>(
        `/api/search?q=${encodeURIComponent(v.q)}&offset=${v.offset}&limit=${SEARCH_PAGE}&types=${v.kind}${scopeQuery(v.scope)}`,
      ),
  });
}

/** POST /api/search/ask — AI answer with [n] citations into `sources`.
    Offered when /api/me reports `search_ai` (Ask AI Enabled). */
export function useAskAi() {
  const api = useApi();
  return useMutation({
    mutationFn: (v: { q: string; scope?: SearchScope }) =>
      api.post<AskResponse>("/api/search/ask", {
        q: v.q,
        ...(v.scope?.channelId ? { channel_id: v.scope.channelId } : {}),
        ...(v.scope?.groupId ? { group_id: v.scope.groupId } : {}),
      }),
  });
}

/* ------------------------------------------------------------- threads */

export function useUnreads() {
  const api = useApi();
  const query = useQuery({
    queryKey: keys.unreads,
    queryFn: async () => api.get<UnreadInboxPage>("/api/unreads"),
  });
  return { ...query, data: query.data?.items, total: query.data?.total ?? query.data?.items?.length ?? 0 };
}

export function approvalServerOffset(page: ApprovalInboxPage, receivedAtMs: number): number {
  return typeof page.server_now === "number" ? page.server_now * 1000 - receivedAtMs : 0;
}

export function approvalPendingAt(item: ApprovalItem, serverTimeMs: number): boolean {
  const expiry = item.message.meta?.expires_at;
  return typeof expiry !== "number" || expiry * 1000 > serverTimeMs;
}

export function useApprovals() {
  const api = useApi();
  const [clock, setClock] = useState(Date.now);
  const query = useQuery({
    queryKey: keys.approvals,
    queryFn: async () => {
      const page = await api.get<ApprovalInboxPage>("/api/approvals");
      return { ...page, offsetMs: approvalServerOffset(page, Date.now()) };
    },
  });
  const serverClock = clock + (query.data?.offsetMs ?? 0);
  useEffect(() => {
    const nearestVisible = query.data?.items.reduce<number | null>((min, item) => {
      const expiry = item.message.meta?.expires_at;
      if (typeof expiry !== "number" || expiry * 1000 <= serverClock) return min;
      return min === null ? expiry * 1000 : Math.min(min, expiry * 1000);
    }, null);
    const serverExpiry = query.data?.next_expiry && query.data.next_expiry * 1000 > serverClock
      ? query.data.next_expiry * 1000 : null;
    const nearest = serverExpiry === null ? nearestVisible : nearestVisible === null || nearestVisible === undefined
      ? serverExpiry : Math.min(serverExpiry, nearestVisible);
    if (nearest === null || nearest === undefined) return;
    const timer = setTimeout(() => {
      setClock(Date.now());
      void query.refetch();
    }, Math.max(250, nearest - (Date.now() + (query.data?.offsetMs ?? 0))));
    return () => clearTimeout(timer);
  }, [query.data, serverClock]);
  const items = query.data?.items.filter(item => approvalPendingAt(item, serverClock));
  return { ...query, data: items, total: Math.max(0, (query.data?.total ?? 0) - ((query.data?.items.length ?? 0) - (items?.length ?? 0))) };
}

/** Every pending request on one approvals card, for "Resolve all": loaded
    when the sheet opens, so the choice acts on what was shown. */
export function useConversationApprovals(channelId: string, threadId: number | null) {
  const api = useApi();
  return useQuery({
    queryKey: keys.conversationApprovals(channelId, threadId),
    queryFn: async () => (await api.get<{ items: PendingApproval[] }>(
      `/api/approvals/pending?channel_id=${encodeURIComponent(channelId)}` +
      (threadId == null ? "" : `&thread_id=${threadId}`))).items,
    enabled: !!channelId,
    // A snapshot: loaded once per opening (gcTime 0 drops it on close), never
    // refreshed underneath the person, so a later request can't slip into
    // the choice they are about to make.
    staleTime: Infinity, gcTime: 0,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
}

/** Apply one choice to the listed requests (each checked and resolved like
    its own button). Refreshes the inbox and the conversation either way. */
export function useResolveApprovals() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { channelId: string; threadId: number | null; ids: number[]; action: ApprovalBulkAction }) =>
      api.post<ApprovalResolveResult>("/api/approvals/resolve", { message_ids: v.ids, action: v.action }),
    onSettled: (_data, _error, v) => {
      void qc.invalidateQueries({ queryKey: keys.approvals });
      void qc.invalidateQueries({ queryKey: keys.messages(v.channelId, v.threadId) });
    },
  });
}

export function unreadReadPayload(items: UnreadItem[]) {
  return { items: items.map(item => ({
    kind: item.kind,
    id: item.kind === "channel" ? item.channel_id : item.thread_id,
    ack_through_id: item.ack_through_id,
  })) };
}

export function useMarkUnreadsRead() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (items: UnreadItem[]) => api.put("/api/unreads/read", unreadReadPayload(items)),
    onMutate: async (items) => {
      await qc.cancelQueries({ queryKey: keys.unreads });
      qc.setQueryData<UnreadInboxPage>(keys.unreads, page => {
        if (!page) return page;
        const rows = page.items.filter(row => !items.some(item =>
          item.kind === row.kind &&
          (row.kind === "channel" ? item.channel_id === row.channel_id : item.thread_id === row.thread_id) &&
          item.ack_through_id >= row.ack_through_id));
        return { items: rows, total: Math.max(rows.length, page.total - (page.items.length - rows.length)) };
      });
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
      void qc.invalidateQueries({ queryKey: keys.groups });
      void qc.invalidateQueries({ queryKey: keys.threads });
    },
  });
}

/** The threads inbox: every thread the user participates in, newest first.
    Live updates arrive via the WS reducer. */
export function useThreads() {
  const api = useApi();
  return useQuery({
    queryKey: keys.threads,
    queryFn: async () =>
      (await api.get<{ threads: ThreadRow[] }>("/api/threads?limit=100")).threads,
  });
}

/** Single message fetch — the thread screen's root fallback when the root
    isn't in the loaded top-level window (inbox, notification, deep link). */
export function useMessage(messageId: number, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: keys.message(messageId),
    queryFn: () => api.get<Message>(`/api/messages/${messageId}`),
    enabled,
  });
}

/** Newest reply for message details. Kept separate from the threads inbox,
    which intentionally excludes threads the current user has hidden. */
export function useLatestReply(channelId: string, rootId: number, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["latestReply", channelId, rootId] as const,
    queryFn: async () => {
      const result = await api.get<{ messages: Message[] }>(
        `/api/channels/${channelId}/messages?thread_id=${rootId}&limit=1`,
      );
      return result.messages[0] ?? null;
    },
    enabled: enabled && !!channelId && rootId > 0,
    staleTime: 0,
  });
}

/** Dismiss a thread from the inbox — the channel keeps its messages. */
export function useHideThread() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (threadId: number) => api.put(`/api/threads/${threadId}/hide`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.threads });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/** Restore a thread dismissed from the user's inbox. */
export function useUnhideThread() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (threadId: number) => api.delete(`/api/threads/${threadId}/hide`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.threads });
      void qc.invalidateQueries({ queryKey: keys.unreads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

/** Rename a thread with a display alias (empty string clears it back to the
    root message's first line). The threads cache is patched by the WS
    "thread_renamed" echo; invalidate as a fallback. */
export function useRenameThread() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { threadId: number; alias: string }) =>
      api.patch(`/api/threads/${v.threadId}`, { alias: v.alias }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.threads });
      void qc.invalidateQueries({ queryKey: keys.approvals });
    },
  });
}

export function useMarkThreadRead(threadId: number) {
  const api = useApi();
  return useMutation({
    mutationFn: (lastReadId: number | null) =>
      api.put<{ ok: boolean; last_read_id: number }>(
        `/api/threads/${threadId}/read`,
        { last_read_id: lastReadId },
      ),
    // Threads cache is patched by the WS "thread_read" echo.
  });
}

/* ------------------------------------------------------------- pins & stars */

export function usePins(channelId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.pins(channelId),
    queryFn: async () =>
      (await api.get<{ pins: PinnedMessage[] }>(`/api/channels/${channelId}/pins`)).pins,
    enabled: !!channelId,
  });
}

export function usePinMessage(channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { messageId: number; pinned: boolean }) =>
      v.pinned
        ? api.put(`/api/channels/${channelId}/pins/${v.messageId}`)
        : api.delete(`/api/channels/${channelId}/pins/${v.messageId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.pins(channelId) }),
  });
}

export function useStars(channelId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.stars(channelId),
    queryFn: async () =>
      (await api.get<{ stars: StarredMessage[] }>(`/api/channels/${channelId}/stars`)).stars,
    enabled: !!channelId,
  });
}

export function useStarMessage(channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { messageId: number; starred: boolean }) =>
      v.starred
        ? api.put(`/api/channels/${channelId}/stars/${v.messageId}`)
        : api.delete(`/api/channels/${channelId}/stars/${v.messageId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.stars(channelId) }),
  });
}

/* ------------------------------------------------------------- agents & activity */

export function useChannelAgents(channelId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.channelAgents(channelId),
    queryFn: async () =>
      (await api.get<{ agents: ChannelAgent[] }>(`/api/channels/${channelId}/agents`)).agents,
    enabled: !!channelId,
  });
}

/** Fetch in-flight typing/progress once per channel open and seed the live
    store; afterwards WS frames keep it current. */
export function useSeedActivity(channelId: string) {
  const api = useApi();
  const query = useQuery({
    queryKey: keys.activity(channelId),
    queryFn: () => api.get<ChannelActivity>(`/api/channels/${channelId}/activity`),
    staleTime: Infinity,
    enabled: !!channelId,
  });
  const seed = useLive((s) => s.seed);
  useEffect(() => {
    if (query.data) seed(channelId, query.data);
  }, [channelId, query.data, seed]);
}

/** Reconcile all visible in-flight activity on load and socket reconnect. */
export function useAllActivity(enabled: boolean) {
  const api = useApi();
  const seedAll = useLive(s => s.seedAll);
  const query = useQuery({
    queryKey: keys.allActivity,
    queryFn: async () => {
      const epoch = useLive.getState().epoch;
      const snapshot = await api.get<AllActivity>("/api/activity");
      return { snapshot, epoch };
    },
    staleTime: Infinity,
    enabled,
  });
  useEffect(() => {
    if (query.data) seedAll(query.data.snapshot, query.data.epoch);
  }, [query.data, query.dataUpdatedAt, seedAll]);
}

export function useAgents(staleTime?: number) {
  const api = useApi();
  return useQuery({
    queryKey: keys.agents,
    queryFn: async () =>
      (await api.get<{ agents: AgentInfo[] }>("/api/agents")).agents,
    staleTime,
  });
}

export function useAgentUsage(agentId: string, context?: AgentUsageContext) {
  const api = useApi();
  return useQuery({
    // The result includes every visible route, so all contexts share the
    // same cache and can receive the same scoped WebSocket event.
    queryKey: keys.agentUsage(agentId),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (context) {
        params.set("channel_id", context.channelId);
        if (context.threadId !== null) params.set("thread_id", String(context.threadId));
      }
      const scope = params.toString();
      const query = scope ? `?${scope}` : "";
      try {
        return await api.get<AgentUsageResponse>(`/api/agents/${encodeURIComponent(agentId)}/usage${query}`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: !!agentId,
    staleTime: 5 * 60 * 1000,
  });
}

export function useAgentDms() {
  const api = useApi();
  return useQuery({
    queryKey: keys.dms,
    queryFn: () => api.get<AgentDmList>("/api/dms"),
  });
}

export function useOpenAgentDm() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.post<Channel>(`/api/dms/${encodeURIComponent(agentId)}`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.dms });
      void qc.invalidateQueries({ queryKey: keys.groups });
    },
  });
}

export function useAgentDmPolicy(agentId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.agentDmPolicy(agentId),
    queryFn: () => api.get<AgentDmPolicy>(`/api/admin/agents/${encodeURIComponent(agentId)}/dm-policy`),
    enabled: enabled && !!agentId,
  });
}

export function useUpdateAgentDmPolicy(agentId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (policy: Pick<AgentDmPolicy, "is_public" | "grants">) =>
      api.put<AgentDmPolicy>(`/api/admin/agents/${encodeURIComponent(agentId)}/dm-policy`, policy),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.agentDmPolicy(agentId) });
      void qc.invalidateQueries({ queryKey: keys.dms });
    },
  });
}

export function useUpdateAgentTts(agentId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: {
      tts_accent?: string;
      tts_voices?: Partial<{ openai: string; groq: string }>;
      tts_voice?: string;
    }) =>
      api.put<AgentInfo>(`/api/admin/agents/${encodeURIComponent(agentId)}/tts`, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.agents });
    },
  });
}

export function useForgetAgent() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.delete(`/api/agents/${encodeURIComponent(agentId)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.agents }),
  });
}

/* ------------------------------------------------------------- connections & pairing */

/** Poll while the settings screen is open, like the desktop pane (4s).
    Instance-admin only — pass `enabled: false` for regular members so the
    screen doesn't hammer a 403ing endpoint. */
export function useConnections(poll = false, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.connections,
    queryFn: async () =>
      (await api.get<{ connections: Connection[] }>("/api/connections")).connections,
    refetchInterval: poll ? 4000 : false,
    enabled,
  });
}

/** Full GET /api/connections payload — the instance identity rides on it
    (there is no GET /api/instance). Used by the admin Connections pane. */
export function useConnectionsInfo(poll = false, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.connectionsInfo,
    queryFn: () =>
      api.get<{ connections: Connection[]; instance: InstanceInfo | null }>("/api/connections"),
    refetchInterval: poll ? 4000 : false,
    enabled,
  });
}

export function useConnectionMutations() {
  const api = useApi();
  const qc = useQueryClient();
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: keys.connections });
    void qc.invalidateQueries({ queryKey: keys.connectionsInfo });
    void qc.invalidateQueries({ queryKey: keys.agentSources });
  };
  return {
    add: useMutation({
      mutationFn: (v: { name: string; url: string; token: string }) =>
        api.post("/api/connections", v),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: (v: { name: string; url?: string; token?: string; enabled?: boolean }) =>
        api.put(`/api/connections/${encodeURIComponent(v.name)}`, v),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (name: string) =>
        api.delete(`/api/connections/${encodeURIComponent(name)}`),
      onSuccess: invalidate,
    }),
  };
}

/** True while any key rotation awaits the bridge (sent or saved). */
export function pairingRotationInFlight(tokens: readonly PairingToken[] | undefined): boolean {
  return (tokens ?? []).some(
    (t) => t.rotation?.state === "sent" || t.rotation?.state === "saved",
  );
}

/** Poll fast while a rotation is in flight so its outcome shows promptly. */
export function pairingRefetchInterval(
  tokens: readonly PairingToken[] | undefined,
  poll: boolean,
): number | false {
  if (pairingRotationInFlight(tokens)) return 2000;
  return poll ? 4000 : false;
}

export function usePairingTokens(enabled = true, poll = false) {
  const api = useApi();
  return useQuery({
    queryKey: keys.pairing,
    queryFn: async () =>
      (await api.get<{ tokens: PairingToken[] }>("/api/pairing")).tokens,
    refetchInterval: (query) => pairingRefetchInterval(query.state.data, poll),
    enabled,
  });
}

export function useAgentSources(enabled = true, poll = false) {
  const api = useApi();
  return useQuery({
    queryKey: keys.agentSources,
    queryFn: async () =>
      (await api.get<{ sources: AgentSource[] }>("/api/admin/sources")).sources,
    enabled,
    refetchInterval: poll ? 4000 : false,
  });
}

/** Revoke a pairing key. A 404 means no pairing holds that key any more
    (revoked from another tab or device), so it counts as done: the caller
    refetches the list instead of showing an error. */
export async function revokePairing(
  api: Pick<ApiClient, "delete">,
  token: string,
): Promise<{ ok: true; alreadyRevoked?: true }> {
  try {
    await api.delete(`/api/pairing/${encodeURIComponent(token)}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { ok: true, alreadyRevoked: true };
    throw error;
  }
}

export function usePairingMutations() {
  const api = useApi();
  const qc = useQueryClient();
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: keys.pairing });
    void qc.invalidateQueries({ queryKey: keys.agentSources });
  };
  return {
    create: useMutation({
      mutationFn: (v: { name: string; kind?: PairingToken["kind"] }) =>
        api.post<{ token: string }>("/api/pairing", v),
      onSuccess: invalidate,
    }),
    revoke: useMutation({
      mutationFn: (token: string) => revokePairing(api, token),
      onSuccess: invalidate,
    }),
    /** "auto" pushes a new key to the live bridge ({rotation}); "manual"
        replaces the key now and returns it once ({token}). */
    rotate: useMutation({
      mutationFn: (v: { id: string; mode: PairingRotateMode }) =>
        api.post<{ rotation: PairingRotation } | { token: string }>(
          `/api/pairing/${encodeURIComponent(v.id)}/rotate`,
          { mode: v.mode },
        ),
      onSuccess: invalidate,
    }),
    /** Abandon the in-flight rotation the admin saw (pairing id + rotation
        id); the server refuses with 409 if a newer one replaced it. */
    cancelRotation: useMutation({
      mutationFn: (v: { id: string; rotationId: string }) =>
        api.delete<{ ok: true }>(
          `/api/pairing/${encodeURIComponent(v.id)}/rotate?rotation_id=${encodeURIComponent(v.rotationId)}`,
        ),
      onSuccess: invalidate,
    }),
  };
}

/* ------------------------------------------------------------- instance */

export function useRenameInstance() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.put("/api/instance", { name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.connectionsInfo }),
  });
}

/** Instance-admin voice + Ask-AI settings (keys masked). */
export function useInstanceAi(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.instanceAi,
    queryFn: () => api.get<InstanceAiSettings>("/api/instance/ai"),
    enabled,
  });
}

export function useUpdateInstanceAi() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: InstanceAiUpdate) =>
      api.put<InstanceAiSettings>("/api/instance/ai", patch),
    onSuccess: (data) => {
      qc.setQueryData(keys.instanceAi, data);
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}

export function useTestInstanceAi() {
  const api = useApi();
  return useMutation({
    mutationFn: (provider: "openai" | "groq" | "anthropic" | "codex") =>
      api.post<{ ok: boolean; provider: string }>("/api/instance/ai/test", { provider }),
  });
}

export type CodexOauthStartResult = {
  ok: boolean;
  mode: "loopback" | "paste";
  authorize_url: string;
  redirect_uri: string;
};

export type CodexOauthStatusResult = {
  status: "idle" | "pending" | "completed" | "failed" | "expired";
  mode?: "loopback" | "paste";
  error?: string | null;
};

export function useStartCodexOauth() {
  const api = useApi();
  return useMutation({
    mutationFn: (mode: "loopback" | "paste") =>
      api.post<CodexOauthStartResult>("/api/instance/ai/codex/oauth/start", { mode }),
  });
}

export function useCodexOauthStatus(enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: [...keys.instanceAi, "codex-oauth-status"] as const,
    queryFn: () => api.get<CodexOauthStatusResult>("/api/instance/ai/codex/oauth/status"),
    enabled,
    refetchInterval: enabled ? 1500 : false,
  });
}

export function useCompleteCodexOauth() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (redirect_url: string) =>
      api.post<{ ok: boolean; account_id?: string }>(
        "/api/instance/ai/codex/oauth/complete",
        { redirect_url },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.instanceAi });
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}

export function useDisconnectCodexOauth() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean }>("/api/instance/ai/codex/oauth/disconnect", {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.instanceAi });
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}

/* ------------------------------------------------------------- users & invites */

/** Change a user's instance role or disable/enable the account. */
export function useUpdateUser() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { username: string; instance_role?: string; disabled?: boolean }) =>
      api.patch(`/api/users/${encodeURIComponent(v.username)}`, {
        ...(v.instance_role !== undefined ? { instance_role: v.instance_role } : {}),
        ...(v.disabled !== undefined ? { disabled: v.disabled } : {}),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.users }),
  });
}

/** Email invites + single-use invite links, in one payload like the API. */
export function useInvites(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.invites,
    queryFn: () => api.get<{ invites: Invite[]; links: InviteLink[] }>("/api/invites"),
    enabled,
  });
}

/** Email invite ({email, instance_role}) or single-use link ({link: true,
    instance_role}) — the latter returns the join URL/token. */
export function useCreateInvite() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { email?: string; link?: boolean; instance_role?: string }) =>
      api.post<Invite | InviteLink>("/api/invites", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.invites }),
  });
}

export function useRevokeInvite() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) => api.delete(`/api/invites/${encodeURIComponent(email)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.invites }),
  });
}
