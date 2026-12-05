# Alliances on Cloudflare Pages

A turn-based map game on a 20 x 20 grid. Every player is a country with a random flag. Be the last country standing.
Stability, action points and reach are hidden from everyone else.

This version runs entirely on Cloudflare: the page is static, the game API is a Pages Function, and game state lives in a D1 database.
There is no server to keep running.

```
public/            static site (index.html, app.js, style.css, flags.v1.css, _headers, _routes.json)
functions/api/     one catch-all Pages Function for /api/*
src/engine.js      all game rules (pure functions)
src/api.js         the HTTP API and D1 access
schema.sql         two tables: lobbies and limits
wrangler.toml      Pages and D1 configuration
```

## Deploy (about 5 minutes, free plan is enough to start)

You need a Cloudflare account and Node.js 18 or newer.

```
npm install
npx wrangler login
npx wrangler d1 create alliances
```

Copy the `database_id` that the last command prints into `wrangler.toml`, then:

```
npm run db:remote       # creates the tables in your D1 database
npm run deploy          # creates the Pages project "alliances" and uploads the site
```

Wrangler prints your address, `https://alliances.pages.dev` (or a variant if the name is taken). Share that link. No other setup is needed.

### Deploying from GitHub instead

1. Push this folder to a repository.
2. In the Cloudflare dashboard go to Workers & Pages, Create, Pages, Connect to Git.
3. Build command: leave empty. Build output directory: `public`.
4. The D1 binding comes from `wrangler.toml` (variable name `DB`). Run `npm run db:remote` once from your computer to create the tables.

### Run it locally

```
npm run db:local
npm run dev
```

Then open the address Wrangler prints.

## How a game works

- Anyone can **create a lobby**. They get a 5-character **lobby code** to share and a 20-character **master code** that makes them the host. The master code cannot be recovered, so save it.
- Players enter the lobby code and press **Join**. Each gets a random country and a 15-character **player code**.
  Entering that code on any device returns the player to their country.
- The host (master code) starts the game, sees every hidden number in the Host tab, can issue a new code to a player who lost theirs, can download the game data and can reset the lobby.
- **Rules:** every country starts with 3 stability, 1 action point (AP) and a reach of 2.
  At 6:00 pm in the game's time zone each country still in play gets +1 AP. AP can be spent from 6:00 to 10:15 pm.
  Move (1 AP), sanction a country in reach to remove 1 stability (1 AP), send 1 AP of aid to a country in reach (1 AP), or extend reach by 1 (2 AP).
  A country at 0 stability collapses. Its AP are not passed to anyone.
  Collapsed countries vote daily on who receives a bonus AP. The full rules are in the app under "How to play".

## Fog of war

The API only sends each browser what that player may see: every position, every move, final sanctions and collapses,
plus the player's own numbers and private events. Other players' numbers never reach the browser.
Codes are stored only as SHA-256 hashes.

## What it costs on the free plan

Cloudflare's free plan allows 100,000 Pages Functions requests per day and 5 million D1 row reads per day.
Static files (the page, scripts, flags) are free and unlimited, so only game requests count.

The page polls for updates, and it slows down whenever nothing can change:

| Situation | Poll interval |
| --- | --- |
| Lobby | 5 seconds |
| Game running, action window open (6:00 to 10:15 pm) | 3 seconds |
| Game running, window closed | 30 seconds |
| Game over | 60 seconds |
| Browser tab in the background | 3x slower, at least 30 seconds |

Rough daily load for 10 players with the page open all day: about 25,000 requests during the window plus about 25,000 outside it,
which fits in the free plan. Many more players or several simultaneous games will need the Workers Paid plan ($5 per month, 10 million requests).
Pressing Refresh checks for changes immediately.

## Limits and housekeeping

- 30 lobby creations per hour per address, 60 wrong codes per 10 minutes per address.
- Lobbies that have not been touched for 60 days are deleted when someone creates a new lobby.
- Simultaneous orders are safe. Each update is a compare-and-swap on the lobby's version, and a conflicting request retries automatically.
- Daily AP are applied the first time anyone opens the lobby after 6:00 pm, using the time stored on the server, so no scheduled job is needed.
- Security headers and a strict Content-Security-Policy are set in `public/_headers`.

## Host settings, Geography, Caves and Chat

- **Schedule.** The host sets when AP are issued (this is also when orders open) and when orders close, in the Lobby tab or, during a game, in the Host tab.
  Changes apply at once and are announced in the log. Moving the AP time never gives a second grant on the same day or skips one.
  Orders must stay open at least 15 minutes and close before midnight.
- **Map size.** The host picks 10 × 10, 15 × 15, 20 × 20 (default), 25 × 25 or 30 × 30 in the lobby, before the game starts. Columns continue past Z (AA to AD) on the biggest map.
  Mountains, lakes, caves and entrances scale with the map. If too many countries joined for a small map, starting tells the host to choose a bigger one. A reset keeps the chosen size.
- **Geography (host option, set in the lobby).** Mountain ranges and lakes are generated when the game starts. The land is always one connected piece (no islands).
  Countries can start on mountains, never in water. Mountains cost 2 AP to enter, sanctioning a country on a mountain costs 1 extra AP, ocean blocks movement.
- **Caves (host option, set in the lobby).** A second map under the surface, with connected passages and three cave entrances on the surface (2 AP to enter, 1 AP to climb out at an exit).
  Only countries underground can see the cave map, and only other countries within their reach (explored squares are remembered). Everyone can see that a country went underground, not where.
  Underground players can view the surface but cannot target anything on it. The server filters all of this, so the hidden information never reaches other browsers.
- **Chat.** General (everyone), direct messages, player-made groups, and a Council for fallen countries (joined automatically on collapse, showing only what is said afterwards).
  Private messages are filtered on the server per player. The host download leaves direct, group and Council messages out.
  Messages are kept for as long as the lobby exists (lobbies untouched for 60 days are deleted). They live in their own `chat` table, not in the lobby row, so long histories never slow the game down.
  The page loads the latest 300 messages and a "Load earlier messages" button fetches older ones, and each refresh asks only for what is new.
  There is a limit of 30 messages per minute per player, and a message is at most 300 characters.
- Games already running keep their settings. They gain chat and the schedule editor, but not Geography or Caves (those are chosen before a game starts).
  A reset keeps the host's schedule and options.

Chat polls every 4 seconds while the Chat tab is open (otherwise the usual intervals apply), so keep an eye on the request counts in the table above if many players chat at once.

## Where the rules live

All rule numbers are in one block at the top of `src/engine.js`:

```js
export const DEFAULT_CFG = { size: 20, apAt: 18 * 60, winEnd: 22 * 60 + 15, loot: false };
export const LEGACY_CFG  = { size: 25, apAt: 20 * 60, winEnd: 22 * 60 + 15, loot: true };
```

`apAt` is the minute of the day when AP are granted, `winEnd` is when orders close, `loot` is whether a collapsed country's AP go to its killer.
The browser reads these from the server (`GET /api/config`), so the page text, the map and the schedule always match.

**Each lobby stores a copy of its settings when it is created.** Deploying new defaults changes only lobbies created afterwards.
Games already in progress keep the rules their players agreed to, and lobbies created by older versions (which have no stored settings)
are treated as `LEGACY_CFG`. To move a running lobby to the new rules, the host can press "Reset to an empty lobby" (this erases the game) or you can create a new lobby.

## Updating a site that is already live

No database migration is needed. The `lobbies` table is unchanged.

0. **Database change: one new table, `chat`.** It is created automatically the first time chat is used, so nothing breaks if you forget, but you can also run `npm run db:remote` (safe to repeat) before deploying. Chat messages from an earlier test build that were stored inside a lobby are moved into the table automatically.
1. **Back up the data.** `npx wrangler d1 export alliances --remote --output backup-$(date +%F).sql`
   (D1 Time Travel also keeps 30 days of point-in-time history: `npx wrangler d1 time-travel info alliances`.)
2. **Rehearse locally.** Replace the files, then `npm run db:local` and `npm run dev`. Optionally load the backup into the local database with
   `npx wrangler d1 execute alliances --local --file backup-YYYY-MM-DD.sql` and open one of your own lobby codes to confirm it still shows 25 x 25 and 8 pm.
   Create a new lobby and confirm it shows 20 x 20 and 6 pm.
3. **Deploy.** `npm run deploy` (or push to GitHub if the project is connected). Pages keeps every previous deployment.
4. **Check.** Open the live site, create a test lobby, check the schedule text and the map. Open an existing lobby and confirm it did not change.
5. **Roll back if needed.** In the Cloudflare dashboard open Workers & Pages, your project, Deployments, choose the previous deployment and select Rollback.
   Lobbies created while the new version was live will then be played under the old rules (the old code ignores their stored settings), so after a rollback use Time Travel or ask those players to start a new lobby.
   To restore data, use Time Travel: `npx wrangler d1 time-travel restore alliances --timestamp=<time before the deploy>`.
6. Ask players to refresh the page once so they get the new `app.js`. It is now served with `no-cache`, so later updates apply on the next visit.

## Upgrading later

If you want instant updates instead of polling, the next step is a Durable Object per lobby with WebSockets.
That needs a separate Worker deployed next to the Pages project, and it is not required for normal play.

## Tests

`npm test` runs `test.mjs` (core rules, grid, browser checks) and `test-features.mjs` (schedule, Geography, Caves, Chat, browser checks). Both use an in-memory stand-in for D1.
