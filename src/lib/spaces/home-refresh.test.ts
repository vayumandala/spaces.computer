import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useConversations } from "./chat";
import { homeSpaceUri } from "./home";
import { useMounts } from "./shared";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
let writers: string[] = [];

vi.mock("@/stores/auth", () => ({ useActiveSession: () => ({ did }) }));
vi.mock("@/lib/hooks/use-spaces", async (orig) => ({
  ...await orig<typeof import("@/lib/hooks/use-spaces")>(),
  useSpaceAccess: () => ({ data: { state: "ready", repos: writers.map((did) => ({ did })) } }),
  useSpaceContents: () => ({ data: undefined }),
}));

describe.each([
  ["chats", useConversations],
  ["mounts", useMounts],
] as const)("%s home refresh", (_name, useList) => {
  it.each([
    { writers: [], needWriterList: true },
    { writers: [other], needWriterList: true },
    { writers: [did], needWriterList: false },
  ])("refreshes writers after the first local write when writers were $writers", (before) => {
    writers = before.writers;
    const client = new QueryClient();
    const home = homeSpaceUri(did);
    const accessKey = ["space-access", did, home];
    const contentsKey = ["space-contents", home, "snapshot"];
    client.setQueryData(accessKey, {});
    client.setQueryData(contentsKey, {});
    let refresh!: () => void;
    function List() {
      refresh = useList().refresh;
      return null;
    }
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(List)));

    refresh();
    expect(client.getQueryState(accessKey)?.isInvalidated).toBe(before.needWriterList);
    expect(client.getQueryState(contentsKey)?.isInvalidated).toBe(true);
    client.clear();
  });
});
