# JustCall plugin for Claude Code

Run your [JustCall](https://justcall.io) phone system by asking Claude. Find out who is still waiting for a reply, save a call with its recording and transcript, see what the team did this month, and load leads into a dialer campaign without calling anyone who asked you not to. It also reaches all 103 endpoints of the JustCall API v2.1, including texts, WhatsApp, contacts, campaigns and webhooks.

This is an independent open source project. JustCall does not make it or support it.

## What you need

- A JustCall account on the Team plan or higher. Sales Dialer needs Pro or higher.
- An API key. Only the account owner and admins can see it.
- [Node.js](https://nodejs.org) 22 or later. There is nothing else to install.

## Install

In Claude Code, run these two commands.

```
/plugin marketplace add juliandickie/justcall-plugin
```

```
/plugin install justcall@justcall-plugin
```

## Connect your account

1. In JustCall, open your profile icon, then **APIs and Webhooks**.
2. Ask Claude to "set up JustCall". It gives you a command to copy.
3. Open your terminal. On a Mac, that is the app called Terminal. On Windows, it is PowerShell. Paste the command there and press Enter.
4. Paste the key and the secret when the command asks. The secret does not show on screen, and it never goes through the chat.

The command tests the key and shows your phone lines, so that you can see it is the right account. It saves the key in `~/.config/justcall/accounts.json`, which only your user account can read.

**Several businesses or clients.** Run the setup command once for each, with a different name. Once two are saved, every command needs a named account. There is no default, because a wrong guess would text a customer from the wrong business.

**Scripts and servers.** Set `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET` instead. If accounts are saved on the same machine too, add `--account environment`.

## Things to ask

- "Who called or texted this week and has not heard back?"
- "Save yesterday's call with Emily and draft my follow-up notes."
- "How many calls did each person take in November?"
- "Load this spreadsheet into the Spring campaign."
- "Text Sam from the support line that the part has arrived."
- "Which numbers are on our do-not-call list?"

## How it protects you

- **Nothing is sent or changed without a yes.** Every command that sends, changes or deletes shows a preview until `--yes` is added. The preview shows what is there now, such as the call note that would be replaced. For a message, it shows who the number belongs to and whether they asked not to be contacted. For a text group, it lists the members who did.
- **The campaign loader leaves out do-not-call people.** It checks each lead against your JustCall list, for every team member and under each of a contact's numbers, and against your Sales Dialer list. It does not matter how the number is written. If a list cannot be read, nobody is loaded. Someone who only asked for no messages is still loaded, and the preview marks them.
- **Nobody falls off the waiting list by accident.** An automatic text, a failed message or an unanswered callback does not count as a reply. The person stays on the list, with the reason.
- **The ready-made jobs read every page.** If JustCall counts more records than it sends, they stop and say so. There are two exceptions. JustCall gives no count for contacts, so a gap there cannot be seen. The count of a campaign includes people who were removed from it, so there the loader only prints a note.
- **Lost answers are not repeated.** If the connection drops during a change, the command says that the result is unknown instead of trying again.
- **A blank, short or odd phone number is refused** in every command that sends, changes or deletes. JustCall says that it deletes every contact that contains the number, so a blank one could reach them all.

It cannot know who agreed to be called or texted. That part, and the law in each country, stays with you.

## Use it without Claude

The tool is a plain command, so a script or a scheduled job can run it. Download this repository, open your terminal in its folder, and run these from there. On Windows, put `node` in front of each one.

```bash
scripts/justcall help
```

```bash
scripts/justcall needs-reply --from 2026-12-01 > waiting.csv
```

```bash
scripts/justcall call-pack 123456 --out calls
```

```bash
scripts/justcall report --from 2026-12-01 --to 2026-12-31 > december.csv
```

```bash
scripts/justcall campaign-load leads.csv --campaign 789
```

Leads go in a CSV like [this template](skills/justcall/leads-template.csv). Results print as CSV or JSON, messages go to stderr, and the exit code is 1 if anything failed.

## Limits

- JustCall has no test mode, so every account is live.
- The JustCall API gives calls and texts for the last 3 months, and call totals for the last 4. For older records, ask JustCall support.
- `needs-reply` does not cover RCS, group texts or Sales Dialer calls, and `report` does not cover WhatsApp, RCS, group texts or Sales Dialer calls.
- JustCall allows 30 to 90 requests a minute, depending on your plan, shared by every tool on your key. The command waits when it has to.

JustCall also hosts its own [MCP server](https://developer.justcall.io/docs/mcp). It covers fewer endpoints and has no previews, but it works in apps where this plugin cannot run.

## Development

```bash
npm test
```

The tests run against a small stand-in for the API in `test/mock.js`, so they need no account and no network. `npm run update-endpoints` rebuilds the endpoint list from JustCall's own definitions.

## License

MIT
