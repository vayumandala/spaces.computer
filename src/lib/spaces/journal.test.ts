import { describe, expect, it } from "vitest";
import {
  dateLabel,
  dayLabel,
  entryFromRecord,
  entryRecord,
  firstLine,
  fullDate,
  matchLine,
  mergeTexts,
  monthGrid,
  monthLabel,
  monthOf,
  shiftDay,
  shiftMonth,
  dayForKey,
  streak,
  type Entry,
} from "./journal";
import { JOURNAL_COLLECTION, TASK_COLLECTION } from "./home";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";

const ME = "did:plc:me";

// A Sunday, mid-afternoon local time.
const TODAY = new Date(2026, 8, 6, 15, 30);

function record(over: Partial<SpaceRecord> & { value?: unknown }): SpaceRecord {
  return {
    collection: JOURNAL_COLLECTION,
    rkey: "2026-09-06",
    cid: null,
    rev: "3lk2vqm4c7s2n",
    author: ME,
    value: {
      $type: JOURNAL_COLLECTION,
      text: "Slept in.",
      createdAt: "2026-09-06T12:00:00.000Z",
    },
    ...over,
  };
}

const entry = (day: string): Pick<Entry, "day"> => ({ day });

describe("entryFromRecord", () => {
  it("reads an entry keyed by its day", () => {
    expect(entryFromRecord(record({}))).toEqual({
      day: "2026-09-06",
      text: "Slept in.",
      format: "text/plain",
      createdAt: "2026-09-06T12:00:00.000Z",
    });
  });

  it("keeps markdown and updatedAt when present", () => {
    const e = entryFromRecord(
      record({
        value: {
          text: "# Sunday",
          format: "text/markdown",
          createdAt: "2026-09-06T12:00:00.000Z",
          updatedAt: "2026-09-06T13:00:00.000Z",
        },
      }),
    );
    expect(e?.format).toBe("text/markdown");
    expect(e?.updatedAt).toBe("2026-09-06T13:00:00.000Z");
  });

  it("allows an empty text", () => {
    expect(entryFromRecord(record({ value: { text: "", createdAt: "x" } }))?.text).toBe("");
  });

  it("rejects a key that is not a day", () => {
    expect(entryFromRecord(record({ rkey: "3lk2vqm4c7s2n" }))).toBeNull();
    expect(entryFromRecord(record({ rkey: "2026-02-30" }))).toBeNull();
    expect(entryFromRecord(record({ rkey: "2026-9-6" }))).toBeNull();
  });

  it("rejects another collection and a missing text", () => {
    expect(entryFromRecord(record({ collection: TASK_COLLECTION }))).toBeNull();
    expect(entryFromRecord(record({ value: { createdAt: "x" } }))).toBeNull();
    expect(entryFromRecord(record({ value: null }))).toBeNull();
  });
});

describe("entryRecord", () => {
  it("leaves the plain-text default and a missing updatedAt out", () => {
    expect(
      entryRecord({ day: "2026-09-06", text: "hi", format: "text/plain", createdAt: "c" }),
    ).toEqual({ $type: JOURNAL_COLLECTION, text: "hi", createdAt: "c" });
  });

  it("writes markdown and updatedAt when set", () => {
    expect(
      entryRecord({
        day: "2026-09-06",
        text: "hi",
        format: "text/markdown",
        createdAt: "c",
        updatedAt: "u",
      }),
    ).toEqual({ $type: JOURNAL_COLLECTION, text: "hi", format: "text/markdown", createdAt: "c", updatedAt: "u" });
  });
});

describe("dayLabel", () => {
  it("names today and yesterday", () => {
    expect(dayLabel("2026-09-06", TODAY)).toBe("Today");
    expect(dayLabel("2026-09-05", TODAY)).toBe("Yesterday");
  });

  it("gives other days a weekday and date", () => {
    expect(dayLabel("2026-09-03", TODAY)).toBe("Thu, Sep 3");
    expect(dayLabel("2026-01-01", TODAY)).toBe("Thu, Jan 1");
  });

  it("adds the year when it is not this year", () => {
    expect(dayLabel("2025-12-31", TODAY)).toBe("Wed, Dec 31, 2025");
  });

  it("writes the full date", () => {
    expect(fullDate("2026-09-06")).toBe("Sunday, September 6, 2026");
  });

  it("dates today and yesterday too, for the row under the label", () => {
    expect(dateLabel("2026-09-06", TODAY)).toBe("Sun, Sep 6");
    expect(dateLabel("2026-09-05", TODAY)).toBe("Sat, Sep 5");
  });
});

describe("shiftDay", () => {
  it("crosses month and year ends", () => {
    expect(shiftDay("2026-09-01", -1)).toBe("2026-08-31");
    expect(shiftDay("2025-12-31", 1)).toBe("2026-01-01");
    expect(shiftDay("2026-09-06", 0)).toBe("2026-09-06");
  });
});

describe("firstLine", () => {
  it("takes the first line with something on it, trimmed", () => {
    expect(firstLine("\n\n   Slept in.  \nThen coffee.")).toBe("Slept in.");
  });

  it("is empty for empty text", () => {
    expect(firstLine("")).toBe("");
    expect(firstLine("  \n \n")).toBe("");
  });

  it("keeps a long line whole", () => {
    expect(firstLine(`${"x".repeat(100)}\nmore`)).toBe("x".repeat(100));
  });
});

describe("streak", () => {
  it("counts back from today", () => {
    expect(streak([entry("2026-09-06"), entry("2026-09-05"), entry("2026-09-04")], TODAY)).toBe(3);
  });

  it("counts back from yesterday when today is not written yet", () => {
    expect(streak([entry("2026-09-05"), entry("2026-09-04")], TODAY)).toBe(2);
  });

  it("stops at a gap", () => {
    expect(streak([entry("2026-09-06"), entry("2026-09-04"), entry("2026-09-03")], TODAY)).toBe(1);
  });

  it("is zero with nothing recent", () => {
    expect(streak([], TODAY)).toBe(0);
    expect(streak([entry("2026-09-04")], TODAY)).toBe(0);
  });

  it("is one for today alone", () => {
    expect(streak([entry("2026-09-06")], TODAY)).toBe(1);
  });
});

describe("mergeTexts", () => {
  it("keeps a short addition that happens to appear elsewhere in theirs", () => {
    expect(mergeTexts("Morning. Took a look at the car.", "Morning. ok", "Morning.")).toBe(
      "Morning. Took a look at the car.\n\nok",
    );
  });

  it("applies edits on touching ranges from both sides", () => {
    expect(mergeTexts("ac", "ab", "abc")).toBe("a");
    expect(mergeTexts("aXc", "abYc", "abc")).toBe("aXYc");
    expect(mergeTexts("abc!", "Zabc", "abc")).toBe("Zabc!");
  });

  it("keeps both insertions at the same point", () => {
    expect(mergeTexts("abT", "abO", "ab")).toBe("abT\n\nO");
  });

  it("takes ours when it continues theirs", () => {
    expect(mergeTexts("Slept in.", "Slept in. Then ran.")).toBe("Slept in. Then ran.");
  });
  it("takes theirs when it continues ours", () => {
    expect(mergeTexts("Slept in. Then ran.", "Slept in.")).toBe("Slept in. Then ran.");
  });
  it("keeps both when they differ, theirs first", () => {
    expect(mergeTexts("Slept in.\n", "  Ran.")).toBe("Slept in.\n\nRan.");
  });
  it("is the same text when both are the same", () => {
    expect(mergeTexts("Ran.", "Ran.")).toBe("Ran.");
  });
  it("keeps a change of ours elsewhere in the text and what theirs added", () => {
    expect(mergeTexts("Morning.\n\nPhone.", "Evening.", "Morning.")).toBe("Evening.\n\nPhone.");
  });
  it("keeps their deletion when ours did not touch it", () => {
    expect(mergeTexts("A. C.", "A. B. C. D.", "A. B. C.")).toBe("A. B. C. D.".replace("B. ", ""));
  });
  it("adds only what we added when both grew from the same base", () => {
    expect(mergeTexts("Coffee.\nRan.", "Coffee.\nCalled mum.", "Coffee.")).toBe("Coffee.\nRan.\n\nCalled mum.");
    expect(mergeTexts("Coffee.\nRan.", "Coffee.\n  ", "Coffee.")).toBe("Coffee.\nRan.");
  });
});

describe("months", () => {
  it("names a month and finds a day's month", () => {
    expect(monthOf("2026-09-06")).toBe("2026-09");
    expect(monthLabel("2026-09")).toBe("September 2026");
  });
  it("steps across a year end either way", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-09", -12)).toBe("2025-09");
  });
  it("lays a month out in weeks starting on Sunday", () => {
    const rows = monthGrid("2026-09");
    // September 2026 starts on a Tuesday and has 30 days.
    expect(rows[0]).toEqual([null, null, "2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-05"]);
    expect(rows[4]).toEqual(["2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", null, null, null]);
    expect(rows.every((r) => r.length === 7)).toBe(true);
  });
  it("is always six rows, so the calendar never changes height", () => {
    // February 2026 fits in four rows. August 2026 (starts Saturday, 31 days) needs six.
    expect(monthGrid("2026-02")).toHaveLength(6);
    expect(monthGrid("2026-09")).toHaveLength(6);
    expect(monthGrid("2026-08")).toHaveLength(6);
    expect(monthGrid("2026-02")[5]).toEqual([null, null, null, null, null, null, null]);
  });
});

describe("matchLine", () => {
  it("finds the line with the term, whatever the case", () => {
    expect(matchLine("Slept in.\nRan by the River.\nRead.", "river")).toBe("Ran by the River.");
  });
  it("is empty for no match or a blank term", () => {
    expect(matchLine("Slept in.", "run")).toBe("");
    expect(matchLine("Slept in.", "  ")).toBe("");
  });
  it("keeps a long line whole", () => {
    const line = `${"a".repeat(100)} needle ${"b".repeat(100)}`;
    expect(matchLine(`Slept in.\n  ${line}  \nRead.`, "needle")).toBe(line);
  });
});

describe("dayForKey", () => {
  // 2026-09-16 is a Wednesday.
  it("moves a day, or a week, either way, across months", () => {
    expect(dayForKey("2026-09-16", "ArrowLeft")).toBe("2026-09-15");
    expect(dayForKey("2026-09-16", "ArrowRight")).toBe("2026-09-17");
    expect(dayForKey("2026-09-16", "ArrowUp")).toBe("2026-09-09");
    expect(dayForKey("2026-09-16", "ArrowDown")).toBe("2026-09-23");
    expect(dayForKey("2026-09-01", "ArrowLeft")).toBe("2026-08-31");
    expect(dayForKey("2026-12-28", "ArrowDown")).toBe("2027-01-04");
  });

  it("goes to the week's Sunday or Saturday", () => {
    expect(dayForKey("2026-09-16", "Home")).toBe("2026-09-13");
    expect(dayForKey("2026-09-16", "End")).toBe("2026-09-19");
    expect(dayForKey("2026-09-13", "Home")).toBe("2026-09-13");
    expect(dayForKey("2026-09-19", "End")).toBe("2026-09-19");
  });

  it("goes a month back or on, to the month's last day when it is shorter", () => {
    expect(dayForKey("2026-09-16", "PageUp")).toBe("2026-08-16");
    expect(dayForKey("2026-09-16", "PageDown")).toBe("2026-10-16");
    expect(dayForKey("2026-03-31", "PageUp")).toBe("2026-02-28");
    expect(dayForKey("2026-01-31", "PageDown")).toBe("2026-02-28");
    expect(dayForKey("2026-12-15", "PageDown")).toBe("2027-01-15");
  });

  it("takes no other key", () => {
    expect(dayForKey("2026-09-16", "Enter")).toBeNull();
    expect(dayForKey("2026-09-16", "a")).toBeNull();
  });
});
