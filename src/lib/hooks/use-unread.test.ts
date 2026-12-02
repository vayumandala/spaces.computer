import { afterEach, describe, expect, it, vi } from "vitest";
import { dateToTid } from "@/lib/spaces/tid";
import { useUnreadSignals } from "./use-unread";

/** A rev this many seconds before now. */
const ago = (s: number) => dateToTid(new Date(Date.now() - s * 1000));

describe("live unread signals", () => {
  afterEach(() => {
    useUnreadSignals.getState().clear();
    vi.useRealTimers();
  });

  it("keeps the newest rev heard for a space, and lets it go after a minute", () => {
    vi.useFakeTimers();
    const { bump } = useUnreadSignals.getState();
    const [a, b] = [ago(20), ago(10)];
    bump("at://space", b);
    bump("at://space", a);
    expect(useUnreadSignals.getState().latest).toEqual({ "at://space": b });
    vi.advanceTimersByTime(59_000);
    const c = ago(0);
    bump("at://space", c);
    vi.advanceTimersByTime(59_000);
    expect(useUnreadSignals.getState().latest).toEqual({ "at://space": c });
    vi.advanceTimersByTime(1_000);
    expect(useUnreadSignals.getState().latest).toEqual({});
  });

  it("does not keep a rev longer because a lower one arrived", () => {
    vi.useFakeTimers();
    const { bump } = useUnreadSignals.getState();
    bump("at://space", ago(1));
    vi.advanceTimersByTime(59_000);
    bump("at://space", ago(100));
    vi.advanceTimersByTime(1_000);
    expect(useUnreadSignals.getState().latest).toEqual({});
  });

  it("does not keep a rev from far in the future, which would stand as newest for good", () => {
    const { bump } = useUnreadSignals.getState();
    bump("at://space", dateToTid(new Date(Date.now() + 24 * 3600_000)));
    bump("at://other", "not a tid");
    expect(useUnreadSignals.getState().latest).toEqual({});
  });
});
