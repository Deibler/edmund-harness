import { api } from "@/lib/api";
import type { ContactDto, UnsavedPersonDto } from "@api/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

export function useContacts() {
  return useQuery({
    queryKey: ["contacts"],
    queryFn: () => api<{ contacts: ContactDto[] }>("/api/contacts"),
  });
}

export function useSaveContacts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (contacts: ContactDto[]) =>
      api<{ ok: boolean; backup: string }>("/api/contacts", {
        method: "PUT",
        body: { contacts },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["contacts"] }),
  });
}

/** People the assistant talks to, on either line, who have no saved name. */
export function useUnsavedPeople() {
  return useQuery({
    queryKey: ["contacts", "unsaved"],
    queryFn: () => api<{ people: UnsavedPersonDto[] }>("/api/contacts/unsaved"),
  });
}
