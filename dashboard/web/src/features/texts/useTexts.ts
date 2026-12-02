import { api } from "@/lib/api";
import type { SmsMediaItem, SmsThreadMessage, SmsThreadsResponse } from "@api/types";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

type MessagesPage = { messages: SmsThreadMessage[]; hasMore: boolean };

/** Every conversation on the text-message line, newest first, and what is held. */
export function useThreads() {
  return useQuery({
    queryKey: ["sms", "threads"],
    queryFn: () => api<SmsThreadsResponse>("/api/sms/threads"),
    refetchInterval: 5_000,
  });
}

/**
 * One conversation, newest page first. The first page is the latest
 * messages and is asked for again every few seconds; an earlier page is
 * fetched from the id of the oldest message on screen, so a text that
 * arrives while reading never shifts or repeats one.
 */
export function useThreadMessages(threadId: string | null) {
  return useInfiniteQuery({
    queryKey: ["sms", "messages", threadId],
    enabled: Boolean(threadId),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api<MessagesPage>(
        `/api/sms/threads/${encodeURIComponent(threadId ?? "")}/messages${
          pageParam ? `?before=${pageParam}` : ""
        }`,
      ),
    getNextPageParam: (last) =>
      last.hasMore && last.messages[0] ? last.messages[0].id : undefined,
    refetchInterval: 3_000,
  });
}

/** What one message carried. It never changes, so it is asked for once. */
export function useMessageMedia(messageId: number, enabled: boolean) {
  return useQuery({
    queryKey: ["sms", "media", messageId],
    queryFn: () => api<{ items: SmsMediaItem[] }>(`/api/sms/media/${messageId}`),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
}

export function useSendText() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, text }: { threadId: string; text: string }) =>
      api<{ ok: true; sent: number }>(`/api/sms/threads/${encodeURIComponent(threadId)}/send`, {
        method: "POST",
        body: { text },
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ["sms", "messages", v.threadId] });
      qc.invalidateQueries({ queryKey: ["sms", "threads"] });
    },
  });
}

/** Let a held number in: its texts are handed to the assistant to answer. */
export function useLetIn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (handle: string) =>
      api<{ ok: true; handle: string; released: number }>(
        `/api/sms/held/${encodeURIComponent(handle)}/admit`,
        { method: "POST", body: {} },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sms"] }),
  });
}
