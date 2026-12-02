import { describe, expect, it } from "vitest";
import {
  daysUntil,
  dueLabel,
  dueState,
  isUpcoming,
  parseQuickAdd,
  projectsOf,
  sortTasks,
  taskFromRecord,
  taskRecord,
  type Task,
} from "./tasks";
import { TASK_COLLECTION } from "./home";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";

const ME = "did:plc:me";

// A Wednesday, mid-afternoon local time.
const TODAY = new Date(2026, 8, 9, 15, 30);

function record(over: Partial<SpaceRecord> & { value?: unknown }): SpaceRecord {
  return {
    collection: TASK_COLLECTION,
    rkey: "3lk2vqm4c7s2n",
    cid: null,
    rev: "3lk2vqm4c7s2n",
    author: ME,
    value: {
      $type: TASK_COLLECTION,
      text: "call mom",
      createdAt: "2026-09-01T12:00:00.000Z",
    },
    ...over,
  };
}

function task(over: Partial<Task> & { rkey: string }): Task {
  return { text: over.rkey, priority: 4, createdAt: "2026-09-01T00:00:00.000Z", ...over };
}

describe("task source", () => {
  it("retains the original note address when a native task is read, edited, and rewritten", () => {
    const source = "at:space/did:plc:owner/pebble.voice.notes/self/did:plc:writer/pebble.voice.note/note1";
    const value = taskRecord({ text: "Call Alex", due: "2026-10-02", priority: 4, createdAt: "2026-10-01T12:00:00Z", source });
    const read = taskFromRecord(record({ value }))!;
    expect(read.source).toBe(source);
    expect(taskRecord({ ...read, text: "Call Alex about lunch", done: "2026-10-02T12:00:00Z" }).source).toBe(source);
    expect(taskRecord({ ...read, source: undefined })).not.toHaveProperty("source");
  });
});

describe("parseQuickAdd", () => {
  it("leaves a plain line as text", () => {
    expect(parseQuickAdd("buy milk", TODAY)).toEqual({ text: "buy milk" });
  });

  it("collapses whitespace and gives an empty line empty text", () => {
    expect(parseQuickAdd("  buy   milk  ", TODAY)).toEqual({ text: "buy milk" });
    expect(parseQuickAdd("   ", TODAY)).toEqual({ text: "" });
  });

  it("reads a priority", () => {
    expect(parseQuickAdd("fix the roof p1", TODAY)).toEqual({ text: "fix the roof", priority: 1 });
    expect(parseQuickAdd("P3 tidy up", TODAY)).toEqual({ text: "tidy up", priority: 3 });
    expect(parseQuickAdd("p5 is not one", TODAY)).toEqual({ text: "p5 is not one" });
  });

  it("reads a project, keeping its case", () => {
    expect(parseQuickAdd("renew passport #Admin_2026", TODAY)).toEqual({
      text: "renew passport",
      project: "Admin_2026",
    });
    expect(parseQuickAdd("#home-fix tap", TODAY)).toEqual({ text: "tap", project: "home-fix" });
    // Not projects: a bare hash, or one with disallowed characters.
    expect(parseQuickAdd("issue # 12", TODAY)).toEqual({ text: "issue # 12" });
    expect(parseQuickAdd("look at #a.b", TODAY)).toEqual({ text: "look at #a.b" });
  });

  it("reads today and tomorrow", () => {
    expect(parseQuickAdd("call mom today", TODAY)).toEqual({ text: "call mom", due: "2026-09-09" });
    expect(parseQuickAdd("call mom Tomorrow", TODAY)).toEqual({ text: "call mom", due: "2026-09-10" });
  });

  it("reads next week and in N days", () => {
    expect(parseQuickAdd("plan trip next week", TODAY)).toEqual({ text: "plan trip", due: "2026-09-16" });
    expect(parseQuickAdd("follow up in 3 days", TODAY)).toEqual({ text: "follow up", due: "2026-09-12" });
    expect(parseQuickAdd("follow up in 1 day", TODAY)).toEqual({ text: "follow up", due: "2026-09-10" });
    // "next" or "in" alone are plain words.
    expect(parseQuickAdd("read the next chapter", TODAY)).toEqual({ text: "read the next chapter" });
    expect(parseQuickAdd("check in with Sam", TODAY)).toEqual({ text: "check in with Sam" });
  });

  it("reads a weekday as the next one, today included, rolling over the week", () => {
    // TODAY is a Wednesday.
    expect(parseQuickAdd("gym wed", TODAY).due).toBe("2026-09-09");
    expect(parseQuickAdd("gym Friday", TODAY).due).toBe("2026-09-11");
    expect(parseQuickAdd("gym mon", TODAY).due).toBe("2026-09-14");
    expect(parseQuickAdd("gym tuesday", TODAY).due).toBe("2026-09-15");
    expect(parseQuickAdd("gym sun", TODAY).due).toBe("2026-09-13");
  });

  it("reads an explicit date, and only a real one", () => {
    expect(parseQuickAdd("taxes 2027-04-15", TODAY)).toEqual({ text: "taxes", due: "2027-04-15" });
    expect(parseQuickAdd("taxes 2027-02-30", TODAY)).toEqual({ text: "taxes 2027-02-30" });
  });

  it("takes everything from one line", () => {
    expect(parseQuickAdd("call mom tomorrow p1 #errands", TODAY)).toEqual({
      text: "call mom",
      due: "2026-09-10",
      priority: 1,
      project: "errands",
    });
  });

  it("lets the first date win and keeps the rest as text", () => {
    expect(parseQuickAdd("today or tomorrow", TODAY)).toEqual({ text: "or tomorrow", due: "2026-09-09" });
  });

  it("ignores trailing punctuation on a token", () => {
    expect(parseQuickAdd("call mom tomorrow, p2.", TODAY)).toEqual({
      text: "call mom",
      due: "2026-09-10",
      priority: 2,
    });
  });
});

describe("taskFromRecord", () => {
  it("maps a full record", () => {
    const value = {
      $type: TASK_COLLECTION,
      text: "call mom",
      notes: "about the weekend",
      due: "2026-09-10",
      priority: 2,
      project: "family",
      done: "2026-09-08T10:00:00.000Z",
      createdAt: "2026-09-01T12:00:00.000Z",
    };
    const t = taskFromRecord(record({ value }));
    expect(t).toEqual({
      recordValue: value,
      rkey: "3lk2vqm4c7s2n",
      text: "call mom",
      notes: "about the weekend",
      due: "2026-09-10",
      priority: 2,
      project: "family",
      done: "2026-09-08T10:00:00.000Z",
      createdAt: "2026-09-01T12:00:00.000Z",
    });
  });

  it("defaults priority to 4 and clamps it into range", () => {
    const at = (priority: unknown) =>
      taskFromRecord(record({ value: { text: "x", priority, createdAt: "c" } }))!.priority;
    expect(at(undefined)).toBe(4);
    expect(at("1")).toBe(4);
    expect(at(0)).toBe(1);
    expect(at(9)).toBe(4);
    expect(at(2.4)).toBe(2);
  });

  it("drops a malformed due day and blank optionals", () => {
    const t = taskFromRecord(
      record({ value: { text: "x", due: "next tuesday", project: "  ", notes: "", createdAt: "c" } }),
    );
    expect(t).not.toBeNull();
    expect(t).not.toHaveProperty("due");
    expect(t).not.toHaveProperty("project");
    expect(t).not.toHaveProperty("notes");
    expect(t).not.toHaveProperty("done");
  });

  it("falls back to the rkey's time when createdAt is missing", () => {
    const t = taskFromRecord(record({ value: { text: "x" } }));
    expect(t!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("rejects another collection, and missing or blank text", () => {
    expect(taskFromRecord(record({ collection: "computer.spaces.note" }))).toBeNull();
    expect(taskFromRecord(record({ value: { createdAt: "c" } }))).toBeNull();
    expect(taskFromRecord(record({ value: { text: "   " } }))).toBeNull();
    expect(taskFromRecord(record({ value: { text: 7 } }))).toBeNull();
    expect(taskFromRecord(record({ value: null }))).toBeNull();
  });
});

describe("taskRecord", () => {
  it("writes only what is set, and never priority 4", () => {
    expect(
      taskRecord({ text: " call mom ", priority: 4, notes: " ", project: "", createdAt: "c" }),
    ).toEqual({ $type: TASK_COLLECTION, text: "call mom", createdAt: "c" });
    expect(
      taskRecord({
        text: "x",
        priority: 1,
        due: "2026-09-10",
        project: "errands",
        notes: "n",
        done: "d",
        createdAt: "c",
      }),
    ).toEqual({
      $type: TASK_COLLECTION,
      text: "x",
      notes: "n",
      due: "2026-09-10",
      priority: 1,
      project: "errands",
      done: "d",
      createdAt: "c",
    });
  });
});

describe("due days", () => {
  it("counts whole days from today", () => {
    expect(daysUntil("2026-09-09", TODAY)).toBe(0);
    expect(daysUntil("2026-09-10", TODAY)).toBe(1);
    expect(daysUntil("2026-09-01", TODAY)).toBe(-8);
    expect(daysUntil("2027-01-01", TODAY)).toBe(114);
  });

  it("names a due day", () => {
    expect(dueLabel("2026-09-09", TODAY)).toBe("today");
    expect(dueLabel("2026-09-10", TODAY)).toBe("tomorrow");
    expect(dueLabel("2026-09-11", TODAY)).toBe("fri");
    expect(dueLabel("2026-09-15", TODAY)).toBe("tue");
    expect(dueLabel("2026-09-16", TODAY)).toBe("Sep 16");
    expect(dueLabel("2026-09-01", TODAY)).toBe("Sep 1");
    expect(dueLabel("2027-01-01", TODAY)).toBe("Jan 1, 2027");
  });

  it("states where a task stands", () => {
    expect(dueState({ due: "2026-09-08" }, TODAY)).toBe("overdue");
    expect(dueState({ due: "2026-09-09" }, TODAY)).toBe("today");
    expect(dueState({ due: "2026-09-10" }, TODAY)).toBe("upcoming");
    expect(dueState({}, TODAY)).toBe("none");
  });

  it("calls the next seven days upcoming, today included", () => {
    expect(isUpcoming({ due: "2026-09-08" }, TODAY)).toBe(false);
    expect(isUpcoming({ due: "2026-09-09" }, TODAY)).toBe(true);
    expect(isUpcoming({ due: "2026-09-15" }, TODAY)).toBe(true);
    expect(isUpcoming({ due: "2026-09-16" }, TODAY)).toBe(false);
    expect(isUpcoming({}, TODAY)).toBe(false);
  });
});

describe("sortTasks", () => {
  it("orders open tasks by due, priority, then newest, and completed after", () => {
    const tasks: Task[] = [
      task({ rkey: "done-old", done: "2026-09-05T00:00:00.000Z" }),
      task({ rkey: "no-due-p2", priority: 2, createdAt: "2026-09-02T00:00:00.000Z" }),
      task({ rkey: "no-due-p4-new", createdAt: "2026-09-08T00:00:00.000Z" }),
      task({ rkey: "no-due-p4-old", createdAt: "2026-09-03T00:00:00.000Z" }),
      task({ rkey: "today-p3", due: "2026-09-09", priority: 3 }),
      task({ rkey: "today-p1", due: "2026-09-09", priority: 1 }),
      task({ rkey: "done-new", done: "2026-09-08T00:00:00.000Z" }),
      task({ rkey: "next-week", due: "2026-09-16" }),
      task({ rkey: "overdue", due: "2026-09-01", priority: 4 }),
    ];
    const sorted = sortTasks(tasks);
    expect(sorted.map((t) => t.rkey)).toEqual([
      "overdue",
      "today-p1",
      "today-p3",
      "next-week",
      "no-due-p2",
      "no-due-p4-new",
      "no-due-p4-old",
      "done-new",
      "done-old",
    ]);
    // The input is unchanged.
    expect(tasks[0].rkey).toBe("done-old");
  });
});

describe("projectsOf", () => {
  it("lists projects sorted, counting only open tasks", () => {
    const tasks: Task[] = [
      task({ rkey: "a", project: "work" }),
      task({ rkey: "b", project: "Errands" }),
      task({ rkey: "c", project: "work", done: "d" }),
      task({ rkey: "d", project: "work" }),
      task({ rkey: "e" }),
      task({ rkey: "f", project: "zzz", done: "d" }),
    ];
    expect(projectsOf(tasks)).toEqual([
      { name: "Errands", open: 1 },
      { name: "work", open: 2 },
      { name: "zzz", open: 0 },
    ]);
  });
});

describe("parseQuickAdd past days", () => {
  const today = new Date(2026, 8, 6, 12, 0, 0);
  it("understands yesterday and last week", () => {
    expect(parseQuickAdd("finish project yesterday", today)).toMatchObject({
      text: "finish project",
      due: "2026-09-05",
    });
    expect(parseQuickAdd("send invoice last week", today)).toMatchObject({
      text: "send invoice",
      due: "2026-08-30",
    });
  });
});

describe("parseQuickAdd: words that look like object keys", () => {
  it("keeps constructor as text, not a weekday", () => {
    const today = new Date(2026, 8, 6, 12);
    expect(parseQuickAdd("Call the constructor", today)).toEqual({ text: "Call the constructor" });
  });
});
