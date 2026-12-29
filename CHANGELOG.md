# Changelog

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
