# Bookball

A fantasy reading challenge tracker for our book club. Members log the books they finish, earn points, and compete on a yearly leaderboard.

> **Never put passwords, keys, or connection strings in this file.** This README is committed to GitHub. Secrets live only in `.env` (on your computer) and in the Netlify dashboard.

---

## Where everything lives

| What | Where | Used for |
|---|---|---|
| Code | GitHub repo | Source of truth for the site |
| Hosting | Netlify (app.netlify.com) | Serves the site and runs the functions |
| Database | MongoDB Atlas (cloud.mongodb.com), cluster `Cluster0`, database `bookball` | Members, books, challenges, logins |
| Book lookups | Google Cloud (console.cloud.google.com), project `Bookball` | Books API key for title, author, page and cover search |
| Backup book lookups | Open Library (openlibrary.org) | Used automatically if Google fails; no account needed |

## Environment variables

Set in **two places**: the Netlify dashboard (for the live site) and `.env` (for local testing).

| Name | What it is | Where to get it |
|---|---|---|
| `MONGODB_URI` | Database connection string | Atlas → Cluster0 → Connect → Drivers |
| `GOOGLE_BOOKS_API_KEY` | Books API key (restricted to Books API) | Google Cloud → APIs & Services → Credentials |
| `SIGNUP_CODE` | Code members enter to create an account. If it isn't set, sign-up is closed | Set by the commissioner |
| `EMAIL_USER` | Gmail address that sends password reset emails | The commissioner's Gmail |
| `EMAIL_APP_PASSWORD` | Gmail app password for that address (not the normal password) | Google Account → Security → App passwords |

In Netlify: Site configuration → Environment variables. Secret values must be entered per context (Production and Deploy Previews at minimum). After changing any variable, trigger a new deploy.

If you rotate the Google key, update **both** `.env` and Netlify.

## Project structure

```
bookball/
├── index.html              Login page
├── signup.html             Account creation (needs the invite code)
├── reset-password.html     Password reset by email
├── dashboard.html          Main member page: standings, stats, logging books, challenges, categories
├── netlify/functions/
│   ├── api.js              Everything else: accounts, sessions, books, scoring, season and category rules
│   └── book-search.mjs     Book lookup (Google Books → Open Library fallback)
├── netlify.toml            Netlify settings (must be named exactly this, no leading dot)
├── .env                    Local secrets — never committed
└── .gitignore              Must include .env, .netlify and node_modules/
```

`lib/scoring.mjs` and `netlify/functions/leaderboard.mjs` are from an earlier version and aren't used by the current site. They can be deleted.

## Database collections (`bookball`)

| Collection | Holds |
|---|---|
| `users` | Members: name (shown on the site), email, password hash, `createdAt`, `lastSeenAt` |
| `books` | One document per book logged: reader, title, author, pages, category, audiobook and graphic novel flags, `addedAt` |
| `challenges` | Monthly challenges and each participant's status |
| `sessions` | Login sessions. Expired ones are deleted automatically |
| `passwordResets` | Password reset links. Expired ones are deleted automatically |
| `loginLog` | A record of each login |

`pointSettings`, `readers` and `entries` are from an earlier version and aren't used by the current site.

### Challenge documents

```json
{
  "year": 2027,
  "month": 1,
  "theme": "New year kickoff",
  "book": "Between the World and Me",
  "author": "Ta-Nehisi Coates",
  "challenger": "Missy S.",
  "deadline": "Jan 31",
  "participants": [
    { "reader": "Missy S.", "status": "accepted" }
  ]
}
```

`month` is a number from 1 to 12. `status` is `accepted`, `completed` or `failed`. Names must match `username` in `users` exactly.

## Scoring rules

- **Per book:** 0.25 points, plus 0.005 per page (200 pages = 1 point)
- **Category bonus:** each book can count toward one category. Points are awarded until the member hits that category's max. Books count in the order they were logged.
- **Challenges:** +1 for `completed`, −1 for `failed`, nothing for `accepted`
- **Minimum length:** 50 pages
- **No limits on audiobooks or graphic novels.** All reading is reading.
- **Page counts** fill in from the book lookup, and members can change them.

Members can edit or delete their own books, and the site checks every book against these rules. Points are recalculated from the rules every time the page loads, so changing a rule applies to every book, including ones already logged.

The point values, page minimum and categories are set at the top of `netlify/functions/api.js`.

## Season year

The year is set in **one place**: `const SEASON = 2027;` near the top of `api.js`. Every page, the date filter, the challenges and the year-based category names read it. Only books logged between January 1 and December 31 of that year count. The "National Book Award" category automatically uses the year before.

Before the season starts, the challenge tile shows January's challenge.

## Testing

- **On your computer:** run `netlify dev` in the bookball folder and open `http://localhost:8888`. This needs `.env`.
- **Before going live:** push changes to a separate branch (for example `redesign`) and open a pull request on GitHub without merging it. Netlify posts a Deploy Preview link. Merge the pull request when you're happy, and the live site updates.
- **Testing before the season starts:** books logged now don't count until the season year. To see them, temporarily set `SEASON` to the current year, then change it back before launch.

## Members

- **Inactive members:** the site records each member's last visit as `lastSeenAt` in `users`. It's never shown on the site. To find members who haven't visited since a date, filter `users` in Atlas with `{ lastSeenAt: { $lt: ISODate("2027-03-01") } }`.
- **Removing a member:** members can delete their own account from **Account** on the dashboard, which removes their books and challenge entries too. If you delete a member in Atlas instead, also delete their books in `books` with `{ reader: "Their Name" }`.

## New year checklist

1. In `api.js`, change `SEASON` to the new year
2. In `api.js`, update `CATEGORIES`. Category names that mention a year update on their own
3. Add the new year's challenges to `challenges` in Atlas
4. Review inactive members and remove anyone who's left
5. Send the invitation email with the invite code and any rules not enforced on the site