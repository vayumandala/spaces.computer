import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { useActiveSession } from "@/stores/auth";
import { EXPLORER_SCOPES, READONLY_SCOPES } from "@/lib/spaces/scopes";
import type { OsWin } from "@/stores/windows";
import { ChatsWindow } from "./chats-window";

vi.mock("@/stores/auth", async (original) => ({
  ...await original<typeof import("@/stores/auth")>(),
  useActiveSession: vi.fn(),
}));

const win: OsWin = { id: "chats", kind: "chats", spaceUri: "", x: 0, y: 0, z: 1, w: 600, h: 500, max: false };

function render(mode: "explorer" | "read-only") {
  vi.mocked(useActiveSession).mockReturnValue({
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "tester.example.test",
    grantedScopes: mode === "explorer" ? EXPLORER_SCOPES : READONLY_SCOPES,
    mode,
    spacesCapable: true,
    createdAt: 1,
  });
  return renderToStaticMarkup(createElement(QueryClientProvider, {
    client: new QueryClient(),
    children: createElement(ChatsWindow, { win, front: true }),
  }));
}

describe("chat list access", () => {
  it("keeps the chat finder available in read-only sessions", () => {
    const html = render("read-only");
    expect(html).toContain('aria-label="Find a chat"');
    expect(html).not.toContain('type="submit"');
  });

  it("offers to start a chat in a full-access session", () => {
    const html = render("explorer");
    expect(html).toContain('aria-label="Find or start a chat"');
    expect(html).toContain('type="submit"');
  });
});
