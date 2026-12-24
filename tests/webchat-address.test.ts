/** The pages of the site in the address: what is written there is what is read back. */
import { describe, expect, test } from "bun:test";
import {
  PAGES,
  type Place,
  addressOf,
  readAddress,
} from "../dashboard/user-web/src/chat/state/address.ts";

const back = (place: Place) => readAddress(new URL(addressOf(place), "https://site.example").hash);

describe("an address", () => {
  test("brings back the page and what it is about, whatever that is called", () => {
    for (const id of ["a1", "website/web-1/0", "50% off #2?.pdf", "Grüße 你好", "work:t/2"]) {
      expect(back({ page: "file", id })).toEqual({ page: "file", id });
    }
    const id = "00000001-aaaa-4bbb-8ccc-dddddddddddd";
    for (const page of PAGES) {
      if (page !== "home") expect(back({ page, id })).toEqual({ page, id });
    }
    expect(back({ page: "home", id: null })).toEqual({ page: "home", id: null });
  });

  test("that names no page is Home, and a page of one thing with none named is all of them", () => {
    expect(readAddress("#nowhere")).toEqual({ page: "home", id: null });
    expect(readAddress("")).toEqual({ page: "home", id: null });
    expect(readAddress("#task")).toEqual({ page: "tasks", id: null });
    expect(readAddress("#note/")).toEqual({ page: "memory", id: null });
  });

  test("of a task that cannot be one is the list of tasks", () => {
    expect(readAddress("#task/x")).toEqual({ page: "tasks", id: null });
  });

  test("changed by hand into something that does not decode is read as it stands", () => {
    expect(readAddress("#topic/100%")).toEqual({ page: "topic", id: "100%" });
  });
});
