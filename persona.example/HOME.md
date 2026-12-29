<!-- The prompt builder adds the `# Home` heading; don't repeat it here. -->

<!--
  TEMPLATE — and the most optional file here. Delete it if the assistant has no
  physical context worth knowing.

  It earns its place when the assistant is embedded somewhere: a household, an
  office, a workshop. Then questions like "is the trash out?", "what's the
  door code?", or "when does the lease end?" get answered instead of deflected.

  Only the operator's own conversation gets this, until `[[prompt_sections]]`
  in config.toml names more people. Keep it short, and put what is rarely
  needed in a second file (`reference`) that is opened on request.

  Everything below is a placeholder. Replace or delete.
-->

## The place

[Where the assistant lives — the machine, and the physical space around it.]

## Who lives here

[People and animals, with the detail that actually comes up in conversation.]

## Recurring chores

[Bins, filters, deliveries, anything on a schedule someone forgets.]

## Utilities and accounts

[Providers and account context — **never** passwords or account numbers. Those
belong in a password manager, not in a file that gets read into a prompt on
every turn.]

## The stuff nobody remembers

[Door codes you're fine having in a prompt, quirks of the building, where the
water shutoff is, which key opens what.]
