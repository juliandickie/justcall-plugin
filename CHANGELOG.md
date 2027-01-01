# Changelog

## Unreleased

- `across_team` with an `id` is refused. JustCall ignores it there, so "do not call, for the whole team" changed one person's copy and looked finished.
- The preview of a delete by number always warns that JustCall deletes every contact that contains the number. It used to warn only when nobody had exactly that number.
- The skill says how to correct a phone number, and what happens when a linked CRM has already done it.
- A field with two phone numbers, or a number with an extension, is refused, and so is a +61 or +1 number that does not have 11 digits. The preview showed no restriction for it, even for someone who asked for no messages. A saved contact with two numbers in one field, or with an extension that has a word before it, is read number by number. An extension with nothing before it is found after a +61 or +1 number only.
- A blank or unreadable `schedule_at`, or one in the past, is refused. JustCall sends a text at once when it gets no time. The preview warns when the time is less than 14 hours away, because JustCall does not say which time zone it uses.
- A change that the answer calls failed is no longer a success. `status: false`, `success: false`, an `error` field and a redirect no longer count.
- A blank message, a `--data` file that is not UTF-8, and an empty text group are refused.
- `campaign-load` prints the number of each batch as soon as it is sent, drops a 0 after the country code where none belongs, and no longer takes two US numbers with the same last 8 digits for one.
- `update-contact-status` by number, and `bulk-add-contacts-to-blacklist`, warn when they change only your own copy of the contact. A change that failed for one team member is no longer a success.
- Two restricted people whose records carry no real id were counted as one, so one could be called. Both count now.
- `call-recording-download` does not replace a file that exists.

## 0.1.1

- A sent text is now reported as sent. JustCall answers "SMS sent successfully", and 0.1.0 warned that the text "may or may not have happened". If you saw that warning, look in JustCall before you send again.
- A text that JustCall marks as failed or undelivered at once now gives a warning.
- The skill says how to check that a text arrived.

## 0.1.0

First version.

- `justcall` command with all 103 endpoints of the JustCall API v2.1, and a preview before every change.
- Four ready-made jobs: `needs-reply`, `call-pack`, `report` and `campaign-load`.
- Several accounts, with no default.
- One skill, `justcall`.
