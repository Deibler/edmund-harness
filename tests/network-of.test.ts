/** One line of internet is one visitor, however its addresses are written. */
import { expect, test } from "bun:test";
import { networkOf } from "../src/util/network-of.ts";

test("an IPv6 address is its /64, written one way whatever way it came", () => {
  for (const address of [
    "2001:db8:0:0:1:2:3:4",
    "2001:db8::1",
    "2001:0DB8:0000:0000:ffff::",
    "2001:db8::%en0",
    "2001:db8::/64",
  ]) {
    expect(networkOf(address)).toBe("2001:db8:0:0::/64");
  }
  expect(networkOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
  expect(networkOf("2001:db8:1:3::1")).not.toBe(networkOf("2001:db8:1:2::1"));
});

test("a /48 holds the /64s of one customer, and an IPv4 address is itself", () => {
  expect(networkOf("2001:db8:1:2::1", 48)).toBe("2001:db8:1::/48");
  expect(networkOf("2001:db8:1:ffff::9", 48)).toBe("2001:db8:1::/48");
  expect(networkOf("2001:db8::1", 48)).toBe("2001:db8:0::/48");
  expect(networkOf("192.0.2.10")).toBe("192.0.2.10");
  expect(networkOf("192.0.2.10", 48)).toBe("192.0.2.10");
  expect(networkOf("::ffff:192.0.2.10")).toBe("192.0.2.10");
  expect(networkOf("local")).toBe("local");
});
