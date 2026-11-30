import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/sdk";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

export function useGitlabConnection(
  enabled = true,
  expectedAccountId?: string,
) {
  const query = useCloudroomAccount();
  const accountId = query.data?.account?.id;
  const matchesAccount =
    expectedAccountId === undefined ||
    (query.isSuccess && expectedAccountId === accountId);
  const ready = Boolean(
    accountId && query.data?.ready === true && matchesAccount,
  );
  const key = ["cloudroom-gitlab", expectedAccountId ?? accountId];
  const client = useQueryClient();
  const status = useQuery({
    queryKey: key,
    enabled: enabled && ready,
    queryFn: ({ signal }) => sdk.cloudroom.gitlabConnection("status", signal),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) =>
      query.state.status !== "error" && query.state.data?.waiting
        ? 4_000
        : false,
  });
  const change = useMutation({
    mutationFn: (action: "start" | "cancel" | "disconnect") =>
      sdk.cloudroom.gitlabConnection(action),
    onSuccess: (state, action) => {
      client.setQueryData(key, state);
      if (action === "start" && state.url) openUrlInExternalBrowser(state.url);
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: key });
    },
  });
  return {
    accountId,
    ready,
    state: expectedAccountId && !ready ? undefined : status.data,
    busy: change.isPending,
    change: change.mutate,
    error: change.error?.message,
    open: () => {
      if (status.data?.url) openUrlInExternalBrowser(status.data.url);
    },
  };
}
