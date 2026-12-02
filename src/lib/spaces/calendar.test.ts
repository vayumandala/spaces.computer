import { describe, expect, it } from "vitest";
import {
  eventFromRecord,
  eventRecord,
  eventsOn,
  formatTime,
  isMultiDay,
  isTime,
  occurrence,
  parseEventQuickAdd,
  shortDate,
  shortTime,
  sortEvents,
  spansDay,
  timeRange,
  type CalEvent,
} from "./calendar";
import { EVENT_COLLECTION, TASK_COLLECTION } from "./home";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";

const ME = "did:plc:me";

// A Sunday, mid-afternoon local time.
const TODAY = new Date(2026, 8, 6, 15, 30);

function record(over: Partial<SpaceRecord> & { value?: unknown }): SpaceRecord {
  return {
    collection: EVENT_COLLECTION,
    rkey: "3lk2vqm4c7s2n",
    cid: null,
    rev: "3lk2vqm4c7s2n",
    author: ME,
    value: {
      $type: EVENT_COLLECTION,
      title: "Lunch with Sam",
      day: "2026-09-06",
      start: "12:30",
      end: "13:30",
      tz: "America/New_York",
      createdAt: "2026-09-06T12:00:00.000Z",
    },
    ...over,
  };
}

function ev(over: Partial<CalEvent> & { rkey: string }): CalEvent {
  return { title: "x", day: "2026-09-06", createdAt: "2026-09-01T00:00:00.000Z", ...over };
}

describe("event source", () => {
  it("retains the original note address when a native event is read, edited, and rewritten", () => {
    const source = "at:space/did:plc:owner/pebble.voice.notes/self/did:plc:writer/pebble.voice.note/note1";
    const value = eventRecord({ title: "Dentist", day: "2026-10-02", createdAt: "2026-10-01T12:00:00Z", source });
    const read = eventFromRecord(record({ value }))!;
    expect(read.source).toBe(source);
    expect(eventRecord({ ...read, title: "Dentist checkup", start: "15:00" }).source).toBe(source);
    expect(eventRecord({ ...read, source: undefined })).not.toHaveProperty("source");
  });
});

describe("isTime", () => {
  it("accepts HH:MM in 24-hour time and nothing else", () => {
    expect(isTime("00:00")).toBe(true);
    expect(isTime("09:30")).toBe(true);
    expect(isTime("23:59")).toBe(true);
    expect(isTime("24:00")).toBe(false);
    expect(isTime("9:30")).toBe(false);
    expect(isTime("12:60")).toBe(false);
    expect(isTime("3pm")).toBe(false);
    expect(isTime("")).toBe(false);
  });
});

describe("eventFromRecord", () => {
  it("maps a full record", () => {
    const input = record({});
    expect(eventFromRecord(input)).toEqual({
      storedValue: input.value,
      rkey: "3lk2vqm4c7s2n",
      title: "Lunch with Sam",
      day: "2026-09-06",
      start: "12:30",
      end: "13:30",
      tz: "America/New_York",
      createdAt: "2026-09-06T12:00:00.000Z",
    });
  });

  it("keeps a span, location, notes and updatedAt when set", () => {
    const e = eventFromRecord(
      record({
        value: {
          title: "Trip",
          day: "2026-09-20",
          endDay: "2026-09-24",
          location: "Lisbon",
          notes: "Pack light.",
          createdAt: "c",
          updatedAt: "u",
        },
      }),
    );
    expect(e).toMatchObject({
      endDay: "2026-09-24",
      location: "Lisbon",
      notes: "Pack light.",
      updatedAt: "u",
    });
    expect(e?.start).toBeUndefined();
  });

  it("drops optional fields that do not parse, and keeps the event", () => {
    const e = eventFromRecord(
      record({
        value: {
          title: "x",
          day: "2026-09-06",
          endDay: "2026-09-05",
          start: "3pm",
          end: "16:00",
          tz: "  ",
          location: "",
          notes: 7,
          createdAt: "c",
        },
      }),
    );
    expect(e?.storedValue).toMatchObject({ start: "3pm", notes: 7 });
    const { storedValue, ...view } = e!;
    expect(view).toEqual({ rkey: "3lk2vqm4c7s2n", title: "x", day: "2026-09-06", createdAt: "c" });
  });

  it("drops an end that has no start", () => {
    const e = eventFromRecord(
      record({ value: { title: "x", day: "2026-09-06", end: "16:00", createdAt: "c" } }),
    );
    expect(e?.end).toBeUndefined();
  });

  it("drops an endDay equal to the day", () => {
    const e = eventFromRecord(
      record({ value: { title: "x", day: "2026-09-06", endDay: "2026-09-06", createdAt: "c" } }),
    );
    expect(e?.endDay).toBeUndefined();
  });

  it("falls back to the rkey's time when createdAt is missing", () => {
    const e = eventFromRecord(record({ value: { title: "x", day: "2026-09-06" } }));
    expect(e?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("rejects another collection, a missing or blank title, and a bad day", () => {
    expect(eventFromRecord(record({ collection: TASK_COLLECTION }))).toBeNull();
    expect(eventFromRecord(record({ value: { day: "2026-09-06", createdAt: "c" } }))).toBeNull();
    expect(eventFromRecord(record({ value: { title: "  ", day: "2026-09-06", createdAt: "c" } }))).toBeNull();
    expect(eventFromRecord(record({ value: { title: "x", day: "2026-02-30", createdAt: "c" } }))).toBeNull();
    expect(eventFromRecord(record({ value: { title: "x", createdAt: "c" } }))).toBeNull();
    expect(eventFromRecord(record({ value: null }))).toBeNull();
  });
});

describe("eventRecord", () => {
  it("writes only what is set", () => {
    expect(
      eventRecord({ title: " Lunch ", day: "2026-09-06", createdAt: "c" }),
    ).toEqual({ $type: EVENT_COLLECTION, title: "Lunch", day: "2026-09-06", createdAt: "c" });
  });

  it("writes every field when set", () => {
    expect(
      eventRecord({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
        tz: "Europe/Lisbon",
        location: "Lisbon",
        notes: "n",
        createdAt: "c",
        updatedAt: "u",
      }),
    ).toEqual({
      $type: EVENT_COLLECTION,
      title: "Trip",
      day: "2026-09-20",
      endDay: "2026-09-24",
      tz: "Europe/Lisbon",
      location: "Lisbon",
      notes: "n",
      createdAt: "c",
      updatedAt: "u",
    });
  });

  it("leaves out a bad time, an end without a start, an endDay not after the day, and blanks", () => {
    expect(
      eventRecord({
        title: "x",
        day: "2026-09-06",
        endDay: "2026-09-06",
        end: "16:00",
        tz: "",
        location: "  ",
        notes: "",
        createdAt: "c",
      }),
    ).toEqual({ $type: EVENT_COLLECTION, title: "x", day: "2026-09-06", createdAt: "c" });
    expect(eventRecord({ title: "x", day: "2026-09-06", start: "3pm", createdAt: "c" }).start).toBeUndefined();
  });

  it("stamps createdAt when none is given", () => {
    expect(eventRecord({ title: "x", day: "2026-09-06", createdAt: "" }).createdAt).toMatch(/T/);
  });
});

describe("days and spans", () => {
  it("says which days an event falls on", () => {
    const one = ev({ rkey: "a", day: "2026-09-06" });
    expect(spansDay(one, "2026-09-06")).toBe(true);
    expect(spansDay(one, "2026-09-07")).toBe(false);
    const trip = ev({ rkey: "b", day: "2026-09-20", endDay: "2026-09-24" });
    expect(spansDay(trip, "2026-09-19")).toBe(false);
    expect(spansDay(trip, "2026-09-20")).toBe(true);
    expect(spansDay(trip, "2026-09-22")).toBe(true);
    expect(spansDay(trip, "2026-09-24")).toBe(true);
    expect(spansDay(trip, "2026-09-25")).toBe(false);
  });

  it("knows a multi-day event", () => {
    expect(isMultiDay(ev({ rkey: "a" }))).toBe(false);
    expect(isMultiDay(ev({ rkey: "a", endDay: "2026-09-08" }))).toBe(true);
    expect(isMultiDay(ev({ rkey: "a", endDay: "2026-09-06" }))).toBe(false);
  });
});

describe("eventsOn and sortEvents", () => {
  const trip = ev({ rkey: "trip", title: "Trip", day: "2026-09-05", endDay: "2026-09-08" });
  const dentist = ev({ rkey: "dentist", title: "Dentist", day: "2026-09-06", start: "15:00" });
  const standup = ev({ rkey: "standup", title: "Standup", day: "2026-09-06", start: "09:30", end: "09:45" });
  const birthday = ev({ rkey: "bday", title: "Birthday", day: "2026-09-06" });
  const anniversary = ev({ rkey: "anniv", title: "anniversary", day: "2026-09-06" });
  const other = ev({ rkey: "other", title: "Other", day: "2026-09-07", start: "08:00" });
  const all = [other, dentist, birthday, standup, trip, anniversary];

  it("lists a day's events: all-day first, then by start, then title", () => {
    expect(eventsOn(all, "2026-09-06").map((e) => e.rkey)).toEqual([
      "anniv",
      "bday",
      "trip",
      "standup",
      "dentist",
    ]);
    expect(eventsOn(all, "2026-09-07").map((e) => e.rkey)).toEqual(["trip", "other"]);
    expect(eventsOn(all, "2026-09-09")).toEqual([]);
  });

  it("sorts everything by day, then time", () => {
    expect(sortEvents(all).map((e) => e.rkey)).toEqual([
      "trip",
      "anniv",
      "bday",
      "standup",
      "dentist",
      "other",
    ]);
  });
});

describe("time labels", () => {
  it("formats a time", () => {
    expect(formatTime("15:00")).toBe("3 PM");
    expect(formatTime("09:30")).toBe("9:30 AM");
    expect(formatTime("12:00")).toBe("12 PM");
    expect(formatTime("00:00")).toBe("12 AM");
    expect(formatTime("00:05")).toBe("12:05 AM");
    expect(formatTime("23:59")).toBe("11:59 PM");
  });

  it("shortens a time for a chip", () => {
    expect(shortTime("15:00")).toBe("3p");
    expect(shortTime("09:30")).toBe("9:30a");
    expect(shortTime("12:00")).toBe("12p");
    expect(shortTime("00:00")).toBe("12a");
  });

  it("writes a short date", () => {
    expect(shortDate("2026-09-20")).toBe("Sep 20");
    expect(shortDate("2027-01-02")).toBe("Jan 2");
  });

  it("phrases when an event is", () => {
    expect(timeRange({ day: "2026-09-06", start: "15:00", end: "16:30" })).toBe("3 PM to 4:30 PM");
    expect(timeRange({ day: "2026-09-06", start: "15:00" })).toBe("3 PM");
    expect(timeRange({ day: "2026-09-06" })).toBe("all day");
    expect(timeRange({ day: "2026-09-20", endDay: "2026-09-24" })).toBe("Sep 20 to Sep 24");
    expect(timeRange({ day: "2026-12-30", endDay: "2027-01-02", start: "09:00" })).toBe("Dec 30 to Jan 2");
  });
});

describe("parseEventQuickAdd", () => {
  it("rolls Feb 29 forward to the next year that has it", () => {
    const out = parseEventQuickAdd("Birthday feb 29", new Date(2026, 8, 11));
    expect(out.day).toBe("2028-02-29");
  });

  const parse = (s: string) => parseEventQuickAdd(s, TODAY);

  it("leaves a plain line as the title, with no day", () => {
    expect(parse("Lunch with Sam")).toEqual({ title: "Lunch with Sam" });
    expect(parse("  two   spaces  ")).toEqual({ title: "two spaces" });
    expect(parse("")).toEqual({ title: "" });
  });

  describe("date words", () => {
    it("reads today, tomorrow and yesterday", () => {
      expect(parse("Dentist today")).toEqual({ title: "Dentist", day: "2026-09-06" });
      expect(parse("Dentist tomorrow")).toEqual({ title: "Dentist", day: "2026-09-07" });
      expect(parse("Dentist yesterday")).toEqual({ title: "Dentist", day: "2026-09-05" });
    });

    it("reads a weekday as the coming one, today included", () => {
      expect(parse("Standup mon")).toEqual({ title: "Standup", day: "2026-09-07" });
      expect(parse("Standup Monday")).toEqual({ title: "Standup", day: "2026-09-07" });
      expect(parse("Brunch sunday")).toEqual({ title: "Brunch", day: "2026-09-06" });
      expect(parse("Review sat")).toEqual({ title: "Review", day: "2026-09-12" });
    });

    it("reads next before a weekday as never today", () => {
      expect(parse("Brunch next sunday")).toEqual({ title: "Brunch", day: "2026-09-13" });
      expect(parse("Standup next mon")).toEqual({ title: "Standup", day: "2026-09-07" });
    });

    it("reads next week, last week and in N days", () => {
      expect(parse("Review next week")).toEqual({ title: "Review", day: "2026-09-13" });
      expect(parse("Review last week")).toEqual({ title: "Review", day: "2026-08-30" });
      expect(parse("Review in 3 days")).toEqual({ title: "Review", day: "2026-09-09" });
      expect(parse("Review in 1 day")).toEqual({ title: "Review", day: "2026-09-07" });
    });

    it("reads an explicit date, and only a real one", () => {
      expect(parse("Launch 2026-10-01")).toEqual({ title: "Launch", day: "2026-10-01" });
      expect(parse("Launch 2026-02-30")).toEqual({ title: "Launch 2026-02-30" });
    });

    it("reads a month and day in any case or spelling", () => {
      expect(parse("Trip sep 20")).toEqual({ title: "Trip", day: "2026-09-20" });
      expect(parse("Trip Sep 20")).toEqual({ title: "Trip", day: "2026-09-20" });
      expect(parse("Trip Sept 20")).toEqual({ title: "Trip", day: "2026-09-20" });
      expect(parse("Trip september 20")).toEqual({ title: "Trip", day: "2026-09-20" });
      expect(parse("Trip sep 20th")).toEqual({ title: "Trip", day: "2026-09-20" });
      expect(parse("Trip sep 1st")).toEqual({ title: "Trip", day: "2027-09-01" });
    });

    it("rolls a month-day that has passed to next year, today itself staying", () => {
      expect(parse("Party jan 5")).toEqual({ title: "Party", day: "2027-01-05" });
      expect(parse("Party sep 5")).toEqual({ title: "Party", day: "2027-09-05" });
      expect(parse("Party sep 6")).toEqual({ title: "Party", day: "2026-09-06" });
    });

    it("takes a year after a month-day as written", () => {
      expect(parse("Party jan 5 2026")).toEqual({ title: "Party", day: "2026-01-05" });
      expect(parse("Party jan 5, 2028")).toEqual({ title: "Party", day: "2028-01-05" });
    });

    it("reads a numeric month/day", () => {
      expect(parse("Sync 9/20")).toEqual({ title: "Sync", day: "2026-09-20" });
      expect(parse("Sync 1/5")).toEqual({ title: "Sync", day: "2027-01-05" });
      expect(parse("Sync 1/5/2026")).toEqual({ title: "Sync", day: "2026-01-05" });
      expect(parse("Sync 1/5/28")).toEqual({ title: "Sync", day: "2028-01-05" });
      expect(parse("Sync 13/5")).toEqual({ title: "Sync 13/5" });
    });

    it("leaves a month name alone when no day follows", () => {
      expect(parse("Plan for may")).toEqual({ title: "Plan for may" });
      expect(parse("March of the penguins")).toEqual({ title: "March of the penguins" });
    });

    it("lets the first date win and keeps the rest as title", () => {
      expect(parse("Call tomorrow about friday")).toEqual({
        title: "Call about friday",
        day: "2026-09-07",
      });
    });

    it("drops an at or on that only introduced the date", () => {
      expect(parse("Dinner on sep 20")).toEqual({ title: "Dinner", day: "2026-09-20" });
      expect(parse("Dinner on")).toEqual({ title: "Dinner" });
      expect(parse("Dinner at")).toEqual({ title: "Dinner" });
    });

    it("ignores trailing punctuation on a date word", () => {
      expect(parse("Dentist tomorrow, then lunch")).toEqual({
        title: "Dentist then lunch",
        day: "2026-09-07",
      });
    });
  });

  describe("date ranges", () => {
    it("reads two dates joined by to or a dash", () => {
      expect(parse("Trip sep 20 to sep 24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip sep 20 - sep 24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip 9/20 to 9/24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip 2026-09-20 to 2026-09-24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
    });

    it("reads a bare day number as the end, in the same month", () => {
      expect(parse("Trip sep 20 to 24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip sep 20-24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip sep 20 - 24th")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
      expect(parse("Trip 9/20-9/24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
    });

    it("carries a bare end day into the next month when it comes before", () => {
      expect(parse("Trip sep 28 to 3")).toEqual({
        title: "Trip",
        day: "2026-09-28",
        endDay: "2026-10-03",
      });
      expect(parse("Trip dec 30 to 2")).toEqual({
        title: "Trip",
        day: "2026-12-30",
        endDay: "2027-01-02",
      });
    });

    it("resolves the end against the start, across a year end", () => {
      expect(parse("Away dec 30 to jan 2")).toEqual({
        title: "Away",
        day: "2026-12-30",
        endDay: "2027-01-02",
      });
      expect(parse("Away fri to mon")).toEqual({
        title: "Away",
        day: "2026-09-11",
        endDay: "2026-09-14",
      });
      expect(parse("Away tomorrow to friday")).toEqual({
        title: "Away",
        day: "2026-09-07",
        endDay: "2026-09-11",
      });
    });

    it("leaves a to that does not lead to a date in the title", () => {
      expect(parse("Drive tomorrow to the coast")).toEqual({
        title: "Drive to the coast",
        day: "2026-09-07",
      });
    });

    it("drops from before a range", () => {
      expect(parse("Away from sep 20 to 24")).toEqual({
        title: "Away",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
    });

    it("ignores an end that is not after the start", () => {
      expect(parse("Trip sep 24 to sep 24")).toEqual({ title: "Trip to sep 24", day: "2026-09-24" });
    });
  });

  describe("times", () => {
    it("reads an hour with a meridiem, joined or apart", () => {
      expect(parse("Call 3pm")).toEqual({ title: "Call", start: "15:00" });
      expect(parse("Call 3 pm")).toEqual({ title: "Call", start: "15:00" });
      expect(parse("Call 3PM")).toEqual({ title: "Call", start: "15:00" });
      expect(parse("Call 9:30am")).toEqual({ title: "Call", start: "09:30" });
      expect(parse("Call 9:30 am")).toEqual({ title: "Call", start: "09:30" });
      expect(parse("Call 12pm")).toEqual({ title: "Call", start: "12:00" });
      expect(parse("Call 12am")).toEqual({ title: "Call", start: "00:00" });
      expect(parse("Call 12:30am")).toEqual({ title: "Call", start: "00:30" });
    });

    it("reads a 24-hour clock", () => {
      expect(parse("Call 15:00")).toEqual({ title: "Call", start: "15:00" });
      expect(parse("Call 00:15")).toEqual({ title: "Call", start: "00:15" });
      expect(parse("Call 23:59")).toEqual({ title: "Call", start: "23:59" });
      expect(parse("Call 24:00")).toEqual({ title: "Call 24:00" });
      expect(parse("Call 12:75")).toEqual({ title: "Call 12:75" });
    });

    it("guesses the half of the day for a clock with no meridiem", () => {
      expect(parse("Lunch 12:30")).toEqual({ title: "Lunch", start: "12:30" });
      expect(parse("Standup 9:30")).toEqual({ title: "Standup", start: "09:30" });
      expect(parse("Coffee 3:30")).toEqual({ title: "Coffee", start: "15:30" });
    });

    it("reads noon and midnight", () => {
      expect(parse("Lunch noon")).toEqual({ title: "Lunch", start: "12:00" });
      expect(parse("Lunch at noon")).toEqual({ title: "Lunch", start: "12:00" });
      expect(parse("Deploy midnight")).toEqual({ title: "Deploy", start: "00:00" });
    });

    it("takes a bare hour only after at or from, as working hours", () => {
      expect(parse("Coffee at 4")).toEqual({ title: "Coffee", start: "16:00" });
      expect(parse("Standup at 9")).toEqual({ title: "Standup", start: "09:00" });
      expect(parse("Lunch at 12")).toEqual({ title: "Lunch", start: "12:00" });
      expect(parse("Coffee 4")).toEqual({ title: "Coffee 4" });
      expect(parse("Room 4 booked")).toEqual({ title: "Room 4 booked" });
    });

    it("leaves an at that introduces a place", () => {
      expect(parse("Lunch at Joe's")).toEqual({ title: "Lunch at Joe's" });
      expect(parse("Lunch at Joe's tomorrow")).toEqual({ title: "Lunch at Joe's", day: "2026-09-07" });
    });

    it("drops an at that introduced the time", () => {
      expect(parse("Dinner at 7pm")).toEqual({ title: "Dinner", start: "19:00" });
      expect(parse("Dinner at 7pm with Sam")).toEqual({ title: "Dinner with Sam", start: "19:00" });
    });

    it("reads a range in one word or several", () => {
      expect(parse("Sync 4-5pm")).toEqual({ title: "Sync", start: "16:00", end: "17:00" });
      expect(parse("Sync 4 - 5pm")).toEqual({ title: "Sync", start: "16:00", end: "17:00" });
      expect(parse("Sync 4pm-5pm")).toEqual({ title: "Sync", start: "16:00", end: "17:00" });
      expect(parse("Sync 3pm to 4:30pm")).toEqual({ title: "Sync", start: "15:00", end: "16:30" });
      expect(parse("Sync 3 pm to 4:30 pm")).toEqual({ title: "Sync", start: "15:00", end: "16:30" });
      expect(parse("Sync 9:30-10")).toEqual({ title: "Sync", start: "09:30", end: "10:00" });
      expect(parse("Sync 15:00-16:00")).toEqual({ title: "Sync", start: "15:00", end: "16:00" });
      expect(parse("Sync 15:00 to 16:00")).toEqual({ title: "Sync", start: "15:00", end: "16:00" });
    });

    it("lets one meridiem cover both ends, flipping the other when it must", () => {
      expect(parse("Sync 11-1pm")).toEqual({ title: "Sync", start: "11:00", end: "13:00" });
      expect(parse("Work 9-5pm")).toEqual({ title: "Work", start: "09:00", end: "17:00" });
      expect(parse("Sync 12-1pm")).toEqual({ title: "Sync", start: "12:00", end: "13:00" });
      expect(parse("Sync 3pm-4")).toEqual({ title: "Sync", start: "15:00", end: "16:00" });
      expect(parse("Sync 10am-2")).toEqual({ title: "Sync", start: "10:00", end: "14:00" });
    });

    it("reads a bare range after at or from", () => {
      expect(parse("Sync at 3-4")).toEqual({ title: "Sync", start: "15:00", end: "16:00" });
      expect(parse("Sync at 11 to 1")).toEqual({ title: "Sync", start: "11:00", end: "13:00" });
      expect(parse("Sync from 3 to 4pm")).toEqual({ title: "Sync", start: "15:00", end: "16:00" });
      expect(parse("Room 4-5")).toEqual({ title: "Room 4-5" });
      expect(parse("Room 10 to 11")).toEqual({ title: "Room 10 to 11" });
    });

    it("keeps only the start when the end is not after it", () => {
      expect(parse("Late 11pm to 1am")).toEqual({ title: "Late", start: "23:00" });
      expect(parse("Odd 3pm to 3pm")).toEqual({ title: "Odd", start: "15:00" });
    });

    it("lets the first time win", () => {
      expect(parse("Call 3pm or 4pm")).toEqual({ title: "Call or 4pm", start: "15:00" });
    });

    it("is not fooled by numbers that are not times", () => {
      expect(parse("Call 555-1234")).toEqual({ title: "Call 555-1234" });
      expect(parse("Order 2 pizzas")).toEqual({ title: "Order 2 pizzas" });
      expect(parse("Meet at 25pm")).toEqual({ title: "Meet at 25pm" });
    });
  });

  describe("dates and times together", () => {
    it("reads both in either order", () => {
      expect(parse("Lunch with Sam tomorrow 12:30")).toEqual({
        title: "Lunch with Sam",
        day: "2026-09-07",
        start: "12:30",
      });
      expect(parse("Lunch with Sam 12:30 tomorrow")).toEqual({
        title: "Lunch with Sam",
        day: "2026-09-07",
        start: "12:30",
      });
      expect(parse("Dentist sep 20 at 3pm")).toEqual({
        title: "Dentist",
        day: "2026-09-20",
        start: "15:00",
      });
      expect(parse("Dentist 3pm on sep 20")).toEqual({
        title: "Dentist",
        day: "2026-09-20",
        start: "15:00",
      });
      expect(parse("Workshop fri 9-5pm")).toEqual({
        title: "Workshop",
        day: "2026-09-11",
        start: "09:00",
        end: "17:00",
      });
    });

    it("reads the helper line's examples", () => {
      expect(parse("Lunch with Sam 12:30")).toEqual({ title: "Lunch with Sam", start: "12:30" });
      expect(parse("Trip sep 20 to 24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
    });

    it("does not read a date span as a time span", () => {
      expect(parse("Trip sep 3-4")).toEqual({ title: "Trip", day: "2027-09-03", endDay: "2027-09-04" });
      expect(parse("Trip 9/20-9/24 3pm")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
        start: "15:00",
      });
    });

    it("gives an empty title when the line is only a date and time", () => {
      expect(parse("tomorrow 3pm")).toEqual({ title: "", day: "2026-09-07", start: "15:00" });
    });

    it("reads a bare end day after an explicit date too", () => {
      expect(parse("Trip 2026-09-20 to 24")).toEqual({
        title: "Trip",
        day: "2026-09-20",
        endDay: "2026-09-24",
      });
    });

    it("reads a weekday span with a time", () => {
      expect(parse("Course mon to fri 9am")).toEqual({
        title: "Course",
        day: "2026-09-07",
        endDay: "2026-09-11",
        start: "09:00",
      });
    });

    it("reads a bare evening hour as morning, the one guess that can miss", () => {
      expect(parse("Dinner at 7")).toEqual({ title: "Dinner", start: "07:00" });
      expect(parse("Dinner at 7pm")).toEqual({ title: "Dinner", start: "19:00" });
    });

    it("keeps the title's own punctuation", () => {
      expect(parse("Lunch with Sam, tomorrow")).toEqual({ title: "Lunch with Sam,", day: "2026-09-07" });
    });

    it("does not read a weekday range whose end is the same day", () => {
      expect(parse("Away fri to fri")).toEqual({ title: "Away to fri", day: "2026-09-11" });
    });
  });
});

describe("yearly events", () => {
  const bday = ev({ rkey: "b", title: "Sam's birthday", day: "2026-07-20", repeat: "yearly" });

  it("falls on the same month and day every year from the first on", () => {
    expect(spansDay(bday, "2026-07-20")).toBe(true);
    expect(spansDay(bday, "2027-07-20")).toBe(true);
    expect(spansDay(bday, "2031-07-20")).toBe(true);
    expect(spansDay(bday, "2025-07-20")).toBe(false);
    expect(spansDay(bday, "2027-07-19")).toBe(false);
    expect(spansDay(bday, "2027-08-18")).toBe(false);
  });

  it("moves a Feb 29 start to Feb 28 in other years", () => {
    const leap = ev({ rkey: "l", day: "2024-02-29", repeat: "yearly" });
    expect(spansDay(leap, "2024-02-29")).toBe(true);
    expect(spansDay(leap, "2025-02-28")).toBe(true);
    expect(spansDay(leap, "2028-02-29")).toBe(true);
    expect(spansDay(leap, "2028-02-28")).toBe(false);
  });

  it("counts which time around it is", () => {
    expect(occurrence(bday, "2026-07-20")).toBe(1);
    expect(occurrence(bday, "2029-07-20")).toBe(4);
    expect(occurrence(ev({ rkey: "o" }), "2026-09-06")).toBeNull();
  });

  it("shows up in eventsOn for a later year, all-day first", () => {
    const list = eventsOn([ev({ rkey: "t", day: "2027-07-20", start: "09:00" }), bday], "2027-07-20");
    expect(list.map((e) => e.rkey)).toEqual(["b", "t"]);
  });

  it("is written with repeat and without a span", () => {
    const out = eventRecord({ ...bday, endDay: "2026-07-20" });
    expect(out.repeat).toBe("yearly");
    expect(out.endDay).toBeUndefined();
    const back = eventFromRecord(record({ value: { ...out } }));
    expect(back?.repeat).toBe("yearly");
    expect(back?.endDay).toBeUndefined();
  });

  it("ignores a repeat it does not know", () => {
    const back = eventFromRecord(record({ value: { title: "x", day: "2026-09-06", repeat: "fortnightly", createdAt: "2026-09-06T12:00:00.000Z" } }));
    expect(back?.repeat).toBeUndefined();
  });

  it("is read from quick add", () => {
    const parse = (t: string) => parseEventQuickAdd(t, TODAY);
    expect(parse("Sam's birthday jul 20")).toEqual({ title: "Sam's birthday", day: "2027-07-20", repeat: "yearly" });
    expect(parse("Rent due sep 1 every year")).toEqual({ title: "Rent due", day: "2027-09-01", repeat: "yearly" });
    expect(parse("Review yearly sep 20")).toEqual({ title: "Review", day: "2026-09-20", repeat: "yearly" });
    expect(parse("Anniversary may 3 to 5")).toEqual({ title: "Anniversary", day: "2027-05-03", repeat: "yearly" });
  });
});

describe("parse: words that look like object keys", () => {
  it("leaves constructor and toString in the title", () => {
    const parse = (t: string) => parseEventQuickAdd(t, TODAY);
    expect(parse("Meet the constructor")).toEqual({ title: "Meet the constructor" });
    expect(parse("toString review tomorrow")).toEqual({ title: "toString review", day: "2026-09-07" });
    expect(parse("next constructor")).toEqual({ title: "next constructor" });
  });
});
