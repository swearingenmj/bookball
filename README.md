# Bookball

A fantasy reading challenge tracker for our book club. Members log the books they finish, earn points, and compete on a yearly leaderboard.

> **Never put passwords, keys, or connection strings in this file.** This README is committed to GitHub. Secrets live only in `.env` (on your computer) and in the Netlify dashboard.

---

## Where everything lives

| What | Where | Used for |
|---|---|---|
| Code | GitHub repo | Source of truth for the site |
| Hosting | Netlify (app.netlify.com) | Serves the site and runs the functions |
| Database | MongoDB Atlas (cloud.mongodb.com), cluster `Cluster0`, database `bookball` | Members, logged books, challenges, scoring rules |
| Book lookups | Google Cloud (console.cloud.google.com), project `Bookball` | Books API key for title/page/cover search |
| Backup book lookups | Open Library (openlibrary.org) | Used automatically if Google fails; no account needed |

## Environment variables

Set in **two places**: the Netlify dashboard (for the live site) and `.env` (for local testing).

| Name | What it is | Where to get it |
|---|---|---|
| `MONGODB_URI` | Database connection string | Atlas → Cluster0 → Connect → Drivers |
| `GOOGLE_BOOKS_API_KEY` | Books API key (restricted to Books API) | Google Cloud → APIs & Services → Credentials |
| `SIGNUP_CODE` | Code members enter to create an account | Set by the commissioner |

In Netlify: Site configuration → Environment variables. Secret values must be entered per context (Production and Deploy Previews at minimum). After changing any variable, trigger a new deploy.

If you rotate the Google key, update **both** `.env` and Netlify.

## Project structure

```
bookball/
├── index.html              Login page
├── signup.html             Account creation
├── reset-password.html     Password reset
├── dashboard.html          Main member dashboard
├── lib/
│   └── scoring.mjs         All scoring math and category rules
├── netlify/functions/
│   ├── api.js              Accounts, sessions, and the current book/leaderboard actions
│   ├── book-search.mjs     Book lookup (Google Books → Open Library fallback)
│   └── leaderboard.mjs     New leaderboard, built on pointSettings + scoring.mjs
├── netlify.toml            Netlify settings (must be named exactly this, no leading dot)
├── .env                    Local secrets — never committed
└── .gitignore              Must include .env and .netlify
```

## Database collections (`bookball`)

| Collection | Holds |
|---|---|
| `pointSettings` | One document per year: scoring weights, rules, and categories |
| `readers` | Members and the years they're active (`activeYears`) |
| `entries` | One document per book a member finishes |
| `challenges` | Monthly challenges and each participant's status |

_Add any collections `api.js` uses (accounts, sessions, etc.) here._

## Scoring rules

- **Per book:** 0.25 points, plus 0.005 per page (200 pages = 1 point)
- **Category bonus:** each book can count toward one category. Points are awarded until the member hits that category's max. Books count in the order they were finished.
- **Challenges:** +1 for finishing an accepted challenge, −1 for not finishing. A challenge needs at least 2 participants to count.
- **Minimum length:** 50 pages
- **Carryover books** (started last year): earn base points, can't use a category. Limits on carryovers are stated in the invitation email, not enforced on the site.
- **No limits on audiobooks or graphic novels.** All reading is reading.
- **Page counts** come from the book lookup. Members can edit them; manual edits are flagged for spot-checking.

The numbers above live in `pointSettings`, not in the code.

## New year checklist

1. In Atlas, open `pointSettings`, copy last year's document, and insert it as a new one
2. Change `year`
3. Update category labels that mention a year (e.g., "published in…", "National Book Award…")
4. Swap in any new categories. Keep `mustBePublishedThisYear`, `minPages`, and `requiresPartner` flags where they apply
5. Add returning and new members' year to `activeYears` in `readers`
6. Update the year in the dashboard header
7. Send the invitation email with any rules not enforced on the site

