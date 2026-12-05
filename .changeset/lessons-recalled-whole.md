---
"edmund-harness": patch
---

A recalled lesson arrives whole, and a lesson is no longer refused for containing a date.

- **One lesson, one row.** A subject file was indexed through the chunker, which splits at `##`, and a lesson is a `###`: 229 of 410 lessons were cut across chunks, and a recall line showed 200 characters of a chunk. Of 21 lesson lines that reached a real turn in 30 days, one showed whether the thing had worked and 8 were the file's own header. Recall now holds one row for each lesson, dated by when it was recorded, and the line shows it whole (up to 1,600 characters, cut at the end of a sentence past that). The files themselves are not touched; every subject file is indexed once more.
- **A date is not a phone number.** The check that keeps contact details out of lessons matched any run of ten digits and separators. All 14 lessons it refused in ten days were refused for a date or a time, and none written in that time said when anything happened. It now uses the phone and email patterns the skill leak scan uses, and the same patterns take a number or an address out of what recall holds, for the 16 older lessons that carry one.
- **Which lessons a turn was shown is recorded** in `logs/memory` (`lesson shown`), so whether a lesson in view changes what happens next can be counted.
