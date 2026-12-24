/**
 * Who an address counts as. One line gets a whole IPv6 /64 and can speak from
 * any address in it, so counting by address lets one person be thousands. An
 * IPv4 address is counted as it is.
 *
 * The prefix comes out written one way however the address was written: the
 * tunnel shortens (`2001:db8::1`), and a limit, a block and a score that each
 * read that differently would not be about the same visitor.
 */
export function networkOf(address: string, bits: 48 | 64 = 64): string {
  const text = address.trim().toLowerCase();
  if (!text.includes(":")) return text;
  // An IPv4 address in IPv6 clothes (`::ffff:192.0.2.1`) is that IPv4 address.
  if (text.includes(".")) return text.slice(text.lastIndexOf(":") + 1);
  const [head = "", tail] = text.split("%")[0]!.split("::");
  const front = head.split(":").filter(Boolean);
  const back = tail?.split(":").filter(Boolean) ?? [];
  const zeros = Array(Math.max(0, 8 - front.length - back.length)).fill("0");
  const prefix = [...front, ...zeros, ...back]
    .slice(0, bits / 16)
    .map((group) => group.replace(/^0+(?=.)/, ""));
  return `${prefix.join(":")}::/${bits}`;
}
