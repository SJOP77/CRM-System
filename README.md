# Project CRM

A lightweight CRM for tracking high-value projects. It behaves like the spreadsheet
you already keep — one row per project — but each row opens up so you can add
comments and documents, hold an email address for the specifier, main contractor
and tiling contractor, and put those contacts on a calendar so chaser emails get
drafted for you on a schedule.

A typical use: *every month, draft an email to the main contractor asking whether
they have appointed a tiling contractor.* That template is built in.

---

## Contents

- [What it does](#what-it-does)
- [Getting started](#getting-started)
- [Bringing in your existing spreadsheet](#bringing-in-your-existing-spreadsheet)
- [Using the system](#using-the-system)
- [How the email reminders work](#how-the-email-reminders-work)
- [Configuration](#configuration)
- [Backups](#backups)
- [Running it for the whole office](#running-it-for-the-whole-office)
- [For developers](#for-developers)

---

## What it does

**The project register** — a sortable, searchable grid with the columns you asked for:

| Column | Notes |
| --- | --- |
| Project Number | Must be unique; it is how imports match rows |
| Project Name | |
| Project Manager | |
| Estimated Value | Type `£125,000`, `125000` or `125 000` — all are understood |
| Specifier | Company name, with an email address behind it |
| Main Contractor | Company name, with an email address behind it |
| Tiling Contractor | Company name, with an email address behind it |
| Estimated Order Date | |
| Project Status | Lead, Specifying, Tender, Awarded, On Hold, Order Placed, Complete, Lost |

The footer totals the estimated value of whatever is currently on screen, so
filtering by status or manager gives you a running pipeline figure. A rightmost
column shows small chips for the number of comments, documents and reminders on
each project, and flags anything with a draft waiting.

The cards along the top summarise the open pipeline (everything not Complete or
Lost), how many reminders fall due in the next seven days, and how many drafts are
waiting. A **Missing an email** card appears only when a reminder cannot do
anything because no address is saved against its role.

**Click any project** and a panel opens with five tabs:

- **Details** — the figures, plus a quick status change and delete
- **Contacts** — company, contact name, email and phone for each of the three roles
- **Comments** — a running history of notes, newest first
- **Documents** — drag and drop drawings, specs and quotes
- **Reminders** — the scheduled emails set up against this project

**Calendar** — a month view of every upcoming reminder, colour-coded by role, with
estimated order dates marked too. Below it is an agenda of what is coming up, with
a *Draft now* button against each entry.

**Email drafts** — the outbox. When a reminder comes due, the email is written for
you and waits here. Nothing is ever sent automatically: you read it, edit it if you
want, then open it in your email program or download it as a `.eml` file.

---

## Getting started

You need [Node.js](https://nodejs.org) version 22.5 or newer. Check with:

```bash
node --version
```

There is nothing to install — no dependencies, no build step.

```bash
npm start
```

Then open <http://127.0.0.1:3000> in your browser.

To see how it all works before you put real data in, load some example projects:

```bash
npm run seed
npm start
```

The seed data uses `.example.co.uk` email addresses, so nothing can accidentally
reach a real inbox. Delete the `data` folder to start clean.

---

## Bringing in your existing spreadsheet

1. In Excel, use **File → Save As** and choose **CSV**.
2. In the CRM, click **Import CSV** and pick the file.

Column headings are matched loosely — case, spaces and underscores are ignored, so
`Project Number`, `project_number` and `PROJECT NUMBER` all work. These are
recognised:

```
Project Number      Project Name        Project Manager     Estimated Value
Specifier           Specifier Email
Main Contractor     Main Contractor Email
Tiling Contractor   Tiling Contractor Email
Estimated Order Date                    Project Status
```

Anything else in the file is ignored, so you can import a wider spreadsheet
without tidying it first.

Two things worth knowing:

- **Rows are matched on Project Number.** Importing the same file twice updates
  the existing projects rather than creating duplicates.
- **Blank cells never wipe existing data.** You can import a partial sheet — just
  project numbers and new order dates, say — without losing anything else.

Dates can be `2026-11-02`, `02/11/2026` or `2-11-2026`. Day comes first.

**Export CSV** does the reverse, and respects whatever search and filters you have
applied, so you can pull off "everything at tender for John" as a spreadsheet.

---

## Using the system

### Adding a project

**New project** at the top right. Only the project number and name are required —
everything else can be filled in later. You can enter the three contacts straight
away in the same dialog.

### Comments and documents

Open a project, then use the **Comments** or **Documents** tab. Documents are
dragged onto the drop zone or picked from a file browser; the default size limit is
25MB per file. Files are stored in `data/documents`, and the grid shows a small
chip on each row telling you how many notes and documents a project has.

### Contacts and their email addresses

Under **Contacts**, each of the three roles has its own card. Fill in the email
address and press **Save**. Two things become available once an address is saved:

- **Email now** — opens a blank email to them in your normal email program
- **Add reminder** — sets up a scheduled chaser (see below)

The grid shows the company name with the email address underneath, and flags
*no email saved* where one is missing, so gaps are easy to spot.

---

## How the email reminders work

A reminder is a scheduled email against **one role on one project**. To create one,
open a project → **Reminders** → **Add reminder**, or use **Add reminder** on a
contact card.

Start from a template. The first one in the list is your example:

> **Has a tiling contractor been appointed?** — monthly, to the main contractor

Other templates cover specification progress with the specifier, programme and
order-date checks with the tiling contractor, and a quarterly review.

Choose how often it repeats — one-off, weekly, fortnightly, monthly, every three or
six months, yearly, or every N days — and the date it should first go out.

### Placeholders

The subject and message can contain placeholders, filled in when the email is
drafted. Click any of them in the dialog to insert it.

| Placeholder | Becomes |
| --- | --- |
| `{{project_number}}` | `P-2601` |
| `{{project_name}}` | `Riverside Hotel - Spa & Wet Areas` |
| `{{project_manager}}` | `John Campbell` |
| `{{estimated_value}}` | `£265,000` |
| `{{estimated_order_date}}` | `02/11/2026`, or *not yet set* |
| `{{status}}` | `Specifying` |
| `{{today}}` | today's date |
| `{{contact_first_name}}` | `Alice` — or *there* if you have no name saved |
| `{{contact_name}}` | `Alice Nolan` |
| `{{company}}` | the company for the role being emailed |
| `{{specifier}}` `{{main_contractor}}` `{{tiling_contractor}}` | the company in each role |

`{{tiling_contractor}}` reads *not yet appointed* when that slot is empty, which is
what makes the monthly chaser read naturally.

### What happens when one comes due

1. The server checks for due reminders when it starts, then every 30 minutes.
2. Each due reminder produces a draft in **Email drafts**, and the schedule rolls
   forward to the next occurrence.
3. You review it there and either **Open in email program**, **Download .eml**, or
   **Mark as sent** / **Dismiss**.

Some deliberate behaviours worth knowing:

- **Nothing is sent for you.** Every email is a draft you approve.
- **A new reminder starts tomorrow at the earliest**, so creating one never fires
  an email you have not read.
- **No duplicates.** Running the check twice in a day will not draft the same email
  twice, and *Draft now* on an already-drafted reminder reuses the existing draft.
- **A long gap does not cause a flood.** If the server is off for six months, a
  monthly reminder produces *one* catch-up draft, not six backdated ones.
- **A missing email address does not jam the schedule.** The reminder is skipped
  with a note, stays active, and works normally once you add the address.
- **Month-end dates hold their place.** A reminder set for the 31st goes out on
  31 Jan, 28 Feb, 31 Mar — it does not creep backwards to the 28th.

`.eml` is the most reliable route into Outlook: downloading and opening one gives
you a normal editable draft, with formatting and long messages intact. The
*Open in email program* button uses a `mailto:` link, which is quicker but can be
truncated by some email clients on very long messages.

---

## Configuration

All optional. Set these as environment variables before `npm start`.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `CRM_HOST` | `127.0.0.1` | Set to `0.0.0.0` to allow other machines to connect |
| `CRM_PASSWORD` | *(none)* | Turns on a password prompt. Unset means no login |
| `CRM_DATA_DIR` | `./data` | Where the database and documents live |
| `CRM_USER` | *(none)* | Pre-fills your name on comments and uploads |
| `CRM_CURRENCY` | `GBP` | Currency for values |
| `CRM_LOCALE` | `en-GB` | Number and date formatting |
| `CRM_MAX_UPLOAD_MB` | `25` | Largest single document |
| `CRM_SCHEDULER_MINUTES` | `30` | How often to check for due reminders |

On macOS or Linux:

```bash
CRM_PASSWORD='choose-something-long' PORT=8080 npm start
```

On Windows (PowerShell):

```powershell
$env:CRM_PASSWORD='choose-something-long'; $env:PORT='8080'; npm start
```

---

## Backups

Everything lives in the `data` folder: `crm.db` (the database) and `documents`
(uploaded files). **Copy that whole folder** to back the system up — that is the
entire backup procedure. Restoring is copying it back.

It is worth putting the `data` folder somewhere that is already backed up, or
scheduling a nightly copy to a network drive.

---

## Running it for the whole office

By default the server only accepts connections from the machine it runs on. To let
colleagues use it, run it on one always-on machine with:

```bash
CRM_HOST=0.0.0.0 CRM_PASSWORD='choose-something-long' npm start
```

Others then browse to `http://<that-machine's-name-or-IP>:3000`.

Please note what this is and is not:

- There is **one shared password**, not individual user accounts. Anyone with the
  password sees and can change everything, and comments are attributed to whatever
  name is typed in the box.
- Traffic is **plain HTTP**. That is fine on a trusted office network. Do not
  expose it directly to the internet — if you need remote access, put it behind a
  VPN, or behind a reverse proxy that terminates HTTPS.

---

## For developers

Zero runtime dependencies. Storage is SQLite via Node's built-in `node:sqlite`;
the front end is plain HTML, CSS and ES modules with no build step.

```
server.js              HTTP server, static files, sessions, scheduler timer
src/config.js          Environment configuration, statuses, roles
src/db.js              Schema, migrations, connection
src/api.js             Route table and all request handlers
src/scheduler.js       Recurrence maths and draft generation
src/templates.js       Placeholder rendering and the built-in templates
src/mail.js            RFC 5322 / .eml construction
src/csv.js             CSV parsing, export and import
src/util.js            Dates, validation, HTTP helpers
public/                The single-page front end
test/                  Tests (node:test)
scripts/seed.js        Example data
```

```bash
npm test     # unit tests plus an end-to-end HTTP suite against a real server
npm run dev  # restart on file changes
```

The HTTP tests boot the real server on an ephemeral port against a temporary data
directory, so routing, uploads, downloads, CSV round-tripping and the login flow
are all covered as a browser would meet them.

A few design notes:

- **Dates are `YYYY-MM-DD` strings, and all arithmetic is UTC.** An order date is a
  calendar date rather than an instant, so keeping timezones out of it stops
  reminders drifting a day either way.
- **Recurrence carries an anchor day** so month-based schedules clamp to short
  months without permanently losing their place.
- **Duplicate drafts are prevented by a unique index** on
  `(reminder_id, due_date)`, not by application logic, so the scheduler is safe to
  run concurrently or repeatedly.
- **The front end never uses `innerHTML` for data.** Nodes are built with
  `textContent`, and the server sends a Content-Security-Policy that blocks inline
  scripts, so project data cannot become markup.
- **Uploads are served with `Content-Disposition: attachment` and `nosniff`**, and
  are stored under generated filenames — the client never sees or supplies an
  on-disk path.
