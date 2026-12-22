# Bookball

A fantasy reading challenge tracker for our book club. Members log the books they finish, earn points, and compete on a yearly leaderboard.

> **Never put passwords, keys, or connection strings in this file.** This README is committed to GitHub. Secrets live only in `.env` (on your computer) and in the Netlify dashboard.

---

## Where everything lives

| What | Where | Used for |
|---|---|---|
| Code | GitHub repo | Source of truth for the site |
| Hosting | Netlify (app.netlify.com), Free plan | Serves the site and runs the functions |
| Database | MongoDB Atlas (cloud.mongodb.com), cluster `Cluster0`, database `bookball`, free tier (512 MB) | Members, books, challenges, logins |
| Book lookups | Google Cloud (console.cloud.google.com), project `Bookball` | Books API key for title, author, page and cover search |
| Backup book lookups | Open Library (openlibrary.org) | Used automatically if Google fails; no account needed |
| Email | bookballclub@gmail.com | Sends reset and challenge emails; receives the monthly report |

**Function errors:** Netlify → the site → Logs & Metrics → Functions → `api`. Logs are only kept about a day on the Free plan.

**Costs:** Netlify gives 300 credits a month. Each production deploy uses 15, so batch changes into one push. Database writes cost nothing.

## Environment variables

Set in **two places**: the Netlify dashboard (for the live site) and `.env` (for local testing).

| Name | What it is | Where to get it |
|---|---|---|
| `MONGODB_URI` | Database connection string | Atlas → Cluster0 → Connect → Drivers |
| `GOOGLE_BOOKS_API_KEY` | Books API key (restricted to Books API) | Google Cloud → APIs & Services → Credentials |
| `SIGNUP_CODE` | Code members enter to create an account. If it isn't set, sign-up is closed | Set by the commissioner |
| `EMAIL_USER` | Gmail address that sends site emails | bookballclub@gmail.com |
| `EMAIL_APP_PASSWORD` | Gmail app password for that address (not the normal password) | Google Account → Security → App passwords |

In Netlify: Site configuration → Environment variables. Set Production and Deploy Previews at minimum, then trigger a new deploy.

## Project structure

```
bookball/
├── index.html              Login page (also carries the link preview tags)
├── signup.html             Account creation (needs the invite code)
├── reset-password.html     Password reset by email
├── dashboard.html          Standings, stats, books, challenges, categories, account settings
├── 404.html                Shown for any missing page
├── favicon.svg             Tab icon
├── og-image.png            Link preview image (1200×630)
├── _headers                Security headers. Add any new image or script host to the policy here
├── netlify/functions/
│   ├── api.js              Accounts, sessions, books, challenges, scoring, season and category rules
│   ├── book-search.mjs     Book lookup (Google Books → Open Library fallback)
│   └── monthly-report.mjs  Emails the club account a report early on the 1st of each month
├── netlify.toml            Netlify settings (must be named exactly this, no leading dot)
├── .env                    Local secrets — never committed
└── .gitignore              Must include .env, .netlify and node_modules/
```

## Database collections (`bookball`)

| Collection | Holds |
|---|---|
| `users` | Members: name (shown on the site), email, password hash, `createdAt`, `lastSeenAt`, `emailChallenges` (false = no challenge emails) |
| `books` | One per book logged: reader, title, author, pages, category, audiobook and graphic novel flags, `coverUrl`, `addedAt` |
| `challenges` | Monthly challenges and each participant's status |
| `sessions` | Login sessions. Deleted automatically when they expire |
| `passwordResets` | Password reset links. Deleted automatically when they expire |
| `attempts` | Failed logins, invite-code guesses and reset requests, for rate limits. Deleted automatically |
| `loginLog` | A record of each login, for the monthly report |

Covers are saved as links only. The images load from Google or Open Library.

Members are linked to their books and challenges by name. Renaming from the Account dialog updates everything; renaming in Atlas doesn't.

### Challenge documents

```json
{
  "year": 2027,
  "month": 1,
  "theme": "New year kickoff",
  "book": "Between the World and Me",
  "author": "Ta-Nehisi Coates",
  "pages": 152,
  "challenger": "Missy S.",
  "deadline": "Jan 31",
  "description": "",
  "coverUrl": null,
  "participants": [
    { "reader": "Missy S.", "status": "accepted" }
  ]
}
```

`month` is 1 to 12. `status` is `accepted` (reading) or `completed` (finished). Members join, finish and leave challenges from the dashboard.

## Scoring rules

- **Per book:** 0.25 points, plus 0.005 per page (200 pages = 1 point)
- **Category bonus:** each book counts toward one category, until the member hits that category's max. Books count in the order they were logged.
- **Challenges:** +1 for each finished challenge. No points are taken away.
- **Minimum length:** 50 pages
- **No limits on audiobooks or graphic novels.** All reading is reading.

Points are recalculated every time the page loads, so a rule change applies to every book already logged. The point values, page minimum and categories are at the top of `api.js`.

## Season and time zone

The site runs on Eastern time: the season, the current month's challenge, and the monthly report all switch at midnight Eastern.

The year is set in **one place**: `const SEASON = 2027;` near the top of `api.js`. Only books logged during that year count. The "National Book Award" category uses the year before on its own.

## Testing

- **On your computer:** run `netlify dev` in the bookball folder and open `http://localhost:8888`. This needs `.env`. Local testing uses no credits.
- **Before going live:** push to a separate branch and open a pull request without merging. Netlify posts a Deploy Preview link. Merge when you're happy.
- **Security headers:** after a deploy, check the browser console for "Refused to load" messages. That means `_headers` is blocking something.

## Members

- **Inactive members:** `lastSeenAt` in `users` (updated at most every 12 hours, never shown on the site). The monthly report lists anyone with no visit in 90 days.
- **Removing a member:** members can delete their own account under **Account**. If you delete one in Atlas instead, also delete their books with `{ reader: "Their Name" }`.

## New year checklist

1. In `api.js`, change `SEASON` to the new year. Deploy late Dec 31 or early Jan 1, before anyone posts a January challenge
2. In `api.js`, update `CATEGORIES`
3. Post the new year's challenges from the dashboard
4. Review inactive members and remove anyone who's left
5. Send the invitation email with the invite code and any rules not enforced on the site

## Backlog

- Recap page
- Split `api.js` into smaller files
- Move the CSS into one shared file, and the scripts into files so `'unsafe-inline'` can come out of `_headers`