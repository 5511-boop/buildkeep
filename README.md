# BuildKeep

Preventive maintenance for in-house maintenance engineers. Enter your buildings and equipment, and each engineer gets a daily task list on their phone, with a record of the work done. Built for hotels, apartments, offices, stores, schools and more.

![BuildKeep's Today screen](public/img/app-today-desktop.webp)

- **Hosted:** [buildkeeppro.com](https://buildkeeppro.com) (we handle setup, backups and updates)
- **Demo:** [buildkeeppro.com/demo](https://buildkeeppro.com/demo)
- **Self-hosted:** free, see [Run it on your own computer](#run-it-on-your-own-computer)

It's one Node.js server with no outside packages, a SQLite database on one disk, and the pages it sends. Each customer signs in to its own private account, and you run everything from the Master Console.

## If you host your own copy

The pages include BuildKeep's own details. Replace them with yours before letting anyone sign up:

- Support email addresses (search for `buildkeeppro`)
- Stripe payment links (search for `buy.stripe.com`), or payments will go to BuildKeep
- The Google Ads tag (search for `AW-`)
- The privacy policy and terms in `public/`

Some file and setting names still say `plantkeep`, the app's earlier name. They're kept so existing databases and backups keep working.

## License

[GNU AGPL-3.0](LICENSE). You can use, change and share BuildKeep. If you run a changed version as a service for others, you must share your source code with them.

## What's in here

| Path | What it is |
|---|---|
| `server/` | The web server: sign-in, each customer's records, live sync between devices, and AI with the cost check |
| `public/` | Pages the server sends: sign-in, Master Console (`admin.html`), the app (`app.html`, built), privacy, terms, icons |
| `app/plantkeep.html` | The one BuildKeep app source. `npm run build` turns it into `public/app.html`. BuildKeep is online only; there is no downloadable copy of the app |
| `render.yaml` | One-step setup on Render (server, disk and settings) |
| `lib/pm-rules.js` | BuildKeep's house PM rules: weekly, every-2-weeks, monthly, 3-month, 6-month and yearly tasks (no every-2-months); electrical connections inspected by eye, never tightened; no amp draws or switch, GFCI or firmware tests; the same tasks for the same kind of equipment; proper capitals and equipment grouped by kind. Life-safety equipment, vehicles and tasks you write or edit are left alone. Raise `PK_PM_RULES` when the rules change and every plan is checked again once |
| `tools/` | `build.js` builds the pages. `export-hotel.js` pulls one hotel out of a database file (see Backups) |
| `test/` | `npm test` runs the server tests. `npm run test:browser` runs the browser tests (needs Playwright) |

## Run it on your own computer

You need Node.js 22 (version 22.13 or newer).

```
npm run build
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='pick-a-long-password' npm start
```

On Windows PowerShell:

```
npm run build
$env:ADMIN_EMAIL="you@example.com"; $env:ADMIN_PASSWORD="pick-a-long-password"; npm start
```

Open http://localhost:3000 and sign in. You land in the Master Console. Records go in a `data` folder next to the code.

## Settings (environment variables)

| Name | When | What it does |
|---|---|---|
| `ADMIN_EMAIL` | Required | Your owner sign-in. The account is created the first time the server starts. Use a different email from any customer account. |
| `ADMIN_PASSWORD` | First start only | Your owner password, 10 or more characters. Easy ones (starting with "password", "plantkeep", "1234567890"…) are refused, and the log says `ADMIN_PASSWORD not accepted`. Delete it from the host after your first sign-in. |
| `ADMIN_PASSWORD_RESET` | Only if you're locked out | Set to `1` together with a new `ADMIN_PASSWORD`, then restart (on Render, save with the option that deploys). Sign in, then delete both. |
| `DATA_DIR` | Required on a host | Folder for the database and its daily copies. On Render it's `/var/data`, the attached disk. On Render the server refuses to start without it, so a deploy can never wipe your records. |
| `PUBLIC_URL` | Once you have a domain | For example `https://app.yourdomain.com`. Setup and reset links use it. |
| `ANTHROPIC_API_KEY` | For API mode | Your Anthropic key. Without it every customer runs in manual mode. |
| `AI_MONTHLY_ALLOWANCE` | Optional (10) | The most AI you'll pay for per customer per month, in dollars, for new customers. You can change it per customer in the console. |
| `STRIPE_SECRET_KEY` | For online signup | A Stripe restricted key with Read on Checkout Sessions and Subscriptions. After checkout, Stripe sends the customer to /welcome, which opens their account (plan, AI allowance and free trial set from what they bought) and gives them a link to set their password. Without it, /welcome just says thank you and you add the customer in the console. |
| `ALERT_NTFY_TOPIC` | Optional | A long private topic name for the free ntfy app (ntfy.sh). Each online signup pushes to your phone, and a checkout that couldn't open an account tells you to add that customer by hand. Subscribe to the same topic in the app. |
| `ALERT_EMAIL` | Optional | Also email those alerts here (sent through ntfy.sh, which allows a handful of emails a day). |
| `STRIPE_WEBHOOK_SECRET` | For billing updates | The signing secret (whsec_...) of a Stripe webhook endpoint pointed at `https://buildkeeppro.com/api/stripe/webhook`, sending `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid` and `invoice.payment_failed`. A completed checkout opens the customer's account if the welcome page hasn't (a buyer who closed the tab); whichever comes first makes it, the other makes nothing, and you get one alert. Their card in the Master Console then says they haven't set a password, with a button for the setup link to email them. A paid invoice ends the customer's trial (and lifts a pause a Stripe event made), a failed payment flags the customer, and a cancellation pauses the account; failures and cancellations alert you. Without it the endpoint answers 503. Customers are matched by their Stripe customer ID, saved at online signup or entered under Rename / notes in the Master Console. |
| `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | For off-site backups | A Cloudflare R2 bucket and an API token with Object Read & Write on it. Each day's database backup is copied to `backups/plantkeep-YYYY-MM-DD.db` and copies older than 30 days are deleted. A failed upload is logged and alerts you once a day. The Master Console's Backups box has a button to send today's copy now. |
| `TRUST_CF_HEADER` | Optional | Set to 1 to always trust Cloudflare's CF-Connecting-IP header. By default it's trusted only when the request came from a Cloudflare address, since the site can also be reached directly on onrender.com. |
| `AI_MODEL`, `AI_PRICE_IN`, `AI_PRICE_OUT` | Optional | The main model and its price per million tokens (`claude-sonnet-5`, 2, 10). If Anthropic changes its prices, update these and the cost check follows. |
| `AI_QUICK_MODEL`, `AI_QUICK_PRICE_IN`, `AI_QUICK_PRICE_OUT` | Optional | The cheaper model for simple jobs (`claude-haiku-4-5-20251001`, 1, 5). |
| `AI_ENABLED` | Optional | `0` pauses AI for every customer at once. They keep working in manual mode. |
| `AI_MAX_CALLS_PER_HOUR` | Optional (200) | The most AI jobs one customer can run in an hour. |
| `STORAGE_LIMIT_MB` | Optional (50) | The most record storage one customer can use, in megabytes. A save past it is refused with "storage is full". |
| `TRUST_PROXY` | Optional | Leave it unset on Render. The server then takes the visitor's network from the last `X-Forwarded-For` address (the one Render's proxy adds). Set it to `0` only if nothing sits in front of the server. |
| `PORT` | Set by the host | The port to listen on (3000 on your computer). |

## API on and API off

Each customer's admin picks the mode under **Account → AI**. You can block AI for any customer from the console.

**API on.** Before every AI job, the server prices it and checks two things:

- **Cost against value.** The price is the typical request size, or this month's real average once a job has run 5 times, multiplied by the prices above. A request bigger than that (a long chat, a big pasted list) is priced by its real size. The value is the engineer time the job saves at that customer's pay rate. The job runs on AI only if AI is cheaper.
- **Allowance.** The customer must still be under its monthly allowance. Jobs still running count at their price until they finish, so many jobs started at once can't run past it (the hourly limit works the same way). A job that's cancelled or times out after reaching Anthropic still counts, because Anthropic may bill it.

If either check fails, the app falls back to its manual tool for that job. One request can carry at most 120,000 characters of text; a bigger one is refused (`prompt_too_long`). Only the customer's Administrator sees a job's price and time value when AI is turned down. On the **Account** page (the header button), the Administrator can open **Show what each AI job costs**: each job's cost next to the time it saves, and who does the job right now: **AI** or **You**. Pay rates (the time's value) are set per person on the **Team** tab.

Minutes each job saves:

| Job | Minutes saved |
|---|---|
| Data plate photo (each) | 1.5 |
| PM plan | 20 |
| Double-check a PM plan | 5 |
| Contractor rules for one item | 15 |
| Life and replacement cost | 10 |
| Spare parts | 10 |
| Pasted equipment list | 5 |
| Property-wide inspections | 30 |
| In-house logs | 20 |
| Troubleshooting answer | 5 |

If Anthropic turns the server down (a bad key, the prepaid credit ran out, or a model name it doesn't recognize), customers switch to manual mode for that job. The Master Console's **AI setup** tile shows the problem until a call works again.

**API off.** The app makes no AI calls at all. It uses its own tools instead:

- built-in PM plans for common building equipment
- typical lifespans from a built-in table
- plate photos that open a row to type the plate in
- a built-in reader for pasted equipment lists
- the standard in-house logs and property checklist

## Security

- **HTTPS.** Render provides it with free certificates. Cookies are marked Secure over HTTPS and HSTS is on.
- **Passwords** are stored as scrypt hashes. Nobody can read them, including you.
- **Sessions** use random tokens that are stored hashed. Cookies are HttpOnly and SameSite and last 30 days. Changing a password signs out every other device and stops their live updates at once; signing out stops that device's.
- **Setup and reset links** work once and expire: setup links after 7 days, reset links after 2 days. They're stored hashed.
- **Cross-site protection.** Every change needs BuildKeep's own request header, and it must come from your own site.
- **Sign-in limits.** Only wrong passwords count. After 10 in 15 minutes for one email from one network, or 30 from one network, sign-in pauses there for up to 15 minutes. Because the email count is per network, someone guessing from elsewhere can't lock the real person out (you included). Successful sign-ins never count, so a customer's staff on one Wi-Fi don't lock each other out.
- **Separate customers.** Every database query is limited to the signed-in customer's records.
- **The Anthropic key** stays on the server. Browsers never see it.
- **Security headers:** content security policy, no framing, nosniff, and a strict referrer policy.

Your part: keep keys and passwords out of the code and out of GitHub (they go in the host's environment settings only), and turn on 2-step verification for GitHub, Render, Anthropic, Stripe and your email.

## Backups

- **Daily copies.** The server copies the database to `DATA_DIR/backups` every day and keeps 14 days.
- **Render snapshots.** Render also takes daily snapshots of the disk. Restoring one rolls **every** customer back to that day, so use it only when the whole server is broken.
- **Weekly download.** In the Master Console, use **Download the whole database** once a week and keep the file off the server.
- **One customer.** **Export data** in the console, or **Download backup** in the app under Locations, makes a file that the customer can load with **Restore from backup**.
- **One customer from an older copy.** To put back one customer without touching the others, pull it out of a database file, then load the result in that customer's app with **Restore from backup**:

  ```
  npm run export-hotel -- buildkeep-database-2026-10-01.db "Hotel name"
  ```

## Deleting a customer

When a customer cancels, first **Pause** it in the console, and use **Export data** if they want a copy. Then **Delete customer** removes its people, sign-ins and records. You type the customer's name to confirm. AI cost totals are kept without names. The daily copies age out after 14 days. Delete your own weekly downloads once they're older than the deletion window your privacy page promises.

## Updating

Change `app/plantkeep.html` (the app) or the server files, then push to GitHub. Render rebuilds and restarts on its own. Because of the disk, the app is offline for about a minute during a deploy, so push after hours.

## Limits and upkeep

- **One server.** The database is SQLite on one disk, so it runs as one server. That's plenty for hundreds of customers.
- **Record size.** One record is at most 1 MB, and each customer can have up to 20,000 records, 50 MB of records (`STORAGE_LIMIT_MB`) and 50 people. A full account can still shrink or remove records.
- **Location limits.** Someone limited to some locations sees only those locations' records, the work-division rules for those locations and for every location, and only the teammates who share a location with them. They can change only their own locations' rules.
- **Node version.** Node 22 is supported until April 2027. Before then, change `NODE_VERSION` to 24, and change `engines` in `package.json` and `.node-version` to match, after running the tests on it.

## Any-building data model (version 2)

- `taxonomy/systems.json`: building systems and their asset types. `taxonomy/property-types.json`: property types, their attributes and label maps. Edit these files to change the lists; no code change needed.
- `lib/migrate-v2.js`: the migration. It only adds fields (property type, systems, criticality, place) and never changes existing ones. The app runs it on load for any record that lacks the new fields, and `tools/migrate-v2.js <backup.json> [--write]` runs it on a backup file with a before-and-after count check.
- `tools/build.js` pastes `/*@include file*/` and `/*@json NAME file*/` markers in `app/plantkeep.html` with those files.

### Stage 2: plans and rules are data
- `packs/plans.json`: the built-in PM plans (match pattern, typical life, tasks). Tasks may carry `practice: "law" | "code"`; others are common practice.
- `packs/types/<type>.json`: older starter equipment lists per property type. The app no longer offers them; after a location is added it asks for critical systems instead (`CRIT_SYSTEMS` in `app/plantkeep.html`).
- `compliance/property-contractor.json` and `compliance/inhouse-logs.json`: general baseline, state sets (`states.MO`) and `byType` extras. All are starting points that say "verify with your local authority."
- `npm test` checks that every pack item maps to a system and a built-in plan, and that every compliance item has the fields the tabs need.

### Stage 3: forms, labels, templates
- Equipment has `systemId`, `assetTypeId`, `criticality`, `place {building, floor, area}` and `expectedLifeYears`; the forms set them, and `classify()` fills them in from the name when left on "Pick for me".
- Labels: `UN("unit")`, `UN("units")` (and capitalized forms) read the location type's `labels` in `taxonomy/property-types.json`. Static text uses `<span data-u="...">`. Unit-by-unit tracking, the Rooms tab, Today and the Schedule use these labels; the repairs form says "Location (room, bay, area)".
- `templates` is a new collection (server `COLLS`, backup, restore): a user's saved building setups (type, attributes, equipment names and quantities).

### Stage 4: roles, assignment, portfolio
- Roles (server-enforced in `server/index.js`): `admin` (everything, people, settings), `manager` (all records; the old `member` role is the same), `technician` (equipment, assets, logs, contractor records; can't change locations or templates; can't delete), `readonly` (reads everything, writes nothing, no AI). `POST /api/team/role` changes a role (admin only, not your own).
- `/api/me` now lists `people` (id, name, role; no emails) so tasks can be assigned. Tasks carry an optional `assignee`; the assign box and "only my tasks" switch appear only with two or more people.
- The Portfolio tab (two or more locations, or any read-only account) and the owner report are computed in the browser from the loaded records.
- Not built: shifts. (Limiting a person to certain locations is built: `POST /api/team/sites`.)
- The screen hides what a role can't save (the server refuses it anyway). In `app/plantkeep.html`: `data-mgr` = Administrator, general manager and manager only (pace settings, Catch up, the room list); `data-nodel` = removes a record (managers only); `.role-readonly` hides every `.btn`, form and text link except ones marked `data-ro-ok` (Steps, Details, History, reports, navigation).
- Divide the work: when several rules fit, `ruleOwner()` picks the most specific (one location beats every location, then an equipment name beats a kind of equipment, then the newest).

### People in more than one account
- One email is one person (`users`: email, name, password). Their place in each customer's account is a row in `memberships` (role, locations, pay, last sign-in there), so one person can be a Technician at one customer and the Administrator of another, with one password. The old `users.company_id`, `role`, `sites` and `pay_rate` columns were copied into `memberships` once and are no longer read.
- Each sign-in works in one account at a time (`sessions.company_id`): on sign-in, the active one used most recently. `POST /api/switch {companyId}` moves it to another of the person's accounts and closes that device's live updates so they reconnect. `/api/me` lists `accounts` (id, name, role, paused) and `current`. The app sends `x-company` (and `?company=` for live updates); a tab still showing another account gets `409 account_changed` and reloads instead of saving into the wrong account.
- Adding someone (`/api/team/invite`, or a new customer in the Master Console) whose email already has a sign-in gives them a membership here and returns the sign-in page as `link` instead of a setup link. Removing someone deletes their membership; a person left in no account is deleted.

### Stage 5: building-aware AI
- Prompts use the location's type (`bn(site)`), `aiHints` and `scope` from `taxonomy/property-types.json`. `scope` ("SITE LIMITS") is added to plan and review prompts for plants, hospitals and fuel sites only. Edit those fields to change what the AI is told; no code change.
- Manual upload of equipment manuals was considered and dropped.

### Vehicles
- A vehicle is an `equipment` record with `kind: "vehicle"`, `systemId: "vehicles"` and `assetTypeId` `road-vehicle` or `utility-vehicle`. That reuses the server's role rules, live sync, backups, the account export, parts, repairs, the capital plan and the Contractor tab, so there is no database change. Records without `kind` are equipment, as before.
- Vehicle fields: `name`, `installYear` (model year), `make`, `model`, `color`, `plate`, `vin` (also `serial`), `meterUnit` (`miles` or `hours`), `meter`, `meterAt`, `meterStart` (the reading when added), `assignedTo`, `regExpires`, `inspExpires`, `insExpires`, `remindDays` (30, 14 or 60), `notes`.
- A task can have `intervalMeter` (miles or hours) as well as `intervalDays`; it is due at whichever comes first. Done stores `lastMeter` (and `prevMeter` for Undo). The math is in `lib/vehicles.js`, which the app includes and `test/unit.test.js` tests.
- The tab is "Company vehicles", or "Personal vehicles" when the current location's type has `residence: true` (Home, Apartment or condo).
- With AI on, `vehiclePlanPrompt` asks for a plan an in-house engineer or owner can do, with shop work in `shop`; it is metered as a `plan` job. With AI off, or if the AI fails, `packs/vehicle-plans.json` is used. Shop work becomes recommended contractor items (`vendor: "Auto repair shop or dealer"`).
- The Master Console counts vehicles apart from equipment. The `vehicles` system never matches a name, so equipment is never filed as a vehicle.

## Live demo

The home page's **Try the live demo** buttons go to `/demo`, which opens a private copy of a sample office building (Riverside Office Center, Springfield MO) with no sign-up. Each visitor gets their own throwaway account (`server/demo.js`):

- It's a customer account whose id starts with `demo-`, with one person who has no password, signed in for one day. It's deleted after 24 hours, or right away when the visitor taps **Leave the demo**.
- The visitor is its Administrator and can change anything, but AI is off, inviting people is off, downloads are closed, and it holds at most 5 MB and 3 locations.
- One network can open 6 demos an hour, and at most 300 can be open at once.
- The Master Console doesn't list demos as customers. The **Demos this week** tile counts how many were opened and how many visitors changed something. Each opened demo pushes an alert to your phone (at most 10 a day).
- The sample is `demo/sample-office.json`. Its dates are moved forward to today whenever a demo opens, so it always looks lived in. To remake it after changing the app, run `node tools/demo-seed.js` (needs Playwright).
- To count demos as a Google Ads conversion, make a conversion action in Google Ads and put its label in `CONVERSION_LABEL` at the bottom of `public/demo.html`. A `demo_start` event is sent either way.

## Regenerating the home page screenshots and log forms

- `node tools/landing-shots.js <dir>` then `python3 tools/landing-shots.py <dir>`: fills a sample office building in a local copy of the app and saves the home page screenshots to `public/img/`.
- `node tools/log-forms.js`: prints the log forms in `tools/log-forms.html` to one PDF per building type in `forms/`, plus `forms/manifest.json`, which the app's Logs tab reads.

Both need Playwright, and the brand fonts in `FONT_DIR` (otherwise fallback fonts are used).
